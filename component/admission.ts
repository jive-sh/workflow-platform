import { createsTasks, lineFrom, manualStepOfPlace, type WorkflowGraph } from "../src/graph";
import { Option } from "effect";
import type { FlowRow, WorkflowRow } from "./store";

/** The adjustable workflow-wide limit and any independent limit per task field in its definition. */
export function runLimitsOf(workflow: Pick<WorkflowRow, "graph" | "runLimit">) {
  const maybeDeclared = Option.fromUndefinedOr(workflow.graph.inProgress);
  const maybePer = Option.flatMap(maybeDeclared, (declared) => Option.map(Option.fromUndefinedOr(declared.per), (field) => ({ field, limit: declared.limit })));
  const maybeOverride = Option.fromUndefinedOr(workflow.runLimit);
  return {
    maybeLimit: Option.orElse(maybeOverride, () => (Option.isSome(maybePer) ? Option.none() : Option.map(maybeDeclared, ({ limit }) => limit))),
    maybePer,
    overridden: Option.isSome(maybeOverride),
  };
}

export function admissionPlaces(graph: WorkflowGraph) {
  return {
    arrivalEvents: new Set(graph.events.filter(createsTasks).map((event) => event.id)),
    arrivalPlaces: new Set(graph.lines.filter((line) => "event" in line.from).map((line) => `line:${line.id}`)),
    progressPlaces: new Set([
      ...graph.steps.map((step) => `step:${step.id}`),
      ...graph.lines.filter((line) => !("event" in line.from) && "step" in line.to).map((line) => `line:${line.id}`),
      ...graph.endStates.filter((end) => Option.isSome(lineFrom(graph, { end }))).map((end) => `end:${end}`),
    ]),
  };
}

/**
 * Whether a task whose arrival flow is at `place` is in progress: past its arrival line and not ended. A task an operator
 * moved to a step's manual-entry queue is, wherever it came from: it counts toward the limit, though the limit never
 * holds it back (`Engine.moveTaskTo`).
 */
export const isProgressPlace = (places: ReturnType<typeof admissionPlaces>, place: string): boolean =>
  places.progressPlaces.has(place) || Option.isSome(manualStepOfPlace(place));

/** Count each admitted task once, including one that is waiting between steps. */
export function inProgressTasks(places: ReturnType<typeof admissionPlaces>, flows: ReadonlyArray<FlowRow>) {
  return new Set(flows.filter((flow) => places.arrivalEvents.has(flow.startedBy) && isProgressPlace(places, flow.place)).map((flow) => flow.task));
}
