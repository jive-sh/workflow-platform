import { describe, expect, test } from "bun:test"
import { BpmnModdle } from "bpmn-moddle"
import { annotateBpmnWithGraph, resumeArrowId } from "./annotate"
import { eventLabelRect, layOutBpmn } from "./layout"
import type { PlatformGraph } from "./places"

/**
 * Check sends a failed item back to itself at most twice, then gives up; an item that gave up waits until its inputs
 * change. The compiler draws the change event as a start circle with jive:resumes, and knows nothing of the limit.
 */
const bpmn = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:jive="https://jive.sh/schema/workflow/1" id="defs" targetNamespace="https://jive.sh/workflows">
  <bpmn:process id="checkIt" name="Check it" isExecutable="true">
    <bpmn:startEvent id="arrives" name="an item arrives" jive:kind="task"><bpmn:outgoing>toMerge</bpmn:outgoing></bpmn:startEvent>
    <bpmn:startEvent id="inputsChange" name="its inputs change" jive:kind="change" jive:field="inputs" jive:resumes="gave up"><bpmn:outgoing>resumed</bpmn:outgoing></bpmn:startEvent>
    <bpmn:exclusiveGateway id="merge"><bpmn:incoming>toMerge</bpmn:incoming><bpmn:incoming>again</bpmn:incoming><bpmn:incoming>resumed</bpmn:incoming><bpmn:outgoing>toCheck</bpmn:outgoing></bpmn:exclusiveGateway>
    <bpmn:serviceTask id="check" name="Check" jive:kind="code" jive:export="check"><bpmn:incoming>toCheck</bpmn:incoming><bpmn:outgoing>toDecision</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:exclusiveGateway id="decision" name="passed?" jive:ends="check"><bpmn:incoming>toDecision</bpmn:incoming><bpmn:outgoing>passed</bpmn:outgoing><bpmn:outgoing>again</bpmn:outgoing><bpmn:outgoing>gaveUp</bpmn:outgoing></bpmn:exclusiveGateway>
    <bpmn:endEvent id="endPassed" name="passed" jive:end="passed"><bpmn:incoming>passed</bpmn:incoming></bpmn:endEvent>
    <bpmn:endEvent id="endGaveUp" name="gave up" jive:end="gave up"><bpmn:incoming>gaveUp</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="toMerge" sourceRef="arrives" targetRef="merge" />
    <bpmn:sequenceFlow id="resumed" sourceRef="inputsChange" targetRef="merge" />
    <bpmn:sequenceFlow id="toCheck" sourceRef="merge" targetRef="check" />
    <bpmn:sequenceFlow id="toDecision" sourceRef="check" targetRef="decision" />
    <bpmn:sequenceFlow id="passed" name="passed" sourceRef="decision" targetRef="endPassed" />
    <bpmn:sequenceFlow id="again" name="failed" sourceRef="decision" targetRef="merge" />
    <bpmn:sequenceFlow id="gaveUp" name="gave up" sourceRef="decision" targetRef="endGaveUp" />
  </bpmn:process>
</bpmn:definitions>`

const graph: PlatformGraph = {
  events: [
    { id: "arrives", kind: "task" },
    { id: "inputsChange", kind: "change", field: "inputs", resumes: "gave up" },
  ],
  lines: [
    { id: "event.arrives>step.check", from: { event: "arrives" }, to: { step: "check" } },
    { id: "event.inputsChange>step.check", from: { event: "inputsChange" }, to: { step: "check" } },
    { id: "step.check.passed>end.passed", from: { step: "check", endState: "passed" }, to: { end: "passed" } },
    { id: "step.check.failed>step.check", from: { step: "check", endState: "failed" }, to: { step: "check" }, limit: { times: 2, giveUp: "gave up" } },
    { id: "step.check.gave up>end.gave up", from: { step: "check", endState: "gave up" }, to: { end: "gave up" } },
  ],
}

interface Element {
  readonly $type: string
  readonly id: string
  readonly $attrs: Readonly<Record<string, string>>
  readonly sourceRef?: { readonly id: string }
  readonly targetRef?: { readonly id: string }
}
interface Di {
  readonly bpmnElement: { readonly id: string }
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly waypoint?: ReadonlyArray<{ readonly x: number; readonly y: number }>
  readonly label?: { readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } }
}
const read = async (xml: string) => {
  const parsed = await new BpmnModdle().fromXML(xml)
  const definitions = parsed.rootElement as unknown as {
    rootElements: ReadonlyArray<{ readonly $type: string; readonly flowElements: ReadonlyArray<Element>; readonly artifacts?: ReadonlyArray<Element> }>
    diagrams?: ReadonlyArray<{ plane: { planeElement: ReadonlyArray<Di> } }>
  }
  const process = definitions.rootElements.find((element) => element.$type === "bpmn:Process")!
  return { process, di: new Map((definitions.diagrams?.[0]?.plane.planeElement ?? []).map((one) => [one.bpmnElement.id, one])) }
}

describe("writing the graph's facts into a workflow's BPMN", () => {
  test("a limit goes on the decision's line named by the end state it limits, as jive:times", async () => {
    const { process } = await read(await annotateBpmnWithGraph({ xml: bpmn, graph }))
    const times = process.flowElements.filter((element) => element.$attrs["jive:times"] !== undefined)
    expect(times.map((element) => [element.id, element.$attrs["jive:times"]])).toEqual([["again", "2"]])
  })

  test("an end state a change event resumes gets a dashed arrow to that event's circle, which follows it in the file", async () => {
    const { process } = await read(await annotateBpmnWithGraph({ xml: bpmn, graph }))
    const arrows = (process.artifacts ?? []).map((arrow) => ({ id: arrow.id, from: arrow.sourceRef?.id, to: arrow.targetRef?.id }))
    expect(arrows).toEqual([{ id: resumeArrowId("inputsChange"), from: "endGaveUp", to: "inputsChange" }])
    const order = process.flowElements.map((element) => element.id)
    expect(order.indexOf("inputsChange")).toBe(order.indexOf("endGaveUp") + 1)
  })

  test("laid out, the resuming circle sits below the end state it resumes, the limit is a second line of the label, and no line crosses an event's name", async () => {
    const laid = await layOutBpmn(await annotateBpmnWithGraph({ xml: bpmn, graph }))
    const { di } = await read(laid.xml)
    expect(laid.lines).toBe(8)
    expect(di.get("inputsChange")!.bounds!.y).toBeGreaterThan(di.get("endGaveUp")!.bounds!.y)
    expect(di.get(resumeArrowId("inputsChange"))!.waypoint!.length).toBeGreaterThanOrEqual(2)
    expect(di.get("again")!.label!.bounds.height).toBe(32)
    const lines = [...di.values()].flatMap((one) => (one.waypoint === undefined ? [] : [one.waypoint]))
    for (const id of ["arrives", "inputsChange", "endPassed", "endGaveUp"]) {
      const name = di.get(id)!.label!.bounds
      const crossed = lines.some((points) =>
        points.slice(1).some((to, index) => {
          const from = points[index]!
          return Math.max(from.x, to.x) > name.x && Math.min(from.x, to.x) < name.x + name.width && Math.max(from.y, to.y) > name.y && Math.min(from.y, to.y) < name.y + name.height
        }),
      )
      expect({ id, crossed }).toEqual({ id, crossed: false })
    }
  })
})

describe("placing an event's name", () => {
  const shape = { centreX: 200, centreY: 100, halfWidth: 15, top: 85, bottom: 115 }
  test("goes right of the circle when nothing crosses there", () => {
    expect(eventLabelRect({ shape, width: 60, lines: [[{ x: 200, y: 20 }, { x: 200, y: 85 }]] })).toMatchObject({ x: 223, y: 92 })
  })
  test("goes left of the circle when a line enters its right side, as a line from the right into an end state does", () => {
    expect(eventLabelRect({ shape, width: 60, lines: [[{ x: 400, y: 100 }, { x: 215, y: 100 }]] })).toMatchObject({ x: 117, y: 92 })
  })
  test("goes below its right when lines enter both sides", () => {
    const lines = [[{ x: 400, y: 100 }, { x: 215, y: 100 }], [{ x: 0, y: 100 }, { x: 185, y: 100 }]]
    expect(eventLabelRect({ shape, width: 60, lines })).toMatchObject({ x: 219, y: 117 })
  })
})
