import type { AffinityBranch } from "../affinity-branch";
import type { MachineSpec } from "../compute/machine";
import { type DeclaredResources, type GroupName, type ModelGroups, modelGroupProblems, modelGroupsOf } from "../model-groups";
import type { ActivityClassifier } from "../activity";
import type { ResourceEventMapper } from "../resource-events";
import { Array as Arr, Cause, Effect, Exit, Option, Predicate, Record, Schema, type Types } from "effect";
import type { ImageRequirement, WorkflowStepImages, WorkflowStepImagesOf } from "../runner-groups";
import {
  type Budgets,
  everySubWorkflowTaskEnded,
  type GraphEvent,
  type GraphStep,
  type KeepWarm,
  lineIdOf,
  outcomeProblemsOf,
  resumableEndsOf,
  type Retention,
  type ReviewSettings,
  type StepAccessGraph,
  type WorkflowGraph,
  type WorkflowPackage,
} from "../graph";
import { optionalField } from "../optional-field";
import { type FieldWriters, outcome, type StepOutcome, withFingerprint, withListed } from "./outcome";
import { OLD_NAMES, refuseOldNames } from "./old-names";
import { isOfThisVersion, needsRebuild } from "./step-version";
import type {
  AnyRunnableStep,
  AnyStep,
  Granted,
  NoTasksGrant,
  RunnableStep,
  ServiceKey,
  ServicesOfSteps,
  StepAccess,
  StepActivity,
  StepImagesOfSteps,
  StepInput,
  SubWorkflowStep,
  TasksGrant,
} from "./step";
import type { FieldsSchema, TaskSchema } from "./task-schema";

export * from "./outcome";

/**
 * One workflow: its task schema, the steps tasks go through, the lines between them, the events that start flows,
 * the end states it names and its budget defaults. `graph` is the form the Convex component runs; `runnableSteps` is
 * what workers run, and `Services` what its steps require of the worker running them. `package` is the npm package it
 * comes from, as that package's build recorded it, which an organization records when it registers the workflow; none
 * for a workflow defined outside a package build.
 */
export interface WorkflowDefinition<
  Fields extends FieldsSchema = FieldsSchema,
  EndState extends string = string,
  Services = unknown,
  StepImages extends WorkflowStepImages = WorkflowStepImages,
> {
  readonly name: string;
  readonly maybeReview: Option.Option<ReviewSettings>;
  readonly package: Option.Option<WorkflowPackage>;
  readonly task: TaskSchema<Fields>;
  readonly endStates: ReadonlyArray<EndState>;
  readonly graph: WorkflowGraph;
  readonly runnableSteps: Readonly<Record<string, RunnableStep<Fields["Type"], string, Services>>>;
  /** Pure mappers from incoming resource provider events to raw task fields, keyed by start event id. */
  readonly eventMappers: Readonly<Record<string, ResourceEventMapper>>;
  /** Pure map of machine-declaring step IDs to their literal container image requirements (`bindWorkflowRunnerGroups`). */
  readonly stepImages: StepImages;
}

/** A workflow whatever its fields and services are, for code that runs or reads all of them. */
export interface AnyWorkflow<out Services = unknown> extends Omit<WorkflowDefinition, "runnableSteps"> {
  readonly runnableSteps: Readonly<Record<string, AnyRunnableStep<Services>>>;
}

/** The fields a timer's turn names, as stored (encoded), each checked against the task schema where the workflow is made. */
export interface TurnFields<in Writers> {
  /** Holds only the type of what `fields` may set. */
  readonly _Writers: Types.Contravariant<Writers>;
  readonly fields: Readonly<Record<string, unknown>>;
}
export const turnWith = <const Named extends object>(fields: Named): TurnFields<FieldWriters<Named>> => ({
  _Writers: () => {},
  fields: Record.fromEntries(Object.entries(fields)),
});

/** Every event is one of these with `...EVENT_DEFAULTS` before it. */
export type EventDefinition<Fields, Encoded = Record<string, unknown>> = { readonly maybeTitle: Option.Option<string> } & (
  | {
      readonly kind: "task" | "request";
      readonly maybeSource: Option.Option<{ readonly resource: string; readonly eventTypes: readonly string[] }>;
      readonly maybeMapEvent: Option.Option<ResourceEventMapper>;
    }
  | { readonly kind: "change"; readonly field: keyof Fields & string; readonly maybeResumes: Option.Option<string> }
  /**
   * A turn every `everyMs`: a new task whose fields are what the task schema decodes from `turnFields`, as stored (encoded),
   * or from `{}` when it names none. Every field they leave out needs a default, so a workflow whose other events
   * bring tasks with required fields names its turn's values here (`turnWith`) and its schema keeps refusing a task without
   * them. A timer whose turn cannot be decoded, or names a field the schema doesn't have, is refused when the workflow is
   * registered.
   */
  | { readonly kind: "timer"; readonly everyMs: number; readonly turnFields: TurnFields<FieldWriters<Encoded>> }
  /**
   * A declared item list, kept as tasks by the step that syncs it (`syncList`): each item's task arrives here, keyed by its
   * string field `key`, and one whose item leaves the list before it ends ends in `leftAs`, one of the workflow's end states.
   */
  | { readonly kind: "list"; readonly key: StringFieldOf<Fields>; readonly leftAs: string }
);

/** What an event has unless it says otherwise: no title, no source, no event mapper, no end state it resumes, and a turn of `{}`. */
export const EVENT_DEFAULTS = {
  maybeTitle: Option.none(),
  maybeSource: Option.none(),
  maybeMapEvent: Option.none<ResourceEventMapper>(),
  maybeResumes: Option.none(),
  turnFields: turnWith({}),
} as const;

/** The fields of `Fields` that hold a string. */
type StringFieldOf<Fields> = { [K in keyof Fields]: Fields[K] extends string ? K : never }[keyof Fields] & string;

/** The list fields of `Fields` whose entries are tasks of a workflow with `Entry` fields. */
type ListFieldOf<Fields, Entry> = { [K in keyof Fields]: Fields[K] extends ReadonlyArray<Entry> ? K : never }[keyof Fields] & string;

/** The fields a parent and its sub-workflow's tasks both have, with the same type: those a child can return to its parent. */
type SharedFieldOf<Fields, Child> = { [K in keyof Fields & keyof Child]: Child[K] extends Fields[K] ? K : never }[keyof Fields & keyof Child] & string;

/** A step returns the stable ID. A labelled outcome also names the queue leaving it. */
export type Outcome<Id extends string> = Id | { readonly id: Id; readonly label: string };
export type Outcomes<Id extends string> = readonly [Outcome<Id>, ...Outcome<Id>[]];

/** The access of a step that uses nothing: `{ ...Workflow.NO_ACCESS, services: [FileStore.FileStore] }` names what it does. */
export const NO_ACCESS: StepAccess<readonly [], NoTasksGrant> = { services: [], tasks: { read: [], write: [] }, resources: [] };

/** What a step has unless it says otherwise. One object serves every kind of step, and each takes from it what it knows. */
export const STEP_DEFAULTS = {
  maybeActivity: Option.none(),
  maybeMachine: Option.none(),
  maybeAffinityBranch: Option.none(),
  maybeRetries: Option.none(),
  maybeRetention: Option.none(),
  access: NO_ACCESS,
  returns: [],
  maybeCollect: Option.none(),
} as const;

/** What a step's activity has unless it says otherwise: its code does the work, with no question and no effect. */
export const ACTIVITY_DEFAULTS = { maybeQuestion: Option.none(), effects: [], classifiers: [], kind: "code" } as const;

/** What a line has unless it says otherwise. */
export const LINE_DEFAULTS = { maybeLimit: Option.none() } as const;

/**
 * The settings of a workflow that says nothing about them: no resource, no model group, the platform's own retention, and
 * machines removed once nothing waits for them.
 */
export const WORKFLOW_DEFAULTS = {
  maybeTitle: Option.none(),
  maybeDescription: Option.none(),
  maybePackage: Option.none(),
  maybeRetention: Option.none(),
  maybeInProgress: Option.none(),
  keepWarm: { kind: "never" },
  maybeReview: Option.none(),
  resources: Record.empty<never, never>(),
  modelGroups: Record.empty<never, never>(),
} as const;

/** What a code step does, itself or by a person. A classifier's work is a `decision` step's. */
export interface CodeActivity extends StepActivity {
  readonly kind: "code" | "human";
  readonly classifiers: readonly [];
}
/** What an agent step or a sub-workflow does. */
export interface DescribedActivity extends StepActivity {
  readonly kind: "code";
  readonly classifiers: readonly [];
}
/** What a decision step's classifier judges. */
export interface DecisionActivity extends StepActivity {
  readonly kind: "code";
  readonly classifiers: ReadonlyArray<ActivityClassifier>;
}

/** A step's code: what it may use (`access`), and its `run`, which may require only that. */
interface RunnableStepInput<
  Fields,
  EndState extends string,
  Services extends ReadonlyArray<ServiceKey>,
  Grant extends TasksGrant,
  MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
> {
  readonly endStates: Outcomes<EndState>;
  readonly maybeMachine: MaybeMachine;
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  readonly access: StepAccess<Services, Grant>;
  readonly run: (input: StepInput<Fields>) => Effect.fn.Return<StepOutcome<NoInfer<EndState>, Fields>, unknown, NoInfer<Granted<Services, Grant>>>;
  readonly maybeRetries: Option.Option<{ readonly limit: number; readonly delayMs: number; readonly giveUp: NoInfer<EndState> }>;
  /** What this step's records keep, over its workflow's. */
  readonly maybeRetention: Option.Option<Retention>;
}

/** Check standalone steps against the groups of the workflow that imports them, too. */
type Assignment<Groups extends ModelGroups> =
  | { readonly kind: "agent"; readonly maybeModelGroup: Option.Option<GroupName<Groups, "agent">> }
  | { readonly kind: "code"; readonly maybeModelGroup: Option.Option<GroupName<Groups, "decision">> }
  | { readonly kind: "workflow" };

type CodeStep<
  Fields,
  EndState extends string,
  Services,
  Group extends string = never,
  MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
> = RunnableStep<Fields, EndState, Services, Group, MaybeMachine> & {
  readonly kind: "code";
};
type AgentStep<
  Fields,
  EndState extends string,
  Services,
  Group extends string,
  MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
> = RunnableStep<Fields, EndState, Services, Group, MaybeMachine> & { readonly kind: "agent" };

/** Every input is a step's with `...STEP_DEFAULTS` before it. */
export interface StepBuilder<Fields, Groups extends ModelGroups = Record<never, never>> {
  code<
    const EndState extends string,
    const Services extends ReadonlyArray<ServiceKey>,
    const Grant extends TasksGrant,
    const MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
  >(
    input: RunnableStepInput<Fields, EndState, Services, Grant, MaybeMachine> & { readonly maybeActivity: Option.Option<CodeActivity> },
  ): CodeStep<Fields, EndState, Granted<Services, Grant>, never, MaybeMachine>;
  /** A code step that asks a classifier: the model of `modelGroup` that is free when the task is taken. */
  decision<
    const EndState extends string,
    const Group extends GroupName<Groups, "decision">,
    const Services extends ReadonlyArray<ServiceKey>,
    const Grant extends TasksGrant,
    const MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
  >(
    input: RunnableStepInput<Fields, EndState, Services, Grant, MaybeMachine> & { readonly activity: DecisionActivity; readonly modelGroup: Group },
  ): CodeStep<Fields, EndState, Granted<Services, Grant>, Group, MaybeMachine>;
  agent<
    const EndState extends string,
    const Group extends GroupName<Groups, "agent">,
    const Services extends ReadonlyArray<ServiceKey>,
    const Grant extends TasksGrant,
    const MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
  >(
    input: RunnableStepInput<Fields, EndState, Services, Grant, MaybeMachine> & {
      readonly maybeActivity: Option.Option<DescribedActivity>;
      readonly modelGroup: Group;
    },
  ): AgentStep<Fields, EndState, Granted<Services, Grant>, Group, MaybeMachine>;
  /**
   * One task of `workflow` with this task's fields; the step ends with the end state that task reaches. An end the
   * child's change events resume is no end of this step: the step waits on while the child is parked there.
   */
  workflow<ChildFields extends FieldsSchema, ChildEnd extends string>(input: {
    readonly maybeActivity: Option.Option<DescribedActivity>;
    readonly workflow: WorkflowDefinition<ChildFields, ChildEnd>;
    /** Fields of the child copied onto this task when the child's end ends this step, such as what blocked it. */
    readonly returns: ReadonlyArray<SharedFieldOf<Fields, ChildFields["Type"]>>;
  }): SubWorkflowStep<ChildEnd>;
  /**
   * An inputs gate: `read` fingerprints what the workflow works from (files, records), and the step ends "changed" when
   * that differs from the fingerprint of the last turn that settled one, or when none has, and "unchanged" otherwise. A
   * turn settles its fingerprint when its task ends in one of `settledBy`, the workflow's success end states, as
   * decomp-service's `runIfInputsChanged` compares with its last successful run. A turn that saw a change and then
   * failed settles nothing, so the next one does the work again. Put first in a workflow a timer starts, it lets a turn
   * do its work only when its inputs changed.
   */
  inputsChanged<
    const Services extends ReadonlyArray<ServiceKey>,
    const Grant extends TasksGrant,
    const MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
  >(input: {
    readonly maybeMachine: MaybeMachine;
    readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
    readonly access: StepAccess<Services, Grant>;
    readonly read: (input: StepInput<Fields>) => Effect.fn.Return<string, unknown, NoInfer<Granted<Services, Grant>>>;
    readonly settledBy: ReadonlyArray<string>;
  }): CodeStep<Fields, "changed" | "unchanged", Granted<Services, Grant>, never, MaybeMachine>;
  /**
   * Reads a declared item list, the `list` event `list`: `read` returns every item on it now, each as its task's fields,
   * and the step ends "synced" once the list's tasks are in step with it (each new item a task, each item gone from it
   * ended in the event's `leftAs`). Put in a workflow a timer starts, it keeps the list's tasks in step as it changes.
   */
  syncList<
    const Services extends ReadonlyArray<ServiceKey>,
    const Grant extends TasksGrant,
    const MaybeMachine extends Option.Option<MachineSpec> = Option.Option<never>,
  >(input: {
    readonly maybeMachine: MaybeMachine;
    readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
    readonly access: StepAccess<Services, Grant>;
    readonly list: string;
    readonly read: (input: StepInput<Fields>) => Effect.fn.Return<ReadonlyArray<Fields>, unknown, NoInfer<Granted<Services, Grant>>>;
  }): CodeStep<Fields, "synced", Granted<Services, Grant>, never, MaybeMachine>;
  /**
   * One task of `workflow` per entry of the list field `each`; the step ends with `ended` once all of them have.
   * With `maybeCollect`, each one that ends in its `endState` has its fields appended to the list field `into`.
   */
  each<ChildFields extends FieldsSchema, ChildEnd extends string>(input: {
    readonly maybeActivity: Option.Option<DescribedActivity>;
    readonly workflow: WorkflowDefinition<ChildFields, ChildEnd>;
    readonly each: ListFieldOf<Fields, ChildFields["Type"]>;
    readonly maybeCollect: Option.Option<{ readonly endState: NoInfer<ChildEnd>; readonly into: ListFieldOf<Fields, ChildFields["Type"]> }>;
  }): SubWorkflowStep<typeof everySubWorkflowTaskEnded>;
}

/** A step as a line sees it. */
interface WithEndStates {
  readonly endStates: ReadonlyArray<string>;
}

type LineStartOf<Steps extends Record<string, WithEndStates>, Events, EndState extends string> =
  | { readonly event: keyof Events & string }
  | { [K in keyof Steps & string]: { readonly step: K; readonly endState: Steps[K]["endStates"][number] } }[keyof Steps & string]
  | { readonly end: EndState };

type LineEndOf<Steps, EndState extends string> = { readonly step: keyof Steps & string } | { readonly end: EndState };

/** Every line is one of these with `...LINE_DEFAULTS` before it. */
export interface LineDefinition<Steps extends Record<string, WithEndStates>, Events, EndState extends string> {
  readonly from: LineStartOf<Steps, Events, EndState>;
  readonly to: LineEndOf<Steps, EndState>;
  /**
   * On a line out of a step's end state: after a flow has travelled it `times` times, the step's next end in that state
   * leaves through `giveUp`, another of that step's end states, instead (`LineLimit` in `graph.ts`).
   */
  readonly maybeLimit: Option.Option<{ readonly times: number; readonly giveUp: Steps[keyof Steps]["endStates"][number] }>;
}

const accessOf = ({ services, tasks, resources }: StepAccess): StepAccess => ({
  services: [...services],
  tasks: { read: [...tasks.read], write: [...tasks.write] },
  resources: [...resources],
});

const outcomesOf = <Id extends string>(outcomes: Outcomes<Id>) => ({
  endStates: outcomes.map((outcome) => (typeof outcome === "string" ? outcome : outcome.id)),
  outcomeLabels: new Map(
    outcomes.flatMap((outcome): ReadonlyArray<readonly [string, string]> => (typeof outcome === "string" ? [] : [[outcome.id, outcome.label]])),
  ),
});

/** Bind BPMN outcome names to prebuilt steps. Each outcome can have only one name across code and diagram. */
export const withOutcomeLabels = <
  Step extends { readonly endStates: readonly string[]; readonly outcomeLabels: ReadonlyMap<string, string> },
  const Labels extends object,
>(
  step: Step,
  labels: Labels & { readonly [Id in keyof Labels]: Id extends Step["endStates"][number] ? string : never },
): Step => {
  const outcomeLabels = new Map(step.outcomeLabels);
  for (const [id, label] of Object.entries<unknown>(labels)) {
    if (!step.endStates.includes(id)) throw new Error(`Cannot label unknown outcome ${id}`);
    if (outcomeLabels.has(id)) throw new Error(`Outcome ${id} already has a label`);
    if (typeof label !== "string" || !label.trim()) throw new Error(`Outcome ${id} needs a nonempty label`);
    outcomeLabels.set(id, label);
  }
  return { ...step, outcomeLabels };
};

/** What a code or agent step has when its kind of step doesn't say it, once its input is known to say nothing under an old name. */
const defaultsOf = (what: string, input: object, oldNames: Readonly<Record<string, string>>) => {
  refuseOldNames(what, input, oldNames);
  return {
    outcomeLabels: new Map<string, string>(),
    maybeActivity: Option.none(),
    maybeModelGroup: Option.none(),
    maybeRetries: Option.none(),
    maybeRetention: Option.none(),
    maybeInputsSettledBy: Option.none(),
    maybeSyncs: Option.none(),
  } as const;
};

const stepBuilder = <Fields, Groups extends ModelGroups>(): StepBuilder<Fields, Groups> => ({
  syncList: (input) => ({
    ...defaultsOf("a step that syncs a list", input, OLD_NAMES.step),
    kind: "code",
    endStates: ["synced"],
    access: accessOf(input.access),
    maybeMachine: input.maybeMachine,
    maybeAffinityBranch: input.maybeAffinityBranch,
    maybeSyncs: Option.some(input.list),
    run: function* (task) {
      return withListed(yield* input.read(task))(outcome("synced"));
    },
  }),
  inputsChanged: (input) => ({
    ...defaultsOf("an inputs gate", input, OLD_NAMES.step),
    kind: "code",
    endStates: ["changed", "unchanged"],
    access: accessOf(input.access),
    maybeMachine: input.maybeMachine,
    maybeAffinityBranch: input.maybeAffinityBranch,
    maybeInputsSettledBy: Option.some([...input.settledBy]),
    run: function* (task) {
      const fingerprint = yield* input.read(task);
      const isUnchanged = Option.contains(task.lastFingerprint, fingerprint);
      return withFingerprint(fingerprint)(outcome(isUnchanged ? "unchanged" : "changed"));
    },
  }),
  code: (input) => ({
    ...defaultsOf("a code step", input, OLD_NAMES.codeStep),
    maybeActivity: input.maybeActivity,
    kind: "code",
    ...outcomesOf(input.endStates),
    access: accessOf(input.access),
    maybeMachine: input.maybeMachine,
    maybeAffinityBranch: input.maybeAffinityBranch,
    run: input.run,
    maybeRetries: input.maybeRetries,
    maybeRetention: input.maybeRetention,
  }),
  decision: (input) => ({
    ...defaultsOf("a decision step", input, OLD_NAMES.decisionStep),
    maybeModelGroup: Option.some(input.modelGroup),
    maybeActivity: Option.some({ ...input.activity, kind: "decision" }),
    kind: "code",
    ...outcomesOf(input.endStates),
    access: accessOf(input.access),
    maybeMachine: input.maybeMachine,
    maybeAffinityBranch: input.maybeAffinityBranch,
    run: input.run,
    maybeRetries: input.maybeRetries,
    maybeRetention: input.maybeRetention,
  }),
  agent: (input) => ({
    ...defaultsOf("an agent step", input, OLD_NAMES.step),
    maybeModelGroup: Option.some(input.modelGroup),
    maybeActivity: input.maybeActivity,
    kind: "agent",
    ...outcomesOf(input.endStates),
    access: accessOf(input.access),
    maybeMachine: input.maybeMachine,
    maybeAffinityBranch: input.maybeAffinityBranch,
    run: input.run,
    maybeRetries: input.maybeRetries,
    maybeRetention: input.maybeRetention,
  }),
  // A child that ends where one of its change events resumes it is parked, not done, so its parent's step waits on.
  workflow: (input) => {
    refuseOldNames("a sub-workflow step", input, OLD_NAMES.step);
    const parked = resumableEndsOf(input.workflow.graph);
    return {
      kind: "workflow",
      outcomeLabels: new Map(),
      maybeActivity: input.maybeActivity,
      endStates: input.workflow.endStates.filter((end) => !parked.has(end)),
      workflow: { name: input.workflow.name, ...(input.returns.length > 0 ? { returns: [...input.returns] } : {}) },
    };
  },
  each: (input) => {
    refuseOldNames("a step with a sub-workflow for each entry", input, OLD_NAMES.step);
    return {
      outcomeLabels: new Map(),
      maybeActivity: input.maybeActivity,
      kind: "workflow",
      endStates: [everySubWorkflowTaskEnded],
      workflow: { name: input.workflow.name, each: input.each, ...optionalField("collect", input.maybeCollect) },
    };
  },
});

/**
 * The step builder for tasks of `task`, outside a workflow: the same `code`, `inputsChanged`, `syncList`, `workflow` and
 * `each` a workflow's `steps` gets, so a package can build its steps as values of their own and export them, each step's
 * requirements inferred from its `access` as there. `Workflow.make`'s `steps` then returns them.
 */
export const stepsOf = <Fields extends FieldsSchema>(_task: TaskSchema<Fields>): StepBuilder<Fields["Type"]> => stepBuilder();

/** The same for a workflow with model groups, whose `agent` and `decision` steps name one of `modelGroups`. */
export const stepsWithModelsOf = <Fields extends FieldsSchema, const Groups extends ModelGroups>(
  _task: TaskSchema<Fields>,
  _modelGroups: Groups,
): StepBuilder<Fields["Type"], Groups> => stepBuilder();

/**
 * A timer's turn task: what the task schema decodes from the fields the timer names (`{}` when none), encoded as Convex
 * stores it, or why it cannot be made. A named field the schema doesn't have is refused, so a misspelt one never vanishes.
 */
const turnFieldsOf = (schema: FieldsSchema, named: Readonly<Record<string, unknown>>): { readonly fields: unknown } | { readonly fieldsProblem: string } => {
  const decoded = Schema.decodeUnknownExit(schema)(named, { onExcessProperty: "error" });
  if (Exit.isFailure(decoded)) {
    return {
      fieldsProblem: Record.isEmptyReadonlyRecord(named)
        ? `its task schema cannot make a task from {}, so some field has no default: ${Cause.pretty(decoded.cause)}`
        : `its task schema cannot make a task from the fields the timer names: ${Cause.pretty(decoded.cause)}`,
    };
  }
  const encoded = Schema.encodeUnknownExit(schema)(decoded.value);
  if (Exit.isFailure(encoded)) return { fieldsProblem: `the task its schema makes from {} cannot be encoded: ${Cause.pretty(encoded.cause)}` };
  return { fields: encoded.value };
};

const graphEvent = (id: string, event: EventDefinition<Readonly<Record<string, string>>, never>, schema: FieldsSchema): GraphEvent => {
  switch (event.kind) {
    case "timer":
      return { id, kind: "timer", everyMs: event.everyMs, ...turnFieldsOf(schema, event.turnFields.fields) };
    case "change":
      return { id, kind: "change", field: event.field, ...optionalField("resumes", event.maybeResumes) };
    case "list":
      return { id, kind: "list", key: event.key, leftAs: event.leftAs };
    case "task":
    case "request":
      return {
        id,
        kind: event.kind,
        ...optionalField(
          "source",
          Option.map(event.maybeSource, ({ resource, eventTypes }) => ({ resource, eventTypes: [...eventTypes] })),
        ),
      };
  }
};

/** An activity as the graph stores it: what is the default is left out, so a graph keeps the form, and the version, it had. */
const graphActivity = ({ title, description, effects, maybeQuestion, kind, classifiers }: StepActivity): NonNullable<GraphStep["activity"]> => ({
  title,
  description,
  ...(effects.length > 0 ? { effects: [...effects] } : {}),
  ...optionalField("question", maybeQuestion),
  ...(kind === "code" ? {} : { kind }),
  ...(classifiers.length > 0 ? { classifiers: classifiers.map(({ icon, name, kind }) => ({ icon, name, kind })) } : {}),
});

const graphMachine = (machine: MachineSpec): NonNullable<GraphStep["machine"]> => ({
  ...machine,
  command: [...machine.command],
  filesystems: machine.filesystems.map((mount) => ({ ...mount })),
  network:
    machine.network.kind === "addresses"
      ? {
          kind: "addresses",
          addresses: [...machine.network.addresses],
          ...optionalField(
            "ports",
            Option.map(Option.fromUndefinedOr(machine.network.ports), (ports) => [...ports]),
          ),
        }
      : { ...machine.network },
});

const graphAccess = ({ services, tasks, resources }: StepAccess): StepAccessGraph => ({
  services: services.map((service) => service.key),
  ...(tasks.read.length + tasks.write.length > 0 ? { tasks: { read: [...tasks.read], write: [...tasks.write] } } : {}),
  ...(resources.length > 0 ? { resources: [...resources] } : {}),
});

const graphStep = <Fields, Services>(id: string, step: RunnableStep<Fields, string, Services>): GraphStep => ({
  id,
  kind: step.kind,
  ...optionalField("modelGroup", step.maybeModelGroup),
  ...optionalField("activity", Option.map(step.maybeActivity, graphActivity)),
  ...optionalField("machine", Option.map(step.maybeMachine, graphMachine)),
  ...optionalField(
    "affinityBranch",
    Option.map(step.maybeAffinityBranch, ({ repo, branch }) => ({ repo, branch })),
  ),
  endStates: [...step.endStates],
  access: graphAccess(step.access),
  ...optionalField(
    "retries",
    Option.map(step.maybeRetries, (retries) => ({ ...retries })),
  ),
  ...optionalField(
    "inputsSettledBy",
    Option.map(step.maybeInputsSettledBy, (ends) => [...ends]),
  ),
  ...optionalField("syncs", step.maybeSyncs),
  ...optionalField(
    "retention",
    Option.map(step.maybeRetention, (retention) => ({ ...retention })),
  ),
});

/**
 * Declares a step's machine specification (`Option.some(spec)`) while preserving the literal `image` string type
 * without requiring `as const`, so `Workflow.make` and `bindWorkflowRunnerGroups` enforce exact image equality.
 */
export const machine = <const Image extends string>(spec: MachineSpec<Image>): Option.Option<MachineSpec<Image>> => Option.some(spec);

const hasStepImages = <StepImages>(value: Readonly<Record<string, ImageRequirement>>): value is StepImages & WorkflowStepImages => Predicate.isObject(value);

/** A step a worker runs. A workflow's services are those its steps' types name (`ServicesOfSteps`), so each of them requires no others. */
const findRunnable = <Fields, Services>(step: AnyStep<Fields>): Option.Option<RunnableStep<Fields, string, Services>> =>
  Option.liftPredicate(step, (one): one is RunnableStep<Fields, string, Services> => one.kind !== "workflow");

export const make = <
  Fields extends FieldsSchema,
  const EndState extends string,
  const Events extends Record<string, EventDefinition<Fields["Type"], Fields["Encoded"]>>,
  const Steps extends Record<string, AnyStep<Fields["Type"]> & Assignment<NoInfer<Groups>>>,
  const Resources extends DeclaredResources,
  const Groups extends ModelGroups<NoInfer<Resources>>,
>(input: {
  readonly name: string;
  readonly maybeTitle: Option.Option<string>;
  /**
   * The npm package it comes from. A workflow package's build writes it from the package's own `package.json` and
   * repository (`jive-abstract-agentic-workflow`); it is never written by hand.
   */
  readonly maybePackage: Option.Option<WorkflowPackage>;
  readonly task: TaskSchema<Fields>;
  readonly endStates: ReadonlyArray<EndState>;
  readonly budgets: Budgets;
  /** How long its records are kept, unless a step sets its own: 7 days and the newest 10,000 runs by default. */
  readonly maybeRetention: Option.Option<Retention>;
  /**
   * At most `limit` tasks in progress at once, or of each value of the field `maybePer`: a lock held from a task's first step
   * to its end, such as one on each function that every workflow touching it goes through as a sub-workflow step.
   */
  readonly maybeInProgress: Option.Option<{ readonly limit: number; readonly maybePer: Option.Option<keyof Fields["Type"] & string> }>;
  /**
   * How long the machines of its steps that declare one stay available for its tasks: `never` (the default) removes a
   * machine once nothing waits for it; `idle` keeps one waiting `seconds` after its last task; `always` keeps one machine
   * of each such step available, even with no task waiting. A warm machine has no fixed lifetime, and its step's
   * `timeoutSeconds` limits each task instead.
   */
  readonly keepWarm: KeepWarm;
  /** The resources it depends on, by the name its steps' `access.resources` uses; the organization binds each. */
  readonly resources: Resources;
  /** Steps choose a group by name. Each choice identifies one declared resource and one exact model. */
  readonly modelGroups: Groups;
  /** What the workflow does, in words, shown at the top of its page; a compiled diagram's process documentation. */
  readonly maybeDescription: Option.Option<string>;
  /** How an organization reviews its tasks: the step that waits for a person, and what each answer ends in. */
  readonly maybeReview: Option.Option<ReviewSettings>;
  readonly events: Events;
  readonly steps: (step: StepBuilder<Fields["Type"], NoInfer<Groups>>) => Steps;
  readonly lines: ReadonlyArray<LineDefinition<NoInfer<Steps>, NoInfer<Events>, NoInfer<EndState>>>;
}): WorkflowDefinition<Fields, EndState, ServicesOfSteps<Steps>, StepImagesOfSteps<Steps>> => {
  refuseOldNames(`workflow ${input.name}`, input, OLD_NAMES.workflow);
  for (const inProgress of Option.toArray(input.maybeInProgress)) refuseOldNames(`what ${input.name} has in progress`, inProgress, OLD_NAMES.inProgress);
  for (const [id, event] of Object.entries(input.events)) refuseOldNames(`event ${id} of ${input.name}`, event, OLD_NAMES.event);
  for (const line of input.lines) refuseOldNames(`line ${lineIdOf(line)} of ${input.name}`, line, OLD_NAMES.line);
  const steps = input.steps(stepBuilder<Fields["Type"], Groups>());
  const modelGroups = modelGroupsOf(input.modelGroups);
  const runnableSteps: Record<string, RunnableStep<Fields["Type"], string, ServicesOfSteps<Steps>>> = {};
  const stepImagesRecord: Record<string, ImageRequirement> = {};
  const eventMappers: Record<string, ResourceEventMapper> = {};
  for (const [id, event] of Object.entries(input.events)) {
    if (event.kind !== "task" && event.kind !== "request") continue;
    const maybeMapper = Option.flatten(Option.fromUndefinedOr(event.maybeMapEvent));
    if (Option.isSome(maybeMapper)) eventMappers[id] = maybeMapper.value;
  }
  const events = Object.entries(input.events).map(([id, event]) => graphEvent(id, event, input.task.fields));
  const graphSteps: Array<GraphStep> = Object.entries(steps).map(([id, step]): GraphStep => {
    if (!isOfThisVersion(step)) throw new TypeError(needsRebuild(`step ${id} of ${input.name}`, input.maybePackage));
    for (const activity of Option.toArray(step.maybeActivity)) refuseOldNames(`the activity of step ${id} of ${input.name}`, activity, OLD_NAMES.activity);
    if (step.kind === "workflow") {
      return {
        id,
        kind: "workflow",
        ...optionalField("activity", Option.map(step.maybeActivity, graphActivity)),
        endStates: [...step.endStates],
        workflow: step.workflow,
      };
    }
    // A step can use every model of its group, so its grant names their resources before its own.
    const declared = Option.getOrThrow(findRunnable<Fields["Type"], ServicesOfSteps<Steps>>(step));
    if (Option.isSome(declared.maybeMachine)) {
      stepImagesRecord[id] = { image: declared.maybeMachine.value.image };
    }
    const maybeGroup = Option.flatMap(declared.maybeModelGroup, (group) => Record.get(modelGroups, group));
    const resources = Option.match(maybeGroup, {
      onNone: () => declared.access.resources,
      onSome: (group) => Arr.dedupe([...group.choices.map((choice) => choice.resource), ...declared.access.resources]),
    });
    const runnable = { ...declared, access: { ...declared.access, resources } };
    runnableSteps[id] = runnable;
    return graphStep(id, runnable);
  });
  const guardOf = (from: LineDefinition<Steps, Events, EndState>["from"]) => {
    if ("step" in from) return Option.flatMap(Record.get(steps, from.step), (step) => Option.fromUndefinedOr(step.outcomeLabels.get(from.endState)));
    return "event" in from ? Option.flatMap(Record.get(input.events, from.event), (event) => event.maybeTitle) : Option.none();
  };
  const stepImages = Option.getOrThrow(Option.liftPredicate(stepImagesRecord, hasStepImages<StepImagesOfSteps<Steps>>));
  const definition: WorkflowDefinition<Fields, EndState, ServicesOfSteps<Steps>, StepImagesOfSteps<Steps>> = {
    name: input.name,
    maybeReview: input.maybeReview,
    package: input.maybePackage,
    task: input.task,
    endStates: input.endStates,
    runnableSteps,
    eventMappers,
    stepImages,
    graph: {
      name: input.name,
      ...optionalField("title", input.maybeTitle),
      endStates: [...input.endStates],
      events,
      steps: graphSteps,
      ...(Record.isEmptyRecord(modelGroups) ? {} : { modelGroups }),
      lines: input.lines.map(({ from, to, maybeLimit }) => ({
        id: lineIdOf({ from, to }),
        from,
        to,
        ...optionalField(
          "limit",
          Option.map(maybeLimit, (limit) => ({ ...limit })),
        ),
        ...optionalField("guard", guardOf(from)),
      })),
      budgets: input.budgets,
      ...optionalField(
        "retention",
        Option.map(input.maybeRetention, (retention) => ({ ...retention })),
      ),
      ...optionalField(
        "inProgress",
        Option.map(input.maybeInProgress, ({ limit, maybePer }) => ({ limit, ...optionalField("per", maybePer) })),
      ),
      // Left out for `never`, so a workflow that keeps no machine warm keeps the graph, and so the version, it had.
      ...(input.keepWarm.kind === "never" ? {} : { keepWarm: { ...input.keepWarm } }),
      // Left out when empty, so a workflow that depends on none keeps the graph, and so the version, it had.
      ...(Record.isEmptyReadonlyRecord(input.resources)
        ? {}
        : {
            resources: Record.map(input.resources, (declared) => ({
              provider: declared.provider,
              type: declared.type,
              ...optionalField(
                "permissions",
                Option.map(Option.fromUndefinedOr(declared.permissions), (words) => [...words]),
              ),
            })),
          }),
      // Left out when absent, so a workflow with none keeps the graph, and so the version, it had.
      ...optionalField("description", input.maybeDescription),
    },
  };
  const problems = [...modelGroupProblems(definition.graph, true), ...outcomeProblemsOf(definition.graph)];
  if (problems.length) throw new TypeError(problems.join("\n"));
  return definition;
};

/**
 * Attaches or replaces a pure resource-event mapper on a workflow's `task` or `request` start event without changing
 * its serialized `graph`. Useful for workflows compiled from BPMN diagrams.
 */
export const withEventMapper = <W extends Pick<WorkflowDefinition, "name" | "graph" | "eventMappers">>(
  workflow: W,
  eventId: string,
  mapper: ResourceEventMapper,
): W => {
  const maybeEvent = Arr.findFirst(workflow.graph.events, (candidate) => candidate.id === eventId);
  if (Option.isNone(maybeEvent)) {
    throw new TypeError(`Cannot attach event mapper to unknown event ${eventId} of workflow ${workflow.name}`);
  }
  if (maybeEvent.value.kind !== "task" && maybeEvent.value.kind !== "request") {
    throw new TypeError(
      `Cannot attach event mapper to ${maybeEvent.value.kind} event ${eventId} of workflow ${workflow.name}; only task and request events accept resource events`,
    );
  }
  return {
    ...workflow,
    eventMappers: {
      ...Option.getOrElse(Option.fromUndefinedOr(workflow.eventMappers), () => Record.empty<string, ResourceEventMapper>()),
      [eventId]: mapper,
    },
  };
};

/**
 * Replaces the fields of the turn task a workflow's timer starts, as stored (encoded), without changing anything else of
 * its graph: how an organization gives a workflow it installs its own values, such as the items an hourly turn checks.
 * The fields go through the check `Workflow.make` gives a timer's `turnFields`: the task schema must decode them, with no
 * field it doesn't have, and encode what it decoded. Where that fails, or `eventId` is no event or no timer of the
 * workflow, it throws, naming both, so a wrong value fails where the organization declares it.
 */
export const withTurnFields = <W extends Pick<WorkflowDefinition, "name" | "graph" | "task">>(
  workflow: W,
  eventId: string,
  fields: Readonly<Record<string, unknown>>,
): W => {
  const maybeEvent = Arr.findFirst(workflow.graph.events, (candidate) => candidate.id === eventId);
  if (Option.isNone(maybeEvent)) {
    throw new TypeError(`Cannot set the turn fields of unknown event ${eventId} of workflow ${workflow.name}`);
  }
  const event = maybeEvent.value;
  if (event.kind !== "timer") {
    throw new TypeError(`Cannot set the turn fields of ${event.kind} event ${eventId} of workflow ${workflow.name}; only a timer starts a turn task`);
  }
  const turn = turnFieldsOf(workflow.task.fields, fields);
  if ("fieldsProblem" in turn) {
    throw new TypeError(`Cannot set the turn fields of timer event ${eventId} of workflow ${workflow.name}: ${turn.fieldsProblem}`);
  }
  const timer: GraphEvent = { id: event.id, kind: "timer", everyMs: event.everyMs, fields: turn.fields };
  const events = workflow.graph.events.map((candidate) => (candidate.id === eventId ? timer : candidate));
  return { ...workflow, graph: { ...workflow.graph, events } };
};

/** The optional resource-event mapper attached to a workflow's start event, if any. */
export const eventMapperOf = (workflow: Pick<WorkflowDefinition, "eventMappers">, eventId: string): Option.Option<ResourceEventMapper> =>
  Option.flatMap(Option.fromUndefinedOr(workflow.eventMappers), (mappers) => Record.get(mappers, eventId));

/**
 * Extracts the pure `WorkflowStepImages` map from a `WorkflowDefinition` built with `Workflow.make`, preserving
 * each machine-declaring step's literal container image type so `bindWorkflowRunnerGroups` checks it at compile time
 * and runtime. Falls back cleanly to inspecting `workflow.graph.steps` for definitions without `stepImages`.
 */
export const stepImagesOf = <W extends Pick<WorkflowDefinition, "graph" | "stepImages">>(workflow: W): WorkflowStepImagesOf<W> => {
  const maybeFromDefinition = Option.fromUndefinedOr(workflow.stepImages);
  const derived: Record<string, ImageRequirement> = {};
  for (const step of workflow.graph.steps) {
    if (step.kind === "workflow") continue;
    const maybeMachine = Option.fromUndefinedOr(step.machine);
    if (Option.isSome(maybeMachine)) derived[step.id] = { image: maybeMachine.value.image };
  }
  const raw = Option.getOrElse(maybeFromDefinition, () => derived);
  return Option.getOrThrow(Option.liftPredicate(raw, hasStepImages<WorkflowStepImagesOf<W>>));
};
