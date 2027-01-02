import { affinityBranchProblems, affinityBranchValidator } from "./affinity-branch";
import { runsBundledWorker } from "./compute/command";
import { gitMirrorMountOf, gitMirrorRepositoriesOf } from "./compute/git-mirrors";
import { machineValidator } from "./compute/machine";
import { AgentRunner } from "./definition/agent-runner";
import { allows, declaredResource, isDecision, modelGroupOf, resourcesOf, servicesOf } from "./graph-reads";
import { modelGroupProblems, modelGroupsValidator } from "./model-groups";
import { Array as Arr, Option, Schema } from "effect";
import { type Infer, v } from "convex/values";

/**
 * The serializable form of one workflow: what the compiler emits and what the Convex component stores and runs.
 * Every place a task can be is derived from it: a line, a step, or an end state.
 */

export const stepKindValidator = v.union(v.literal("code"), v.literal("agent"), v.literal("workflow"));
export type StepKind = Infer<typeof stepKindValidator>;

const source = v.optional(v.object({ resource: v.string(), eventTypes: v.array(v.string()) }));
export const eventValidator = v.union(
  v.object({ id: v.string(), kind: v.literal("task"), source }),
  /**
   * A change of `field` starts a flow for the task. With `resumes`, it instead moves the task's flow waiting at that end
   * state onto this event's line: an end state that names why a task stopped (it waits for a name) is left when what it
   * waited for changes.
   */
  v.object({ id: v.string(), kind: v.literal("change"), field: v.string(), resumes: v.optional(v.string()) }),
  /**
   * A turn every `everyMs`: a task with `fields`, what the workflow's task schema decodes from `{}`. `fieldsProblem` says
   * why the schema cannot, and a graph with one is refused.
   */
  v.object({ id: v.string(), kind: v.literal("timer"), everyMs: v.number(), fields: v.optional(v.any()), fieldsProblem: v.optional(v.string()) }),
  v.object({ id: v.string(), kind: v.literal("request"), source }),
  /**
   * A declared item list: a sync step (`syncs` naming this event) reads the list, and each item it has no task for
   * becomes a task arriving here, keyed by the string field `key`. A task whose item left the list before it ended ends in
   * `leftAs`, saying so; one that left and is listed again goes back on this event's line.
   */
  v.object({ id: v.string(), kind: v.literal("list"), key: v.string(), leftAs: v.string() }),
);
export type GraphEvent = Infer<typeof eventValidator>;

export const subWorkflowValidator = v.object({
  name: v.string(),
  /** One task of the sub-workflow per entry of this list field of the task; absent means one task with the same fields. */
  each: v.optional(v.string()),
  /** When a sub-workflow task ends in `endState`, its fields are appended to the list field `into` of this task. */
  collect: v.optional(v.object({ endState: v.string(), into: v.string() })),
  /** For one sub-workflow task: these fields of it are copied onto this task when it reaches an end that ends the step. */
  returns: v.optional(v.array(v.string())),
});
export type SubWorkflow = Infer<typeof subWorkflowValidator>;

/**
 * How a code or agent step treats a failed run: the task goes back to the front of its queue, and no worker takes it
 * again until `delayMs` has passed. After `limit` failed runs in a row it leaves the step through `giveUp`, one of the
 * step's own end states, with why as a task note. A step with none waits `failureDelayMs` after each failure. A run an
 * outside service failed (`OutsideServiceUnavailable`) is no failed run here: it neither counts toward `limit` nor ends
 * a run of them.
 */
export const retriesValidator = v.object({ limit: v.number(), delayMs: v.number(), giveUp: v.string() });
export type Retries = Infer<typeof retriesValidator>;

/** A run an outside service failed, as the worker reports it and its record keeps it (`OutsideServiceUnavailable`). */
export const outsideFailureValidator = v.object({
  service: v.string(),
  reason: v.string(),
  /** When the service said it can do the work again, in unix milliseconds; absent when it said nothing. */
  retryAt: v.optional(v.number()),
});
export type OutsideFailure = Infer<typeof outsideFailureValidator>;

/**
 * What `complete` and `heartbeat` answer a worker about its run (6.4.0): null while the run's result counts, as every
 * version before answered, or the end state its task was withdrawn to while the step ran (`withdraw`), so the worker
 * stops the step and logs the run as withdrawn.
 */
export const runAnswerValidator = v.union(v.null(), v.object({ withdrawn: v.object({ endState: v.string() }) }));

/**
 * What a code or agent step's code may use, as its definition declares it: the services the worker gives its runs (by
 * key), and the workflows whose tasks it may read through `Tasks` and write through `others`.
 */
export const stepAccessValidator = v.object({
  services: v.array(v.string()),
  tasks: v.optional(v.object({ read: v.array(v.string()), write: v.array(v.string()) })),
  /** The resources it uses, by the names its workflow declares them under (`resources`). Absent names none. */
  resources: v.optional(v.array(v.string())),
});
export type StepAccessGraph = Infer<typeof stepAccessValidator>;

/**
 * How long a workflow keeps its records, set on the workflow and overridden on a step. A step run of a task that has
 * ended goes once it ended more than `days` ago, unless it is one of its step's newest `keepAtLeastRuns`; a turn task (one
 * a timer made) goes the same way, its runs and notes with it, unless it is one of the newest that many at its end state.
 * An item's task, made by a request, a list or `createTask`, is the work's state, not its history, and never goes.
 * `defaultRetention` holds where neither the step nor the workflow says.
 */
export const retentionValidator = v.object({ days: v.optional(v.number()), keepAtLeastRuns: v.optional(v.number()) });
export type Retention = Infer<typeof retentionValidator>;
export const defaultRetention = { days: 7, keepAtLeastRuns: 10_000 } as const;

/** What is kept by the first of these settings that says it, else by the platform's. */
const firstRetention = (maybeSettings: ReadonlyArray<Option.Option<Retention>>): { readonly days: number; readonly keepAtLeastRuns: number } => {
  const setting = (name: keyof typeof defaultRetention): number =>
    Option.getOrElse(Option.firstSomeOf(Arr.getSomes(maybeSettings).map((one) => Option.fromUndefinedOr(one[name]))), () => defaultRetention[name]);
  return { days: setting("days"), keepAtLeastRuns: setting("keepAtLeastRuns") };
};

/** What a workflow keeps where a step doesn't say: its own setting, else the platform's. */
export const workflowRetentionOf = (graph: WorkflowGraph) => firstRetention([Option.fromUndefinedOr(graph.retention)]);

/** What a step keeps: its own setting, else its workflow's, else the platform's. */
export const retentionOf = (graph: WorkflowGraph, step: string) =>
  firstRetention([
    Option.flatMap(
      Arr.findFirst(graph.steps, (candidate) => candidate.id === step),
      (one) => Option.fromUndefinedOr(one.retention),
    ),
    Option.fromUndefinedOr(graph.retention),
  ]);

const activityValidator = v.object({
  title: v.string(),
  description: v.string(),
  question: v.optional(v.string()),
  kind: v.optional(v.union(v.literal("decision"), v.literal("human"))),
  classifiers: v.optional(v.array(v.object({ icon: v.string(), name: v.string(), kind: v.literal("classification") }))),
  effects: v.optional(
    v.array(
      v.union(
        v.object({ op: v.union(v.literal("action"), v.literal("event")), resource: v.string(), name: v.string() }),
        v.object({ op: v.literal("enqueue"), target: v.string() }),
      ),
    ),
  ),
});

export const stepValidator = v.object({
  id: v.string(),
  activity: v.optional(activityValidator),
  modelGroup: v.optional(v.string()),
  kind: stepKindValidator,
  machine: v.optional(machineValidator),
  affinityBranch: v.optional(affinityBranchValidator),
  endStates: v.array(v.string()),
  /** What this step's records keep, over its workflow's (`retentionOf`). */
  retention: v.optional(retentionValidator),
  /** Set on every code and agent step; nothing listed grants nothing. */
  access: v.optional(stepAccessValidator),
  workflow: v.optional(subWorkflowValidator),
  retries: v.optional(retriesValidator),
  /**
   * An inputs gate (`inputsChanged`): its runs record a fingerprint, and each run is given the newest one whose turn
   * settled it, meaning its task ended in one of these workflow end states. A turn that saw changed inputs and then failed
   * settles nothing, so the next one sees the change again.
   */
  inputsSettledBy: v.optional(v.array(v.string())),
  /** A code step that reads a declared item list: the id of the `list` event whose tasks its runs keep in step with it. */
  syncs: v.optional(v.string()),
});
export type GraphStep = Infer<typeof stepValidator>;

/**
 * What a step declares of its activity: its title and its effects, as a registered graph holds them and as read back
 * from one that comes from outside the component (`stepsActingOutside` in worker access).
 */
export const StepActivityEffects = Schema.Struct({
  activity: Schema.optionalKey(Schema.Struct({ title: Schema.String, effects: Schema.optionalKey(Schema.Array(Schema.Struct({ op: Schema.String }))) })),
});

/** Whether a step declares an `action` effect: it changes something outside the platform, so its run can't be cut short. Pure. */
export const actsOutsidePlatform = (step: typeof StepActivityEffects.Type): boolean =>
  Option.exists(Option.fromUndefinedOr(step.activity), (activity) =>
    Option.exists(Option.fromUndefinedOr(activity.effects), (all) => all.some(({ op }) => op === "action")),
  );

export const lineStartValidator = v.union(
  v.object({ event: v.string() }),
  v.object({ step: v.string(), endState: v.string() }),
  /** A step consuming one of the workflow's end states: tasks that reach that end state wait there as a queue. */
  v.object({ end: v.string() }),
);
export type LineStart = Infer<typeof lineStartValidator>;

export const lineEndValidator = v.union(v.object({ step: v.string() }), v.object({ end: v.string() }));
export type LineEnd = Infer<typeof lineEndValidator>;

/**
 * A cap on how often one flow travels a line out of a step's end state, such as a loop back to an earlier step: once
 * the flow has travelled it `times` times, the step's next end in that state leaves through `giveUp` instead, another of
 * the step's own end states, with why as a task note. The count is the flow's since it started or a change event last
 * resumed it, so a task resumed after reaching the cap gets as many tries again.
 */
export const lineLimitValidator = v.object({ times: v.number(), giveUp: v.string() });
export type LineLimit = Infer<typeof lineLimitValidator>;

export const lineValidator = v.object({
  id: v.string(),
  from: lineStartValidator,
  to: lineEndValidator,
  limit: v.optional(lineLimitValidator),
  guard: v.optional(v.string()),
});
export type GraphLine = Infer<typeof lineValidator>;

/** How often a flow has travelled each limited line since it started or was last resumed, by line id. */
export const travelledValidator = v.array(v.object({ line: v.string(), times: v.number() }));
export type Travelled = Infer<typeof travelledValidator>;

/**
 * Where a flow goes when its step ends in `endState`: the line out of that end state, or, once the flow has travelled
 * that line as often as its `limit` allows, the line out of the limit's `giveUp`. `travelled` is the flow's count after
 * it, and `limitReached` the limited line it was kept off, if any. None when no line leaves the end state it takes.
 */
export const lineOutOfStep = (input: {
  readonly graph: WorkflowGraph;
  readonly step: string;
  readonly endState: string;
  readonly travelled: Travelled;
}): Option.Option<{ readonly endState: string; readonly line: GraphLine; readonly travelled: Travelled; readonly limitReached: Option.Option<GraphLine> }> => {
  const timesOn = (line: GraphLine) =>
    Option.match(
      Arr.findFirst(input.travelled, (one) => one.line === line.id),
      { onNone: () => 0, onSome: ({ times }) => times },
    );
  const counted = (line: GraphLine): Travelled =>
    Option.isNone(Option.fromUndefinedOr(line.limit))
      ? input.travelled
      : [...input.travelled.filter((one) => one.line !== line.id), { line: line.id, times: timesOn(line) + 1 }];
  return Option.flatMap(lineFrom(input.graph, { step: input.step, endState: input.endState }), (line) => {
    const maybeReached = Option.filter(Option.fromUndefinedOr(line.limit), (limit) => !(timesOn(line) < limit.times));
    if (Option.isNone(maybeReached)) return Option.some({ endState: input.endState, line, travelled: counted(line), limitReached: Option.none() });
    const { giveUp } = maybeReached.value;
    return Option.map(lineFrom(input.graph, { step: input.step, endState: giveUp }), (instead) => ({
      endState: giveUp,
      line: instead,
      travelled: counted(instead),
      limitReached: Option.some(line),
    }));
  });
};

export const budgetsValidator = v.object({ agents: v.number(), cpu: v.number() });
export type Budgets = Infer<typeof budgetsValidator>;

/** A budget a step takes one unit of while a task is in it, or none (`budgetOfStepKind`). */
export const budgetNameValidator = v.union(v.literal("agents"), v.literal("cpu"), v.literal("none"));

/**
 * A resource a workflow works on: the kind of connector that provides it and its resource type (`git-host`,
 * `repository`). The workflow never names an instance: the organization running it binds each one to a resource of one
 * of its connections, and a workforce starts no task of a workflow with one unbound. `permissions` are what its steps
 * do with it through the connector's API (`Resources`), in the provider's own words (`read`, `write`): a run reaches
 * the bound instance by exactly those, and the platform refuses every call they don't cover before any connector sees
 * it. A machine uses the worker permission `run` and each mounted filesystem uses `mount`.
 */
export const resourceDeclarationValidator = v.object({ provider: v.string(), type: v.string(), permissions: v.optional(v.array(v.string())) });
export type ResourceDeclaration = Infer<typeof resourceDeclarationValidator>;

/** A declared resource as the organization bound it. It names the resource and is no credential for it. */
export const boundResourceValidator = v.object({
  connection: v.string(),
  provider: v.string(),
  type: v.string(),
  instance: v.string(),
  /**
   * The resource's immutable id, which the deploy reads from its connector: every call reaches the resource by it, so a
   * resource that took the bound one's name is never reached. Required of a type that has one (`requiresImmutableId`).
   */
  immutableId: v.optional(v.string()),
});
export type BoundResource = Infer<typeof boundResourceValidator>;

export const reviewValidator = v.object({
  step: v.string(),
  revision: v.string(),
  approval: v.string(),
  rejection: v.string(),
  failure: v.string(),
});
export type ReviewSettings = Infer<typeof reviewValidator>;

/**
 * How a workflow keeps the machines of its steps warm, when it does (`keepWarm` in the graph): `idle` keeps a machine that
 * finds no task waiting `seconds` for one, each task it runs restarting the wait; `always` keeps one machine available for
 * each step that declares one, started even with no task waiting. A warm machine has no fixed lifetime: its step's
 * `timeoutSeconds` limits each task it runs instead.
 */
export const warmKeepingValidator = v.union(v.object({ kind: v.literal("idle"), seconds: v.number() }), v.object({ kind: v.literal("always") }));
export type WarmKeeping = Infer<typeof warmKeepingValidator>;
/**
 * What a workflow declares in `Workflow.make`: `never`, the default, removes a machine once nothing waits for it, as before
 * the setting existed; the other two are `WarmKeeping`. A graph leaves `never` out.
 */
export type KeepWarm = { readonly kind: "never" } | WarmKeeping;

export const graphValidator = v.object({
  name: v.string(),
  title: v.optional(v.string()),
  endStates: v.array(v.string()),
  events: v.array(eventValidator),
  steps: v.array(stepValidator),
  lines: v.array(lineValidator),
  /** Defaults only: a registered workflow keeps the budgets it was given with `setBudgets`. */
  budgets: budgetsValidator,
  /** What the workflow's records keep, unless a step sets its own (`retentionOf`). */
  retention: v.optional(retentionValidator),
  /**
   * At most `limit` of its tasks in progress at once: past the line an event put them on, and not yet ended. With
   * `per`, the limit holds for each value of that field instead, so a workflow with `{ limit: 1, per: "function" }` is a
   * lock on each function, held from its first step to its end by whichever workflow's task (through a sub-workflow
   * step) got there first. A budget counts running steps; this counts tasks, so it holds across several steps.
   */
  inProgress: v.optional(v.object({ limit: v.number(), per: v.optional(v.string()) })),
  /** How its machines stay warm; absent removes a machine once nothing waits for it (`KeepWarm`'s `never`). */
  keepWarm: v.optional(warmKeepingValidator),
  /** The resources it depends on, by the name its steps' access uses. Absent depends on none. */
  resources: v.optional(v.record(v.string(), resourceDeclarationValidator)),
  modelGroups: v.optional(modelGroupsValidator),
  /** What the workflow does, in words, for the top of its page: its diagram's process documentation. Absent says nothing. */
  description: v.optional(v.string()),
});
export type WorkflowGraph = Infer<typeof graphValidator>;

/** How a graph keeps its machines warm: none when it removes them once nothing waits. Pure. */
export const warmKeepingOf = (graph: Pick<WorkflowGraph, "keepWarm">): Option.Option<WarmKeeping> => Option.fromUndefinedOr(graph.keepWarm);

/**
 * The npm package a workflow comes from, as that package's build recorded it: its name and version from its
 * `package.json`, and its source repository's web address (`https://github.com/<owner>/<repo>`), absent when the build
 * found none. An organization records it when it registers the workflow, so whoever reads the workflow sees where it
 * comes from.
 */
export const workflowPackageValidator = v.object({ name: v.string(), version: v.string(), repository: v.optional(v.string()) });
export type WorkflowPackage = Infer<typeof workflowPackageValidator>;

export const taskFileValidator = v.object({ name: v.string(), ref: v.string() });
export type TaskFile = Infer<typeof taskFileValidator>;

/** Which budget a step takes one unit of while a task is in it. A sub-workflow step takes none: its tasks use the sub-workflow's budgets. */
export const budgetOfStepKind = (kind: StepKind): keyof Budgets | "none" => (kind === "agent" ? "agents" : kind === "code" ? "cpu" : "none");

export const lineIdOf = (line: { readonly from: LineStart; readonly to: LineEnd }): string => {
  const from =
    "event" in line.from ? `event.${line.from.event}` : "step" in line.from ? `step.${line.from.step}.${line.from.endState}` : `end.${line.from.end}`;
  const to = "step" in line.to ? `step.${line.to.step}` : `end.${line.to.end}`;
  return `${from}>${to}`;
};

/** The place a task waits after travelling a line: the line itself, or the end state it leads to. */
export const placeAtEndOf = (line: GraphLine) => ("end" in line.to ? `end:${line.to.end}` : `line:${line.id}`);

/** A line out of an end state makes that end state the queue in front of its step. */
export const placeAtStartOf = (line: GraphLine) => ("end" in line.from ? `end:${line.from.end}` : `line:${line.id}`);

export const endStateOfPlace = (place: string): Option.Option<string> => (place.startsWith("end:") ? Option.some(place.slice("end:".length)) : Option.none());

export const stepOfPlace = (place: string): Option.Option<string> => (place.startsWith("step:") ? Option.some(place.slice("step:".length)) : Option.none());

export const sameStart = (a: LineStart, b: LineStart) =>
  ("event" in a && "event" in b && a.event === b.event) ||
  ("step" in a && "step" in b && a.step === b.step && a.endState === b.endState) ||
  ("end" in a && "end" in b && a.end === b.end);

export const lineFrom = (graph: WorkflowGraph, start: LineStart): Option.Option<GraphLine> => Arr.findFirst(graph.lines, (line) => sameStart(line.from, start));

/**
 * The first step a new task can enter, including when an end state serves as its queue. An organization that holds agent
 * steps over its spending limit asks it whether a timer's turn would start one.
 */
export const findEntryStep = (graph: WorkflowGraph, event: string): Option.Option<GraphStep> => {
  const maybeEntry = Option.flatMap(lineFrom(graph, { event }), (line) => ("end" in line.to ? lineFrom(graph, { end: line.to.end }) : Option.some(line)));
  return Option.flatMap(maybeEntry, ({ to }) => ("step" in to ? Arr.findFirst(graph.steps, (step) => step.id === to.step) : Option.none()));
};

export const inputPlacesOf = (graph: WorkflowGraph, step: string): ReadonlyArray<string> =>
  graph.lines.filter((line) => "step" in line.to && line.to.step === step).map(placeAtStartOf);

/**
 * THE MANUAL-ENTRY QUEUE of a step: where a task an operator moved to a step waits (`Engine.moveTaskTo`) when the step
 * has several lines into it, so no line it didn't travel claims it. It is a place of the step, never a line of the
 * graph, so it changes no graph, version or registration. A flow waiting there carries `resumeFrom` naming the step and
 * this place (`IWorkflowStore.moveFlow` writes it), so it is found by the reads every take and wait already make of the
 * flows bound to one step.
 */
export const manualPlaceOf = (step: string) => `manual:${step}`;

export const manualStepOfPlace = (place: string): Option.Option<string> =>
  place.startsWith("manual:") ? Option.some(place.slice("manual:".length)) : Option.none();

/** The place a task moved to `step` waits at: the one queue in front of it, or its manual-entry queue when it has several. */
export const moveDestinationOf = (graph: WorkflowGraph, step: string): string => {
  const inputs = inputPlacesOf(graph, step);
  return Option.getOrElse(
    Option.filter(Arr.head(inputs), () => inputs.length === 1),
    () => manualPlaceOf(step),
  );
};

/**
 * Where a task is, as a reader is told it: waiting on a line, in a step, at an end state, or in the manual-entry queue
 * of a step. A line out of an end state is never named: its tasks wait at that end state.
 */
export const taskAtValidator = v.union(
  v.object({ line: v.string() }),
  v.object({ step: v.string() }),
  v.object({ end: v.string() }),
  v.object({ manual: v.string() }),
);
export type TaskAt = Infer<typeof taskAtValidator>;

/** What `taskAtValidator` says of a stored place (`line:`, `step:`, `end:` or `manual:`). Pure. */
export const taskAtOf = (place: string): TaskAt =>
  Option.match(stepOfPlace(place), {
    onSome: (step) => ({ step }),
    onNone: () =>
      Option.match(endStateOfPlace(place), {
        onSome: (end) => ({ end }),
        onNone: () =>
          Option.match(manualStepOfPlace(place), {
            onSome: (manual) => ({ manual }),
            onNone: () => ({ line: place.slice("line:".length) }),
          }),
      }),
  });

/** A missing alternative blocks just the steps that cannot select another model. Other dependencies remain mandatory. */
export const isModelAlternative = (graph: WorkflowGraph, name: string): boolean => {
  const isSource = graph.events.some((event) => "source" in event && Option.exists(Option.fromUndefinedOr(event.source), ({ resource }) => resource === name));
  if (isSource) return false;
  const users = graph.steps.filter((step) => resourcesOf(step).includes(name));
  return (
    users.length > 0 && users.every((step) => Option.exists(modelGroupOf(graph, step), ({ choices }) => choices.some((choice) => choice.resource === name)))
  );
};

/** Preserve every declared choice in order. Older graphs used access.resources as their priority list. */
export const generativeResourceNames = (graph: WorkflowGraph, step: GraphStep): ReadonlyArray<string> => {
  if (step.kind !== "agent") return [];
  if (Option.isSome(Option.fromUndefinedOr(step.modelGroup))) {
    const maybeGroup = Option.filter(modelGroupOf(graph, step), ({ kind }) => kind === "agent");
    return Option.match(maybeGroup, { onNone: () => [], onSome: ({ choices }) => choices.map((choice) => choice.resource) });
  }
  if (!servicesOf(step).includes(AgentRunner.key)) return [];
  return resourcesOf(step).filter((name) =>
    Option.exists(declaredResource(graph, name), (resource) => resource.provider === "agentic" && resource.type === "generative-inference"),
  );
};

/** Type identity only. Each workflow must opt in to run permission on its named worker. */
export const computeWorker: ResourceDeclaration = { provider: "compute", type: "worker" };

/**
 * Each compute worker resource and the steps that name it. Only steps with a machine declaration
 * and explicit run permission participate in automatic starts.
 */
export const computeResourcesOf = (graph: WorkflowGraph): ReadonlyArray<{ readonly resource: string; readonly steps: ReadonlyArray<string> }> =>
  Object.entries(resourcesDeclaredBy(graph))
    .filter(([, declared]) => declared.provider === computeWorker.provider && declared.type === computeWorker.type)
    .map(([resource]) => ({
      resource,
      steps: graph.steps.filter((step) => step.kind !== "workflow" && resourcesOf(step).includes(resource)).map((step) => step.id),
    }));

const resourcesDeclaredBy = (graph: WorkflowGraph): Readonly<Record<string, ResourceDeclaration>> =>
  Option.getOrElse(Option.fromUndefinedOr(graph.resources), () => ({}));

/** Events that bring a new task into the workflow; a change event starts a flow for a task already in it. */
export const createsTasks = (event: GraphEvent) => event.kind !== "change";

/** Check the same outcome-to-queue contract for new declarations and registered graphs. */
export const outcomeProblemsOf = (graph: WorkflowGraph): string[] => {
  const problems: string[] = [];
  const steps = new Map(graph.steps.map((step) => [step.id, step]));
  const events = new Map(graph.events.map((event) => [event.id, event]));
  if (steps.size !== graph.steps.length) problems.push("two steps share an id");
  if (events.size !== graph.events.length) problems.push("two events share an id");
  const ends = new Set(graph.endStates);
  if (ends.size !== graph.endStates.length) problems.push("two workflow end states share an id");
  if (new Set(graph.lines.map((line) => line.id)).size !== graph.lines.length) problems.push("two lines share an id");
  const starts: Array<LineStart> = [];
  for (const line of graph.lines) {
    if (Option.exists(Option.fromUndefinedOr(line.guard), (guard) => !guard.trim())) problems.push(`line ${line.id} has an empty label`);
    if (line.id !== lineIdOf(line)) problems.push(`line ${line.id} should have id ${lineIdOf(line)}`);
    if (starts.some((start) => sameStart(start, line.from))) problems.push(`two lines leave ${lineIdOf(line).slice(0, lineIdOf(line).indexOf(">"))}`);
    starts.push(line.from);
    if ("event" in line.from && !events.has(line.from.event)) problems.push(`line ${line.id} leaves unknown event ${line.from.event}`);
    if ("step" in line.from) {
      const { step, endState } = line.from;
      const maybeStep = Option.fromUndefinedOr(steps.get(step));
      if (Option.isNone(maybeStep)) problems.push(`line ${line.id} leaves unknown step ${step}`);
      else if (!maybeStep.value.endStates.includes(endState)) problems.push(`line ${line.id} leaves unknown end state ${endState} of ${step}`);
    }
    if ("end" in line.from && !ends.has(line.from.end)) problems.push(`line ${line.id} leaves unknown workflow end state ${line.from.end}`);
    if ("step" in line.to && !steps.has(line.to.step)) problems.push(`line ${line.id} enters unknown step ${line.to.step}`);
    if ("end" in line.to && !ends.has(line.to.end)) problems.push(`line ${line.id} enters unknown workflow end state ${line.to.end}`);
    const maybeLimit = Option.fromUndefinedOr(line.limit);
    if (Option.isSome(maybeLimit)) {
      const { times, giveUp } = maybeLimit.value;
      if (!("step" in line.from)) problems.push(`line ${line.id} has a limit, which only a line out of a step's end state has`);
      else {
        const from = line.from;
        if (!Number.isInteger(times) || times < 1) problems.push(`line ${line.id} lets a flow travel it at least once`);
        if (giveUp === from.endState) problems.push(`line ${line.id} gives up through the end state it leaves, ${giveUp}`);
        else if (Option.exists(Option.fromUndefinedOr(steps.get(from.step)), ({ endStates }) => !endStates.includes(giveUp)))
          problems.push(`line ${line.id} gives up through ${giveUp}, which is not an end state of ${from.step}`);
        else if (
          graph.lines.some((other) => Option.isSome(Option.fromUndefinedOr(other.limit)) && sameStart(other.from, { step: from.step, endState: giveUp }))
        )
          problems.push(`line ${line.id} gives up through ${giveUp}, whose own line has a limit`);
      }
    }
  }
  for (const event of graph.events) {
    if (Option.isNone(lineFrom(graph, { event: event.id }))) problems.push(`event ${event.id} has no line out of it`);
  }
  for (const step of graph.steps) {
    if (!step.endStates.length) problems.push(`step ${step.id} has no outcomes`);
    if (step.endStates.some((id) => !id.trim())) problems.push(`step ${step.id} has an empty outcome ID`);
    if (new Set(step.endStates).size !== step.endStates.length) problems.push(`step ${step.id} declares an outcome twice`);
    for (const endState of step.endStates) {
      if (Option.isNone(lineFrom(graph, { step: step.id, endState }))) problems.push(`end state ${endState} of step ${step.id} has nowhere to go`);
    }
    if (inputPlacesOf(graph, step.id).length === 0) problems.push(`step ${step.id} has no line into it`);
  }
  return problems;
};

/** Every structural problem in a graph, so a broken definition is refused at registration, not mid-run. */
export const problemsOf = (graph: WorkflowGraph): ReadonlyArray<string> => {
  const problems = [...modelGroupProblems(graph), ...outcomeProblemsOf(graph)];
  const events = new Map(graph.events.map((event) => [event.id, event]));
  const ends = new Set(graph.endStates);
  for (const event of graph.events) {
    if (event.kind === "change") {
      for (const end of Option.toArray(Option.fromUndefinedOr(event.resumes))) {
        if (!ends.has(end)) problems.push(`event ${event.id} resumes unknown end state ${end}`);
      }
    }
    if (event.kind === "timer") {
      const maybeProblem = Option.fromUndefinedOr(event.fieldsProblem);
      const fields: unknown = event.fields;
      if (Option.isSome(maybeProblem)) problems.push(`timer event ${event.id} cannot start a turn: ${maybeProblem.value}`);
      else if (Option.isNone(Option.fromUndefinedOr(fields))) problems.push(`timer event ${event.id} has no fields for its turn task`);
    }
    if (event.kind === "list" && !ends.has(event.leftAs))
      problems.push(`event ${event.id} ends a task that left its list in ${event.leftAs}, which is not an end state of the workflow`);
    if (event.kind === "list" && !graph.steps.some((step) => Option.contains(Option.fromUndefinedOr(step.syncs), event.id)))
      problems.push(`list event ${event.id} has no step that syncs it`);
  }
  for (const step of graph.steps) {
    const maybeAccess = Option.fromUndefinedOr(step.access);
    const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
    if (
      isDecision(step) &&
      (servicesOf(step).includes(AgentRunner.key) ||
        resourcesOf(step).some((name) => Option.exists(declaredResource(graph, name), ({ type }) => type === "generative-inference")))
    ) {
      problems.push(`decision step ${step.id} cannot use generative inference`);
    }
    if ((step.kind === "workflow") !== Option.isSome(maybeSubWorkflow))
      problems.push(`step ${step.id} must name a sub-workflow exactly when its kind is workflow`);
    const maybeReturningEach = Option.flatMap(maybeSubWorkflow, (workflow) =>
      Option.all([Option.fromUndefinedOr(workflow.each), Option.fromUndefinedOr(workflow.returns)]),
    );
    if (Option.isSome(maybeReturningEach))
      problems.push(`step ${step.id} runs a task per entry of ${maybeReturningEach.value[0]}, so it collects their fields rather than returning one's`);
    if (step.kind === "workflow" && Option.isSome(maybeAccess))
      problems.push(`step ${step.id} is a sub-workflow step, whose code runs in its own workflow, so it declares no access`);
    const maybeAffinityBranch = Option.fromUndefinedOr(step.affinityBranch);
    if (Option.isSome(maybeAffinityBranch)) {
      if (step.kind === "workflow") problems.push(`step ${step.id} is a sub-workflow step and cannot declare an affinityBranch`);
      for (const problem of affinityBranchProblems(maybeAffinityBranch.value)) {
        problems.push(`step ${step.id} affinityBranch: ${problem}`);
      }
    }
    const maybeTasks = Option.flatMap(maybeAccess, (access) => Option.fromUndefinedOr(access.tasks));
    for (const workflow of Option.match(maybeTasks, { onNone: () => [], onSome: ({ read, write }) => [...read, ...write] })) {
      if (workflow.length === 0) problems.push(`step ${step.id} names a workflow with no name in its access`);
    }
    for (const name of resourcesOf(step)) {
      if (Option.isNone(declaredResource(graph, name))) problems.push(`step ${step.id} uses the resource ${name}, which the workflow does not declare`);
    }
    const maybeSettledBy = Option.fromUndefinedOr(step.inputsSettledBy);
    for (const end of Option.getOrElse(maybeSettledBy, () => [])) {
      if (!ends.has(end)) problems.push(`step ${step.id} settles its inputs by ${end}, which is not an end state of the workflow`);
    }
    if (Option.exists(maybeSettledBy, (settledBy) => settledBy.length === 0)) problems.push(`step ${step.id} names no end state that settles its inputs`);
    const maybeSyncs = Option.fromUndefinedOr(step.syncs);
    if (Option.isSome(maybeSyncs)) {
      const isList = Option.exists(Option.fromUndefinedOr(events.get(maybeSyncs.value)), ({ kind }) => kind === "list");
      if (!isList) problems.push(`step ${step.id} syncs ${maybeSyncs.value}, which is not a list event of the workflow`);
      if (step.kind !== "code") problems.push(`step ${step.id} syncs a list, which only a code step does`);
    }
    const maybeRetries = Option.fromUndefinedOr(step.retries);
    if (Option.isSome(maybeRetries)) {
      const { limit, delayMs, giveUp } = maybeRetries.value;
      if (step.kind === "workflow") problems.push(`step ${step.id} is a sub-workflow step, which has no runs to retry`);
      if (!Number.isInteger(limit) || limit < 1) problems.push(`step ${step.id} retries a run at least once`);
      if (delayMs < 0) problems.push(`step ${step.id} waits no less than 0 ms between tries`);
      if (!step.endStates.includes(giveUp)) problems.push(`step ${step.id} gives up through ${giveUp}, which is not one of its end states`);
    }
  }
  // A worker started for one compute resource takes only its steps, so a step can't run on two kinds of machine.
  const workers = computeResourcesOf(graph);
  const computeSteps = workers.flatMap(({ steps }) => steps);
  for (const step of graph.steps) {
    const maybeMachine = Option.fromUndefinedOr(step.machine);
    if (Option.isNone(maybeMachine)) continue;
    const machine = maybeMachine.value;
    const maybeWorker = Arr.findFirst(workers, ({ steps }) => steps.includes(step.id));
    if (Option.isNone(maybeWorker)) problems.push(`step ${step.id} needs a compute worker resource for its machine`);
    else if (!Option.exists(declaredResource(graph, maybeWorker.value.resource), (worker) => allows(worker, { ...computeWorker, permission: "run" }))) {
      problems.push(`step ${step.id} needs run permission on compute worker ${maybeWorker.value.resource}`);
    }
    if (servicesOf(step).includes(AgentRunner.key) && runsBundledWorker(machine.command)) {
      problems.push(`step ${step.id} requires AgentRunner, which the bundled compute worker does not provide. Use a custom worker with AgentRunner`);
    }
    if (Option.exists(Option.fromUndefinedOr(machine.module), (module) => !module.trim())) problems.push(`step ${step.id} needs a nonempty workflow module`);
    if (Option.exists(Option.fromUndefinedOr(machine.most), (most) => !Number.isSafeInteger(most) || most < 0))
      problems.push(`step ${step.id} needs a nonnegative whole machine limit`);
    if (!machine.image.trim() || !Option.exists(Arr.head(machine.command), (executable) => executable.trim().length > 0))
      problems.push(`step ${step.id} needs a machine image and command`);
    for (const size of [machine.cpus, machine.memoryGib, machine.timeoutSeconds]) {
      if (!Number.isFinite(size) || size <= 0) problems.push(`step ${step.id} needs positive, finite CPUs, memory and timeout`);
    }
    const paths = new Set<string>();
    for (const { filesystem, path } of machine.filesystems) {
      const mayMount = Option.exists(declaredResource(graph, filesystem), (declared) =>
        allows(declared, { provider: "compute", type: "filesystem", permission: "mount" }),
      );
      if (!resourcesOf(step).includes(filesystem) || !mayMount) {
        problems.push(`step ${step.id} needs mount access to compute filesystem ${filesystem}`);
      }
      if (!path.startsWith("/") || paths.has(path)) problems.push(`step ${step.id} needs a distinct absolute mount path for ${filesystem}`);
      paths.add(path);
    }
    const maybeGitMirrors = Option.fromUndefinedOr(machine.gitMirrors);
    if (Option.isSome(maybeGitMirrors)) {
      if (Option.isNone(gitMirrorMountOf(machine)))
        problems.push(`step ${step.id} keeps its git mirrors on ${maybeGitMirrors.value}, which its machine does not mount`);
      if (gitMirrorRepositoriesOf(graph, step).length === 0)
        problems.push(`step ${step.id} keeps git mirrors, so it needs read access to a git-host repository resource`);
    }
  }
  for (const { resource, steps } of workers) {
    const machines = Arr.getSomes(graph.steps.filter((step) => steps.includes(step.id)).map((step) => Option.fromUndefinedOr(step.machine)));
    const caps = new Set(machines.map((machine) => Option.match(Option.fromUndefinedOr(machine.most), { onNone: () => "no limit", onSome: String })));
    if (caps.size > 1) problems.push(`steps using compute worker ${resource} must agree on its machine limit`);
  }
  for (const step of new Set(computeSteps)) {
    if (computeSteps.filter((one) => one === step).length > 1) problems.push(`step ${step} uses more than one compute worker resource`);
  }
  for (const [name, resource] of Object.entries(resourcesDeclaredBy(graph))) {
    // Convex stores the names as field names, which start with a letter and hold only ASCII.
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) problems.push(`resource ${name} has a name that is not a letter followed by letters, digits and underscores`);
    if (resource.provider.length === 0 || resource.type.length === 0) problems.push(`resource ${name} names no provider or no type`);
    const permissions = Option.getOrElse(Option.fromUndefinedOr(resource.permissions), () => []);
    for (const permission of permissions) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,60}$/.test(permission))
        problems.push(`resource ${name} declares the permission "${permission}", which is not a word of letters, digits, underscores and hyphens`);
    }
    if (new Set(permissions).size !== permissions.length) problems.push(`resource ${name} declares a permission twice`);
  }
  if (Option.exists(Option.fromUndefinedOr(graph.inProgress), ({ limit }) => !(Number.isInteger(limit) && limit >= 1)))
    problems.push("the workflow lets at least one task be in progress at once");
  const maybeKeeping = warmKeepingOf(graph);
  if (Option.exists(maybeKeeping, (keeping) => keeping.kind === "idle" && !(Number.isSafeInteger(keeping.seconds) && keeping.seconds >= 1)))
    problems.push("the workflow keeps an idle machine waiting a whole number of seconds, at least 1");
  if (Option.isSome(maybeKeeping) && !graph.steps.some((step) => Option.isSome(Option.fromUndefinedOr(step.machine))))
    problems.push("the workflow keeps its machines warm, so at least one of its steps declares a machine");
  const keepers = [{ who: "the workflow", keeps: graph }, ...graph.steps.map((step) => ({ who: `step ${step.id}`, keeps: step }))];
  for (const { who, keeps } of keepers) {
    const maybeRetention = Option.fromUndefinedOr(keeps.retention);
    const maybeDays = Option.flatMap(maybeRetention, (retention) => Option.fromUndefinedOr(retention.days));
    const maybeRuns = Option.flatMap(maybeRetention, (retention) => Option.fromUndefinedOr(retention.keepAtLeastRuns));
    if (Option.exists(maybeDays, (days) => !(days >= 0))) problems.push(`${who} keeps its records no fewer than 0 days`);
    // A gate reads its newest settled run, so every step keeps at least its newest one.
    if (Option.exists(maybeRuns, (runs) => !(Number.isInteger(runs) && runs >= 1))) problems.push(`${who} keeps at least its newest run`);
  }
  return problems;
};

/** The end state of a step making one sub-workflow task per list entry, reached once every one of them has ended. */
export const everySubWorkflowTaskEnded = "ended";

/**
 * One thing a step, or a call that sent the task back, said about a task, at the time it was said. `step` is absent on a
 * note no step wrote, such as the reason a task was requeued, or the first of a task's newest 1,024 notes saying that
 * older ones are left out. `workflow` names the task's workflow, which differs from
 * the reader's for a note on a parent task.
 */
/** The run that wrote a note on another workflow's or another task's behalf (`StepOutcome.others`): its workflow, step and task. */
export const noteWriterValidator = v.object({ workflow: v.string(), step: v.string(), task: v.string() });
export type NoteWriter = Infer<typeof noteWriterValidator>;

export const taskNoteValidator = v.object({
  workflow: v.string(),
  step: v.optional(v.string()),
  note: v.string(),
  at: v.number(),
  /** Set on a note another task's run wrote through `others`: who wrote it, as fields to match on, not words. */
  by: v.optional(noteWriterValidator),
});
export type TaskNote = Infer<typeof taskNoteValidator>;

export const withdrawalValidator = v.object({ endState: v.string(), at: v.number(), note: v.string() });

/**
 * Where a sub-workflow task came from: the parent workflow, the sub-workflow step and the parent task that started it,
 * the parent's flow waiting in that step, and the list entry it is for.
 */
export const parentRefValidator = v.object({ workflow: v.string(), step: v.string(), task: v.string(), flow: v.string(), entryIndex: v.number() });
export type ParentRef = Infer<typeof parentRefValidator>;

/**
 * The workforce hooks (Convex function handles) a workflow component schedules to reach the host organization:
 * `startSubWorkflowTasks` creates sub-workflow tasks, `subWorkflowTaskEnded` tells a parent that one of them ended,
 * `timerTurnDue` is asked before a timer's turn starts a task, and `emitStepTelemetry` is an optional action hook
 * that forwards step wait-time and execution-time lifecycle events to observability.
 */
export const workforceHooksValidator = v.object({
  startSubWorkflowTasks: v.string(),
  subWorkflowTaskEnded: v.string(),
  timerTurnDue: v.optional(v.string()),
  emitStepTelemetry: v.optional(v.string()),
  /** Deletes the stored transcripts of deleted runs the component queued (`releasedFiles`); absent where the organization exports none. */
  releaseFiles: v.optional(v.string()),
  /** Admits runnable tasks for steps bound to first-party runner groups (`admitPoolWork`); absent when no worker pool is wired. */
  admitPoolWork: v.optional(v.string()),
});
export type WorkforceHooks = Infer<typeof workforceHooksValidator>;

/**
 * What one step run spent and used, as the worker measured it; the old platform's step records keep the same figures.
 * Input tokens are split by how the provider prices them; `requests` counts the API calls an agent made, and `costUsd`
 * is what those calls cost in US dollars, as the organization's agent runner reports it.
 */
export const stepSpendValidator = v.object({
  fresh: v.number(),
  cacheWrite: v.number(),
  cacheRead: v.number(),
  output: v.number(),
  requests: v.number(),
  costUsd: v.number(),
  compiles: v.number(),
});
export type StepSpend = Infer<typeof stepSpendValidator>;
export const noSpend: StepSpend = { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 };

export const stepUsedValidator = v.object({
  /** CPU of the worker process's own work while the step ran. */
  ownCpuSeconds: v.number(),
  /**
   * CPU of the processes that ended while the step ran, as the worker's system counts them (`StepMeter`). Missing where
   * the worker's system can't say, which is unknown and not 0. Up to 8.0.0 the step reported it, and a step that
   * reported nothing has 0: rows and workers of those versions always hold a number here.
   */
  childCpuSeconds: v.optional(v.number()),
  peakMemoryMb: v.number(),
  filesWritten: v.number(),
});
export type StepUsed = Infer<typeof stepUsedValidator>;
export const nothingUsed: StepUsed = { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 };

export const activityUsageValidator = v.union(
  v.object({ provider: v.string(), model: v.string(), unit: v.literal("usd"), value: v.number() }),
  v.object({ provider: v.string(), model: v.string(), unit: v.literal("percent"), subscription: v.string(), window: v.string(), value: v.number() }),
);

/**
 * What a step said it used beyond what its worker measured (`Workflow.withUsed`): compiles outside the metered
 * `ProgramBuild` and usage it paid for. It is kept beside the measured figures and never added to them, so a step that
 * reports nothing, reports a measured charge again or reports too much leaves the measured totals as they are. Each
 * field is present only when the step reported some.
 */
export const stepReportedValidator = v.object({
  compiles: v.optional(v.number()),
  usage: v.optional(v.array(activityUsageValidator)),
});
export type StepReported = Infer<typeof stepReportedValidator>;

/**
 * A worker's measurements of one step run, sent with its end state or its failure. `spend` and `usage` hold only what
 * the worker measured (since 8.11.0; a step that reported compiles or usage before it had them added in, and no
 * workflow package did).
 */
export const stepMeasurementsValidator = v.object({
  /**
   * The run used a model the worker could not fully measure, so its `usage` (and, for a model call the step made
   * through its own `Resources`, its `spend`) leaves that out: unknown, not 0. Set where an agent run gave no charges,
   * and since 8.11.0 where the step called a generation or classification resource itself rather than through the
   * metered `AgentRunner`.
   */
  usageIncomplete: v.optional(v.boolean()),
  usage: v.optional(v.array(activityUsageValidator)),
  /** What the step reported, kept apart from what was measured; absent when it reported nothing (since 8.11.0). */
  reported: v.optional(stepReportedValidator),
  spend: stepSpendValidator,
  used: stepUsedValidator,
  /** The agent (provider and model) that ran an agent step; absent for a step that ran no agent. */
  agent: v.optional(v.string()),
  /** Names of the files the step wrote. */
  files: v.array(v.string()),
  /** The transcripts of the agent runs the step made, kept through the organization's `FileStore`. */
  transcripts: v.array(taskFileValidator),
  /** What the step read of its inputs, as one fingerprint, for the next run of the step to compare (`inputsChanged`). */
  fingerprint: v.optional(v.string()),
});
export type StepMeasurements = Infer<typeof stepMeasurementsValidator>;

/** A failed step's error as its record keeps it: 8,000 characters, the start and the end of a longer one. */
export const errorKept = (error: string): string =>
  error.length <= 8000 ? error : `${error.slice(0, 5000)}\n… ${error.length - 8000} characters of the error left out …\n${error.slice(-3000)}`;

/** The 32-bit FNV-1a hash of a text's characters, in eight hexadecimal digits. */
export const fnv1aHexOf = (text: string): string => {
  let hash = 0x811c9dc5;
  for (const character of text) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

/** A short fingerprint of a graph, recorded on every step run so a record says which version of its workflow ran. */
export const versionOf = (graph: WorkflowGraph): string => fnv1aHexOf(JSON.stringify(graph));

/**
 * One place of a workflow's diagram, as the renderer names it: a line by its id, a step by its id, an end state by its
 * name. `inFrontOf` names a step and means its whole queue: every task waiting on any line into it.
 */
export const placeRefValidator = v.union(
  v.object({ line: v.string() }),
  v.object({ step: v.string() }),
  v.object({ end: v.string() }),
  v.object({ inFrontOf: v.string() }),
);
export type PlaceRef = Infer<typeof placeRefValidator>;

/** A write to another task (`others`) a run made that was not applied: the task, its workflow, and why, in words. */
export const skippedOtherValidator = v.object({ workflow: v.string(), task: v.string(), reason: v.string() });
export type SkippedOther = Infer<typeof skippedOtherValidator>;

/**
 * The end states of a workflow that one of its change events resumes: a task there waits for a change, not done. A
 * parent's sub-workflow step doesn't end on one, so they are no end states of that step.
 */
export const resumableEndsOf = (graph: WorkflowGraph): ReadonlySet<string> =>
  new Set(graph.events.flatMap((event) => (event.kind === "change" ? Option.toArray(Option.fromUndefinedOr(event.resumes)) : [])));
