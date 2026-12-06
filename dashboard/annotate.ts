/// <reference path="./bpmn-moddle.d.ts" />
// Writes what the workflow's registered graph says about its diagram into the BPMN before it is laid out, so the
// diagram shows what the run does: each line limit on the drawn line its workflow line leaves through (`jive:times`),
// and a dashed arrow from each end state to the change event that resumes it, with that event's circle moved right
// after the end state so the layout puts it beside it.
import { BpmnModdle } from "bpmn-moddle"
import { type DiagramShape, endEventOf, platformLinesByFlow, type PlatformGraph, startEventOf } from "./places"

interface ModdleElement {
  readonly $type: string
  readonly id: string
  readonly name?: string
  $attrs: Record<string, string>
  readonly outgoing?: ReadonlyArray<ModdleElement>
  readonly targetRef?: ModdleElement
  flowElements?: Array<ModdleElement>
  artifacts?: Array<unknown>
}

/** A moddle element as the shapes `platformLinesByFlow` walks: bpmn-js keeps the same element as its businessObject. */
const shapesOf = (elements: ReadonlyArray<ModdleElement>): ReadonlyArray<DiagramShape> => {
  const shapes = new Map<string, DiagramShape>()
  const shapeOf = (element: ModdleElement): DiagramShape => {
    const found = shapes.get(element.id)
    if (found !== undefined) return found
    const made: DiagramShape = {
      id: element.id,
      type: element.$type,
      businessObject: element,
      get outgoing() {
        return (element.outgoing ?? []).map((flow) => ({ id: flow.id, businessObject: flow, target: shapeOf(flow.targetRef!) }))
      },
    }
    shapes.set(element.id, made)
    return made
  }
  return elements.filter((element) => element.$type !== "bpmn:SequenceFlow").map(shapeOf)
}

/** The id of the dashed arrow from an end state to the change event `start` that resumes it. */
export const resumeArrowId = (start: string): string => `${start}_resumes_from`

/** `xml` with the graph's line limits and resume arrows written in; the rest of the document is unchanged. */
export const annotateBpmnWithGraph = async (input: { readonly xml: string; readonly graph: PlatformGraph }): Promise<string> => {
  const moddle = new BpmnModdle()
  const parsed = await moddle.fromXML(input.xml)
  const definitions = parsed.rootElement as unknown as { rootElements?: ReadonlyArray<ModdleElement> }
  const process = (definitions.rootElements ?? []).find((element) => element.$type === "bpmn:Process")
  if (process === undefined) throw new Error("the BPMN document has no process")
  const elements = process.flowElements ?? []
  const shapes = shapesOf(elements)
  const byId = new Map(elements.map((element) => [element.id, element]))

  // A limit shows on the drawn line its workflow line leaves the step through: the decision's line named by the end
  // state, or the path's first line when the step has no decision.
  const { pathOf } = platformLinesByFlow({ shapes, graph: input.graph })
  for (const line of input.graph.lines) {
    if (line.limit === undefined || !("step" in line.from)) continue
    const path = (pathOf.get(line.id) ?? []).flatMap((id) => {
      const flow = byId.get(id)
      return flow === undefined ? [] : [flow]
    })
    const endState = line.from.endState
    const flow = path.find((one) => one.name === endState) ?? path[0]
    if (flow !== undefined) flow.$attrs["jive:times"] = String(line.limit.times)
  }

  const arrows: Array<unknown> = []
  for (const event of input.graph.events) {
    if (event.kind !== "change" || event.resumes === undefined) continue
    const start = startEventOf(shapes, event)
    const end = endEventOf(shapes, event.resumes)
    if (start === undefined || end === undefined) continue
    const startElement = byId.get(start.id)!
    const endElement = byId.get(end.id)!
    arrows.push(moddle.create("bpmn:Association", { id: resumeArrowId(start.id), sourceRef: endElement, targetRef: startElement, associationDirection: "One" }))
    // The layout keeps the file's order, so the circle goes right after the end state it resumes.
    elements.splice(elements.indexOf(startElement), 1)
    elements.splice(elements.indexOf(endElement) + 1, 0, startElement)
  }
  if (arrows.length > 0) process.artifacts = [...(process.artifacts ?? []), ...arrows]
  const written = await moddle.toXML(parsed.rootElement as never, { format: true })
  return written.xml
}
