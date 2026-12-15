import { Option } from "effect"
import { createsTasks, lineFrom, manualEntryQueue, type WorkflowGraph } from "../src/graph"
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

export const arrivalEventsOf = (graph: WorkflowGraph) => new Set(graph.events.filter(createsTasks).map((event) => event.id))

export function admissionPlaces(graph: WorkflowGraph) {
  return {
    arrivalEvents: arrivalEventsOf(graph),
    arrivalPlaces: new Set(graph.lines.filter((line) => "event" in line.from).map((line) => `line:${line.id}`)),
    progressPlaces: new Set([
      ...graph.steps.map((step) => `step:${step.id}`),
      ...graph.steps.map((step) => manualEntryQueue(step.id).place),
      ...graph.lines.filter((line) => !("event" in line.from) && "step" in line.to).map((line) => `line:${line.id}`),
      ...graph.endStates.filter((end) => Option.isSome(lineFrom(graph, { end }))).map((end) => `end:${end}`),
    ]),
  }
}

/** Count each admitted task once, including one that is waiting between steps. */
export function inProgressTasks(places: ReturnType<typeof admissionPlaces>, flows: ReadonlyArray<FlowRow>) {
  return new Set(flows.filter((flow) => places.arrivalEvents.has(flow.startedBy) && places.progressPlaces.has(flow.place)).map((flow) => flow.task))
}
