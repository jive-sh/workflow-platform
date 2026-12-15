import { createsTasks, inputQueuesOf, type WorkflowGraph } from "../src/graph"
import type { FlowRow, WorkflowRow } from "./store"

/** The adjustable workflow-wide limit and any independent limit per task field in its definition. */
export function runLimitsOf(workflow: WorkflowRow) {
  const declared = workflow.graph.inProgress
  return {
    limit: workflow.runLimit ?? (declared?.per === undefined ? declared?.limit ?? null : null),
    per: declared?.per === undefined ? null : { field: declared.per, limit: declared.limit },
    overridden: workflow.runLimit !== undefined,
  }
}

export function admissionPlaces(graph: WorkflowGraph) {
  const arrivalPlaces = new Set(graph.lines.filter((line) => "event" in line.from).map((line) => `line:${line.id}`))
  return {
    arrivalEvents: new Set(graph.events.filter(createsTasks).map((event) => event.id)),
    arrivalPlaces,
    progressPlaces: new Set([
      ...graph.steps.map((step) => `step:${step.id}`),
      ...inputQueuesOf(graph).map((queue) => queue.place).filter((place) => !arrivalPlaces.has(place)),
    ]),
  }
}

/** Count each admitted task once, including one that is waiting between steps. */
export function inProgressTasks(places: ReturnType<typeof admissionPlaces>, flows: ReadonlyArray<FlowRow>) {
  return new Set(flows.filter((flow) => places.arrivalEvents.has(flow.startedBy) && places.progressPlaces.has(flow.place)).map((flow) => flow.task))
}
