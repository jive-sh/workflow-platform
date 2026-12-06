// A stable name for each drawn element, from the workflow's graph rather than the diagram: the same step, end state,
// event or line has the same key in every version of a workflow and whether its diagram came from a package or from
// `bpmnOfGraph`, so what is stored against an element (a comment) follows it across versions and re-layouts.
import type { WorkflowGraph } from "../src/graph"
import { type DiagramShape, type PlatformLine, startEventOf } from "./places"

/**
 * `step:<step id>`, `decision:<step id>` (the diamond splitting a step's end states), `end:<end state>`,
 * `event:<event id>` or `line:<graph line id>`. Elements are compared and commented on by these keys.
 */
export type ElementKey = `step:${string}` | `decision:${string}` | `end:${string}` | `event:${string}` | `line:${string}`

const attribute = (shape: DiagramShape, name: string): string | undefined => shape.businessObject.$attrs?.[`jive:${name}`]

/**
 * The key of a drawn element, or undefined for one that stands for nothing in the graph (a merge, the process, a label,
 * a resume arrow). A drawn line that carries several of the workflow's lines takes the first of them in graph order; a
 * start circle drawing several events takes the first event it draws.
 */
export const elementKeyOf = (input: {
  readonly shape: DiagramShape
  readonly graph: WorkflowGraph
  /** Each drawn line's workflow lines, from `platformLinesByFlow`. */
  readonly linesByFlow: ReadonlyMap<string, ReadonlyArray<PlatformLine>>
}): ElementKey | undefined => {
  const { shape, graph } = input
  switch (shape.type) {
    case "bpmn:Process":
      return undefined
    case "bpmn:SequenceFlow": {
      const first = input.linesByFlow.get(shape.id)?.[0]
      return first === undefined ? undefined : `line:${first.id}`
    }
    case "bpmn:ExclusiveGateway": {
      const ends = attribute(shape, "ends")
      return ends === undefined ? undefined : `decision:${ends}`
    }
    case "bpmn:StartEvent": {
      const event = graph.events.find((candidate) => startEventOf([shape], candidate) !== undefined)
      return event === undefined ? undefined : `event:${event.id}`
    }
    case "bpmn:EndEvent": {
      const end = attribute(shape, "end")
      return end === undefined ? undefined : `end:${end}`
    }
  }
  const step = attribute(shape, "export")
  return step === undefined ? undefined : `step:${step}`
}
