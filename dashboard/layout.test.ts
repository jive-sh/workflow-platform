import { describe, expect, test } from "bun:test"
import { BpmnModdle } from "bpmn-moddle"
import { enterShape, layOutBpmn, leaveShape } from "./layout"

/** A small workflow in the compiler's BPMN format, with no positions: a merge, a step, a decision and two end states. */
const bpmn = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:jive="https://jive.sh/schema/workflow/1" id="defs" targetNamespace="https://jive.sh/workflows">
  <bpmn:process id="checkIt" name="Check it" isExecutable="true">
    <bpmn:startEvent id="arrives" name="an item arrives" jive:kind="task"><bpmn:outgoing>toBackInLine</bpmn:outgoing></bpmn:startEvent>
    <bpmn:exclusiveGateway id="backInLine" name="back in line"><bpmn:incoming>toBackInLine</bpmn:incoming><bpmn:incoming>again</bpmn:incoming><bpmn:outgoing>toCheck</bpmn:outgoing></bpmn:exclusiveGateway>
    <bpmn:serviceTask id="check" name="Check" jive:kind="agent" jive:export="check"><bpmn:incoming>toCheck</bpmn:incoming><bpmn:outgoing>toChecked</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:exclusiveGateway id="checked" name="Check ended" jive:ends="check"><bpmn:incoming>toChecked</bpmn:incoming><bpmn:outgoing>passed</bpmn:outgoing><bpmn:outgoing>again</bpmn:outgoing><bpmn:outgoing>failed</bpmn:outgoing></bpmn:exclusiveGateway>
    <bpmn:endEvent id="endPassed" name="passed" jive:end="passed"><bpmn:incoming>passed</bpmn:incoming></bpmn:endEvent>
    <bpmn:endEvent id="endFailed" name="failed" jive:end="failed"><bpmn:incoming>failed</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="toBackInLine" sourceRef="arrives" targetRef="backInLine" />
    <bpmn:sequenceFlow id="toCheck" sourceRef="backInLine" targetRef="check" />
    <bpmn:sequenceFlow id="toChecked" sourceRef="check" targetRef="checked" />
    <bpmn:sequenceFlow id="passed" name="passed" sourceRef="checked" targetRef="endPassed" />
    <bpmn:sequenceFlow id="again" name="try again" sourceRef="checked" targetRef="backInLine" />
    <bpmn:sequenceFlow id="failed" name="failed" sourceRef="checked" targetRef="endFailed" />
  </bpmn:process>
</bpmn:definitions>`

interface Di {
  readonly bpmnElement: { readonly id: string }
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly waypoint?: ReadonlyArray<{ readonly x: number; readonly y: number }>
  readonly label?: { readonly bounds: { readonly x: number; readonly y: number } }
}

const diagramOf = async (xml: string): Promise<ReadonlyMap<string, Di>> => {
  const parsed = await new BpmnModdle().fromXML(xml)
  const definitions = parsed.rootElement as unknown as { diagrams: ReadonlyArray<{ plane: { planeElement: ReadonlyArray<Di> } }> }
  return new Map(definitions.diagrams[0]!.plane.planeElement.map((di) => [di.bpmnElement.id, di]))
}

describe("laying out a workflow's BPMN", () => {
  test("gives every element a shape and every line a route, top to bottom", async () => {
    const laid = await layOutBpmn(bpmn)
    expect(laid).toMatchObject({ shapes: 6, lines: 6 })
    const di = await diagramOf(laid.xml)
    for (const id of ["arrives", "backInLine", "check", "checked", "endPassed", "endFailed"]) expect(di.get(id)?.bounds).toBeDefined()
    for (const id of ["toBackInLine", "toCheck", "toChecked", "passed", "again", "failed"]) expect(di.get(id)?.waypoint?.length).toBeGreaterThanOrEqual(2)
    expect(di.get("check")!.bounds!.y).toBeGreaterThan(di.get("arrives")!.bounds!.y)
  })

  test("draws a decision and a merge as small diamonds, and puts the decision's question above it", async () => {
    const di = await diagramOf((await layOutBpmn(bpmn)).xml)
    expect(di.get("checked")!.bounds).toMatchObject({ width: 34, height: 34 })
    expect(di.get("backInLine")!.bounds).toMatchObject({ width: 26, height: 26 })
    expect(di.get("checked")!.label!.bounds.y).toBeLessThan(di.get("checked")!.bounds!.y)
    expect(di.get("backInLine")!.label).toBeUndefined()
  })

  test("reserves space between adjacent end states without enlarging their circles", async () => {
    const reserved = await diagramOf((await layOutBpmn(bpmn)).xml)
    const plain = await diagramOf((await layOutBpmn(bpmn, { reserveBadgeSpace: false })).xml)
    const distance = (diagram: ReadonlyMap<string, Di>) =>
      Math.abs(diagram.get("endPassed")!.bounds!.x - diagram.get("endFailed")!.bounds!.x)
    expect(distance(reserved)).toBeGreaterThan(distance(plain) + 100)
    expect(reserved.get("endPassed")!.bounds!.width).toBe(plain.get("endPassed")!.bounds!.width)
  })

  test("refuses a document with no process", async () => {
    const empty = `<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="x"></bpmn:definitions>`
    await expect(layOutBpmn(empty)).rejects.toThrow("no process")
  })
})

describe("re-attaching a line to the drawn shape inside its wider box", () => {
  const shape = { centreX: 100, centreY: 50, halfWidth: 17, top: 33, bottom: 67 }

  test("a line leaving well off to one side leaves from that side's corner", () => {
    expect(leaveShape([{ x: 160, y: 67 }, { x: 160, y: 120 }], shape)).toEqual([{ x: 117, y: 50 }, { x: 160, y: 50 }, { x: 160, y: 120 }])
  })

  test("a line leaving a little off the middle leaves from the bottom middle and bends back", () => {
    expect(leaveShape([{ x: 108, y: 67 }, { x: 108, y: 120 }], shape)).toEqual([
      { x: 100, y: 67 },
      { x: 100, y: 93.5 },
      { x: 108, y: 93.5 },
      { x: 108, y: 120 },
    ])
  })

  test("a line already at the middle is left alone, and a line's end enters the top middle the same way", () => {
    const straight = [{ x: 100, y: 67 }, { x: 100, y: 120 }]
    expect(leaveShape(straight, shape)).toBe(straight)
    expect(enterShape([{ x: 108, y: 0 }, { x: 108, y: 33 }], shape).at(-1)).toEqual({ x: 100, y: 33 })
  })
})
