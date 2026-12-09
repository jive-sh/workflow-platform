import { describe, expect, test } from "bun:test"
import { BpmnModdle } from "bpmn-moddle"
import { lineIdOf, type GraphLine, type WorkflowGraph } from "../src/graph"
import { annotateBpmnWithGraph } from "./annotate"
import { differenceMark, graphDifferences } from "./compare"
import { elementKeyOf } from "./element-keys"
import { bpmnOfGraph } from "./graph-bpmn"
import { layOutBpmn } from "./layout"
import { type DiagramShape, platformLinesByFlow } from "./places"
import { pinchedScale } from "./touch"

const line = (from: GraphLine["from"], to: GraphLine["to"], limit?: GraphLine["limit"]): GraphLine => ({ id: lineIdOf({ from, to }), from, to, ...(limit === undefined ? {} : { limit }) })

/**
 * Review drafts an item, then a judge decides: a winner is installed, a loser is drafted again at most twice, and an
 * item that gave up waits until its inputs change. Two change events on one field resume different end states.
 */
const reviewGraph: WorkflowGraph = {
  name: "reviewItems",
  endStates: ["installed", "gave up", "failed"],
  budgets: { agents: 1, cpu: 1 },
  events: [
    { id: "arrives", kind: "task" },
    { id: "inputsChangeAfterGaveUp", kind: "change", field: "inputs", resumes: "gave up" },
    { id: "inputsChangeAfterFailed", kind: "change", field: "inputs", resumes: "failed" },
  ],
  steps: [
    { id: "draftChange", kind: "agent", endStates: ["drafted", "failed"], access: { services: [] } },
    { id: "judge", kind: "agent", endStates: ["wins", "loses", "gave up"], access: { services: [] } },
    { id: "install", kind: "code", endStates: ["installed"], access: { services: [] } },
  ],
  lines: [
    line({ event: "arrives" }, { step: "draftChange" }),
    line({ event: "inputsChangeAfterGaveUp" }, { step: "draftChange" }),
    line({ event: "inputsChangeAfterFailed" }, { step: "draftChange" }),
    line({ step: "draftChange", endState: "drafted" }, { step: "judge" }),
    line({ step: "draftChange", endState: "failed" }, { end: "failed" }),
    line({ step: "judge", endState: "wins" }, { step: "install" }),
    line({ step: "judge", endState: "loses" }, { step: "draftChange" }, { times: 2, giveUp: "gave up" }),
    line({ step: "judge", endState: "gave up" }, { end: "gave up" }),
    line({ step: "install", endState: "installed" }, { end: "installed" }),
  ],
}

/** The elements of a BPMN document as the shapes `platformLinesByFlow` and `elementKeyOf` read, as bpmn-js would hold them. */
const shapesOf = async (xml: string): Promise<ReadonlyArray<DiagramShape>> => {
  const parsed = await new BpmnModdle().fromXML(xml)
  const definitions = parsed.rootElement as unknown as { rootElements: ReadonlyArray<{ $type: string; flowElements?: ReadonlyArray<Element> }> }
  type Element = { readonly $type: string; readonly id: string; readonly name?: string; readonly $attrs: Record<string, string>; readonly outgoing?: ReadonlyArray<Element>; readonly targetRef?: Element }
  const elements = definitions.rootElements.find((root) => root.$type === "bpmn:Process")?.flowElements ?? []
  const made = new Map<string, DiagramShape>()
  const shapeOf = (element: Element): DiagramShape => {
    const found = made.get(element.id)
    if (found !== undefined) return found
    const shape: DiagramShape = {
      id: element.id,
      type: element.$type,
      businessObject: element,
      get outgoing() {
        return (element.outgoing ?? []).map((flow) => ({ id: flow.id, businessObject: flow, target: shapeOf(flow.targetRef!) }))
      },
    }
    made.set(element.id, shape)
    return shape
  }
  return elements.map(shapeOf)
}

describe("bpmnOfGraph", () => {
  test("draws every line of a workflow with decisions, a loop, a merge and resumed end states", async () => {
    const xml = bpmnOfGraph(reviewGraph)
    const shapes = await shapesOf(xml)
    expect(platformLinesByFlow({ shapes, graph: reviewGraph }).undrawn).toEqual([])
    const names = shapes.filter((shape) => shape.type !== "bpmn:SequenceFlow").map((shape) => shape.businessObject.name)
    expect(names).toContain("Draft change")
    expect(names).toContain("Judge?")
    // Two change events on one field resume different end states, so they are two circles.
    expect(shapes.filter((shape) => shape.type === "bpmn:StartEvent")).toHaveLength(3)
    const laidOut = await layOutBpmn(await annotateBpmnWithGraph({ xml, graph: reviewGraph }))
    expect(laidOut.lines).toBeGreaterThan(0)
  })

  test("draws a request and code step without a package diagram", async () => {
    const graph: WorkflowGraph = {
      name: "checkMachine",
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      events: [{ id: "request", kind: "request" }],
      steps: [{ id: "onMachine", kind: "code", endStates: ["done"], access: { services: [] } }],
      lines: [
        line({ event: "request" }, { step: "onMachine" }),
        line({ step: "onMachine", endState: "done" }, { end: "done" }),
      ],
    }
    const xml = bpmnOfGraph(graph)
    const shapes = await shapesOf(xml)
    expect(platformLinesByFlow({ shapes, graph }).undrawn).toEqual([])
    expect(shapes.find((shape) => shape.businessObject.$attrs?.["jive:export"] === "onMachine")?.businessObject.name).toBe("On machine")
    expect(shapes.find((shape) => shape.type === "bpmn:StartEvent")?.businessObject.name).toBe("a request")
  })
})

describe("elementKeyOf", () => {
  test("names each element from the graph, the same whichever diagram drew it", async () => {
    const shapes = await shapesOf(bpmnOfGraph(reviewGraph))
    const { byFlow } = platformLinesByFlow({ shapes, graph: reviewGraph })
    const keys = shapes.map((shape) => elementKeyOf({ shape, graph: reviewGraph, linesByFlow: byFlow })).filter((key) => key !== undefined)
    for (const key of ["step:draftChange", "step:judge", "decision:judge", "end:gave up", "event:arrives", "event:inputsChangeAfterFailed", "line:step.judge.wins>step.install"])
      expect(keys).toContain(key as never)
    // A merge stands for nothing in the graph, so it has no key; every line out of it carries a key of the lines it joins.
    const merge = shapes.find((shape) => shape.id.startsWith("merge_"))!
    expect(elementKeyOf({ shape: merge, graph: reviewGraph, linesByFlow: byFlow })).toBeUndefined()
  })

  test("gives a hand-drawn diagram's elements the same keys as the generated one", async () => {
    const generated = await shapesOf(bpmnOfGraph(reviewGraph))
    // The same workflow drawn by hand: other ids and names, the same jive: attributes.
    const handDrawn = await shapesOf(
      bpmnOfGraph(reviewGraph).replaceAll("step_judge", "Activity_0x9").replaceAll('name="Judge"', 'name="Judge the candidates"').replaceAll("decision_judge", "Gateway_1k"),
    )
    const keysOf = (shapes: ReadonlyArray<DiagramShape>) => {
      const { byFlow } = platformLinesByFlow({ shapes, graph: reviewGraph })
      return new Set(shapes.map((shape) => elementKeyOf({ shape, graph: reviewGraph, linesByFlow: byFlow })).filter((key) => key !== undefined))
    }
    expect([...keysOf(handDrawn)].sort()).toEqual([...keysOf(generated)].sort())
  })
})

describe("graphDifferences", () => {
  /** The proposal: Verify case checks each draft before the judge, and Install's failure gets its own end state. */
  const proposed: WorkflowGraph = {
    ...reviewGraph,
    endStates: [...reviewGraph.endStates, "case invalid"],
    steps: [
      reviewGraph.steps[0]!,
      { id: "verifyCase", kind: "code", endStates: ["valid", "invalid"], access: { services: [] } },
      reviewGraph.steps[1]!,
      { ...reviewGraph.steps[2]!, endStates: ["installed", "failed"] },
    ],
    lines: [
      ...reviewGraph.lines.filter((each) => each.id !== "step.draftChange.drafted>step.judge"),
      line({ step: "draftChange", endState: "drafted" }, { step: "verifyCase" }),
      line({ step: "verifyCase", endState: "valid" }, { step: "judge" }),
      line({ step: "verifyCase", endState: "invalid" }, { end: "case invalid" }),
      line({ step: "install", endState: "failed" }, { end: "failed" }),
    ],
  }

  test("finds what a proposal adds, removes and changes, each change in words", () => {
    const differences = graphDifferences({ current: reviewGraph, proposed })
    expect(differences.get("step:verifyCase")).toEqual({ status: "added" })
    expect(differences.get("decision:verifyCase")).toEqual({ status: "added" })
    expect(differences.get("end:case invalid")).toEqual({ status: "added" })
    expect(differences.get("line:step.draftChange.drafted>step.judge")).toEqual({ status: "removed" })
    expect(differences.get("step:install")).toEqual({ status: "changed", changes: ['New end states: "failed".'] })
    // Install now has two end states, so it gets a decision.
    expect(differences.get("decision:install")).toEqual({ status: "added" })
    expect(differences.has("step:judge")).toBe(false)
  })

  test("marks additions only on the proposed side, removals only on the current side, changes on both", () => {
    expect(differenceMark({ difference: { status: "added" }, side: "proposed" })?.tag).toBe("NEW")
    expect(differenceMark({ difference: { status: "added" }, side: "current" })).toBeUndefined()
    expect(differenceMark({ difference: { status: "removed" }, side: "current" })?.tag).toBe("REMOVED")
    expect(differenceMark({ difference: { status: "removed" }, side: "proposed" })).toBeUndefined()
    expect(differenceMark({ difference: { status: "changed", changes: [] }, side: "current" })?.tag).toBe("CHANGED")
  })
})

describe("pinchedScale", () => {
  test("follows the fingers, between the fitted scale and six times it", () => {
    expect(pinchedScale({ startScale: 0.5, startDistance: 100, distance: 200, fittedScale: 0.4 })).toBe(1)
    expect(pinchedScale({ startScale: 0.5, startDistance: 100, distance: 10, fittedScale: 0.4 })).toBe(0.4)
    expect(pinchedScale({ startScale: 2, startDistance: 100, distance: 1000, fittedScale: 0.4 })).toBeCloseTo(2.4)
  })
})
