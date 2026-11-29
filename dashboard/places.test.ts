import { describe, expect, test } from "bun:test"
import { type DiagramShape, platformLinesByFlow, type PlatformGraph } from "./places"

/** Builds diagram shapes the way bpmn-js's element registry holds them: each with its outgoing lines and their targets. */
const diagram = (
  nodes: ReadonlyArray<{ readonly id: string; readonly type: string; readonly attrs?: Readonly<Record<string, string>> }>,
  flows: ReadonlyArray<{ readonly id: string; readonly from: string; readonly to: string; readonly name?: string }>,
): ReadonlyArray<DiagramShape> => {
  const shapes = new Map(nodes.map((node) => [node.id, { id: node.id, type: node.type, businessObject: { $attrs: node.attrs ?? {} }, outgoing: [] as Array<unknown> }]))
  for (const flow of flows)
    shapes.get(flow.from)!.outgoing.push({ id: flow.id, businessObject: flow.name === undefined ? {} : { name: flow.name }, target: shapes.get(flow.to)! })
  return [...shapes.values()] as unknown as ReadonlyArray<DiagramShape>
}

// Arriving items and retried ones merge in front of Check; Check's decision splits its end states.
const shapes = diagram(
  [
    { id: "arrives", type: "bpmn:StartEvent", attrs: { "jive:kind": "task" } },
    { id: "backInLine", type: "bpmn:ExclusiveGateway" },
    { id: "check", type: "bpmn:ServiceTask", attrs: { "jive:export": "check" } },
    { id: "checked", type: "bpmn:ExclusiveGateway", attrs: { "jive:ends": "check" } },
    { id: "endPassed", type: "bpmn:EndEvent", attrs: { "jive:end": "passed" } },
  ],
  [
    { id: "toBackInLine", from: "arrives", to: "backInLine" },
    { id: "toCheck", from: "backInLine", to: "check" },
    { id: "toChecked", from: "check", to: "checked" },
    { id: "passed", from: "checked", to: "endPassed", name: "passed" },
    { id: "again", from: "checked", to: "backInLine", name: "try again" },
  ],
)

const graph: PlatformGraph = {
  events: [{ id: "task", kind: "task" }],
  lines: [
    { id: "event.task>step.check", from: { event: "task" }, to: { step: "check" } },
    { id: "step.check.try again>step.check", from: { step: "check", endState: "try again" }, to: { step: "check" } },
    { id: "step.check.passed>end.passed", from: { step: "check", endState: "passed" }, to: { end: "passed" } },
  ],
}

describe("which platform lines each drawn line carries", () => {
  test("the line out of a merge carries every platform line that passes through it", () => {
    const { byFlow, undrawn } = platformLinesByFlow({ shapes, graph })
    expect(undrawn).toEqual([])
    expect(byFlow.get("toCheck")?.map((line) => line.id)).toEqual(["event.task>step.check", "step.check.try again>step.check"])
    expect(byFlow.get("toBackInLine")?.map((line) => line.id)).toEqual(["event.task>step.check"])
  })

  test("at a decision, a platform line takes only the drawn line named by its end state", () => {
    const { byFlow } = platformLinesByFlow({ shapes, graph })
    expect(byFlow.get("again")?.map((line) => line.id)).toEqual(["step.check.try again>step.check"])
    expect(byFlow.get("passed")?.map((line) => line.id)).toEqual(["step.check.passed>end.passed"])
  })

  test("a platform line the diagram has no path for is reported as undrawn", () => {
    const extra: PlatformGraph = { ...graph, lines: [...graph.lines, { id: "step.check.failed>end.failed", from: { step: "check", endState: "failed" }, to: { end: "failed" } }] }
    expect(platformLinesByFlow({ shapes, graph: extra }).undrawn).toEqual(["step.check.failed>end.failed"])
  })
})
