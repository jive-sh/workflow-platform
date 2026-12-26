import { activityInputTitle, type ActivityInput, type ActivityModel, type ActivityModelGroup, type ActivityStep, type ActivityWorkflow } from "./activity";
import { Array as Arr, Option, Record } from "effect";
import { declaredModelGroups, displayModel } from "./activity-models";
import { generativeResourceNames, type GraphEvent, type GraphStep, type LineEnd, type LineStart, type WorkflowGraph } from "./graph";
import { declaredResource, resourcesOf } from "./graph-reads";
import { optionalField } from "./optional-field";

export { activityModelGroups, type ActivityModelBinding, type AvailableModel, MODEL_BINDING_DEFAULTS, type ResolveModel, selectModel } from "./activity-models";

const words = (id: string) => id.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");

const inputOf = (event: GraphEvent, id: string): ActivityInput => {
  switch (event.kind) {
    case "timer": {
      const units = [
        { ms: 86_400_000, unit: "day" },
        { ms: 3_600_000, unit: "hour" },
        { ms: 60_000, unit: "minute" },
        { ms: 1_000, unit: "second" },
      ];
      const { ms, unit } = Option.getOrElse(
        Arr.findFirst(units, (one) => event.everyMs % one.ms === 0),
        () => ({ ms: 1, unit: "millisecond" }),
      );
      const n = event.everyMs / ms;
      return { name: "timer", id, schedule: `Every ${n} ${unit}${n === 1 ? "" : "s"}` };
    }
    case "list":
      return { name: "event", id, resource: "workflow.list", eventTypes: [`Added item keyed by ${event.key}`] };
    case "change":
      return { name: "event", id, resource: "workflow.task", eventTypes: [`${event.field} changed`] };
    case "request":
    case "task":
      return Option.match(Option.fromUndefinedOr(event.source), {
        onNone: () => ({ name: "enqueue", id }),
        onSome: ({ resource, eventTypes }) => ({ name: "event", id, resource, eventTypes }),
      });
  }
};

const stepOf = ({
  graph,
  step,
  models,
  groups,
}: {
  readonly graph: WorkflowGraph;
  readonly step: GraphStep;
  readonly models: Readonly<Record<string, ActivityModel>>;
  readonly groups: Readonly<Record<string, ActivityModelGroup>>;
}): ActivityStep => {
  const maybeActivity = Option.fromUndefinedOr(step.activity);
  const details = {
    id: step.id,
    title: Option.match(maybeActivity, { onNone: () => words(step.id), onSome: ({ title }) => title }),
    description: Option.match(maybeActivity, { onNone: () => "", onSome: ({ description }) => description }),
    ...optionalField(
      "effects",
      Option.flatMap(maybeActivity, (activity) => Option.fromUndefinedOr(activity.effects)),
    ),
    ...optionalField(
      "question",
      Option.flatMap(maybeActivity, (activity) => Option.fromUndefinedOr(activity.question)),
    ),
  };
  const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
  if (step.kind === "workflow" && Option.isSome(maybeSubWorkflow)) return { ...details, kind: "subworkflow", workflow: maybeSubWorkflow.value.name };
  const maybeGroup = Option.flatMap(Option.fromUndefinedOr(step.modelGroup), (modelGroup) =>
    Option.map(Record.get(groups, modelGroup), ({ kind, choices }) => ({ modelGroup, kind, choices })),
  );
  const maybeKind = Option.flatMap(maybeActivity, (activity) => Option.fromUndefinedOr(activity.kind));
  if (Option.contains(maybeKind, "decision")) {
    if (Option.isSome(maybeGroup) && maybeGroup.value.kind === "decision")
      return {
        ...details,
        kind: "decision",
        modelGroup: maybeGroup.value.modelGroup,
        models: maybeGroup.value.choices.map((model) => ({ ...model, kind: "classification" as const })),
      };
    const bound = resourcesOf(step)
      .filter((id) => Option.exists(declaredResource(graph, id), ({ type }) => type === "classifier"))
      .flatMap((id) => shownModel(models, id))
      .map((model) => ({ ...model, kind: "classification" as const }));
    const own = Option.getOrElse(
      Option.flatMap(maybeActivity, (activity) => Option.fromUndefinedOr(activity.classifiers)),
      () => [],
    );
    return { ...details, kind: "decision", models: bound.length ? bound : own.map(({ name, icon, kind }) => ({ name, icon, kind })) };
  }
  if (Option.contains(maybeKind, "human")) return { ...details, kind: "human" };
  if (step.kind !== "agent") return { ...details, kind: "code" };
  if (Option.isSome(maybeGroup) && maybeGroup.value.kind === "agent") {
    return { ...details, kind: "agent", modelGroup: maybeGroup.value.modelGroup, models: maybeGroup.value.choices };
  }
  return { ...details, kind: "agent", models: generativeResourceNames(graph, step).flatMap((id) => shownModel(models, id)) };
};

/** The model bound to a resource, as it is drawn; an empty list when none is. */
const shownModel = (models: Readonly<Record<string, ActivityModel>>, id: string): readonly ActivityModel[] =>
  Option.toArray(Option.map(Record.get(models, id), (model) => displayModel(model.name, Option.some(model))));

/** Keep executable step and line IDs. Older graphs allow an event, end and step to share a name. */
export const activityOfGraph = (graph: WorkflowGraph, models: Readonly<Record<string, ActivityModel>> = {}): ActivityWorkflow => {
  const groups = declaredModelGroups({ graph, models });
  const ids = new Set(graph.steps.map((step) => step.id));
  const unique = (name: string, prefix: string) => {
    let id = name;
    while (ids.has(id)) id = prefix + id;
    ids.add(id);
    return id;
  };
  const inputs = new Map<string, ActivityInput>(
    graph.events.map((event) => {
      const id = unique(event.id, "event:");
      return [event.id, { ...inputOf(event, id), ...(id === event.id ? {} : { originalId: event.id }) }] as const;
    }),
  );
  const ends = new Map(graph.endStates.map((end) => [end, unique(end, "end:")]));
  // A registered graph has every event and end state its lines name.
  const inputNamed = (event: string) =>
    Option.getOrThrowWith(Option.fromUndefinedOr(inputs.get(event)), () => new Error(`${graph.name} has no event ${event}`));
  const endNamed = (end: string) => Option.getOrThrowWith(Option.fromUndefinedOr(ends.get(end)), () => new Error(`${graph.name} has no end state ${end}`));
  const startOf = (from: LineStart) => ("event" in from ? inputNamed(from.event).id : "step" in from ? from.step : endNamed(from.end));
  const endOf = (to: LineEnd) => ("step" in to ? to.step : endNamed(to.end));
  const queueName = (from: LineStart) => ("event" in from ? activityInputTitle(inputNamed(from.event)) : words("step" in from ? from.endState : from.end));
  return {
    id: graph.name,
    title: Option.getOrElse(Option.fromUndefinedOr(graph.title), () => words(graph.name)),
    inputs: [...inputs.values()],
    ...(Option.isSome(Option.fromUndefinedOr(graph.modelGroups)) ? { modelGroups: groups } : {}),
    steps: graph.steps.map((step) => stepOf({ graph, step, models, groups })),
    ends: [...ends].map(([end, id]) => ({ id, title: words(end), ...(id === end ? {} : { originalId: end }) })),
    edges: graph.lines.map((line) => ({
      id: line.id,
      from: startOf(line.from),
      to: endOf(line.to),
      guard: Option.getOrElse(Option.fromUndefinedOr(line.guard), () => queueName(line.from)),
    })),
  };
};
