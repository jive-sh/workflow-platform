import type { AffinityBranch } from "../affinity-branch";
import type { MachineSpec } from "../compute/machine";
import type { ActivityClassifier, ActivityEffect } from "../activity";
import type { Context, Effect, Option } from "effect";
import type { BoundResource, Retention, Retries, SubWorkflow, TaskFile, TaskNote } from "../graph";
import type { StepOutcome, StepReport } from "./outcome";
import type { Tasks } from "./tasks";
import type { SelectedModel } from "../model-selection";

/** A task's own clean checkout of a commit, made on the machine's own disk from a shared bare mirror on a volume. */
export interface GitWorkspaceCheckout {
  readonly repo: string;
  readonly branch: string;
  /** Formatted workpool soft affinity key (`<repo>#<branch>`). */
  readonly affinityKey: string;
  /** Exact fetched commit SHA checked out in detached HEAD mode. */
  readonly commit: string;
  /** Absolute path to the task's own working tree (named for 5.7.0's worktrees), deleted when its run ends. */
  readonly worktreePath: string;
  /** Absolute path to the backing shared bare git mirror on the persistent volume. */
  readonly mirrorPath: string;
}

export interface StepInput<Fields> {
  readonly taskId: string;
  /** The routing decision for this claim, for a step with a model group. Credential material stays in the connector. */
  readonly maybeModelChoice: Option.Option<Readonly<SelectedModel>>;
  readonly fields: Fields;
  readonly files: ReadonlyArray<TaskFile>;
  /**
   * Everything said about the task so far, oldest first: its own step runs' notes, the reasons calls sent it back, and
   * the notes on the tasks above it whose sub-workflow steps made it. Past 1,024, the newest 1,024, after one note no step
   * wrote saying that older ones are left out. An agent step puts what it needs of them in its prompt.
   */
  readonly notes: ReadonlyArray<TaskNote>;
  /** For an inputs gate (`inputsChanged`): the fingerprint its last settled turn recorded. */
  readonly lastFingerprint: Option.Option<string>;
  /** What the organization bound the resources in the step's `access.resources` to, by name. */
  readonly resources: Readonly<Record<string, BoundResource>>;
  /** Effective git repository and branch affinity for this step run, if declared on the task or step. */
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  /** The run's own checkout of `maybeAffinityBranch`, when the worker keeps git mirrors (`maybeGitWorkspace`). */
  readonly maybeGitCheckout: Option.Option<GitWorkspaceCheckout>;
}

/** A service a step can be given: the platform's (`AgentRunner`, `FileStore`, `ProgramBuild`) or one of the organization's. */
export type ServiceKey = Context.Service.Any;

/** The workflows whose tasks a step may read through `Tasks` and write through `others`, its own included only if listed. */
export interface TasksGrant {
  readonly read: ReadonlyArray<string>;
  readonly write: ReadonlyArray<string>;
}

/** The grant of a step that names no workflow: it sees no task but its own. */
export interface NoTasksGrant {
  readonly read: readonly [];
  readonly write: readonly [];
}

/**
 * What a step's code may use. Nothing listed grants nothing: the step sees only its own task. The worker gives a run
 * only these services, and Convex refuses a read or write of tasks outside `tasks`.
 */
export interface StepAccess<Services extends ReadonlyArray<ServiceKey> = ReadonlyArray<ServiceKey>, Grant extends TasksGrant = TasksGrant> {
  readonly services: Services;
  readonly tasks: Grant;
  /** The workflow's declared resources the step uses, by name; its run is given these and no others. */
  readonly resources: ReadonlyArray<string>;
}

/** The requirements a step with this access may have: its listed services, and `Tasks` when it lists any tasks. */
export type Granted<Services extends ReadonlyArray<ServiceKey>, Grant extends TasksGrant> =
  Context.Service.Identifier<Services[number]> | (Grant extends NoTasksGrant ? never : Tasks);

/** A step as its workflow's diagram shows it. */
export interface StepActivity {
  readonly title: string;
  readonly description: string;
  readonly maybeQuestion: Option.Option<string>;
  readonly effects: ReadonlyArray<ActivityEffect>;
  /** Who does the work: the step's code, a person it waits for, or a classifier. */
  readonly kind: "code" | "human" | "decision";
  readonly classifiers: ReadonlyArray<ActivityClassifier>;
}

/**
 * A step a worker runs: code, or an agent. An agent step takes one unit of its workflow's agent budget, a code step one
 * of its CPU budget. `Services` are what its `run` requires, which its `access` declares, and `Group` the model group it
 * names, or `never` for a step without one.
 */
export interface RunnableStep<
  Fields,
  EndState extends string,
  Services = never,
  Group extends string = string,
  MaybeMachine extends Option.Option<MachineSpec> = Option.Option<MachineSpec>,
> {
  /** Display names for the step's outcomes, projected onto their queues when building the graph. */
  readonly outcomeLabels: ReadonlyMap<string, string>;
  readonly maybeActivity: Option.Option<StepActivity>;
  /** The name of this step's ordered connector and model preferences in the workflow. */
  readonly maybeModelGroup: Option.Option<Group>;
  readonly kind: "code" | "agent";
  readonly maybeMachine: MaybeMachine;
  /** Optional static git repository and branch affinity for this step, mapped to `<repo>#<branch>` on workpool dispatch. */
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  readonly endStates: ReadonlyArray<EndState>;
  readonly run: (input: StepInput<Fields>) => Effect.fn.Return<StepOutcome<EndState, Fields>, unknown, Services>;
  /** What the step declared it uses; the worker provides exactly these services. */
  readonly access: StepAccess;
  /** How a failed run is tried again; none tries it again at once, however often it fails. */
  readonly maybeRetries: Option.Option<Retries & { readonly giveUp: EndState }>;
  /** Of an inputs gate: the workflow end states whose turns settle a fingerprint (`inputsChanged`). */
  readonly maybeInputsSettledBy: Option.Option<ReadonlyArray<string>>;
  /** Of a list sync (`syncList`): the id of the `list` event whose tasks it keeps in step with the list. */
  readonly maybeSyncs: Option.Option<string>;
  /** What its records keep, over its workflow's (`retentionOf`). */
  readonly maybeRetention: Option.Option<Retention>;
}

/** A step that is another workflow; it runs inside Convex and takes none of its own workflow's budget. */
export interface SubWorkflowStep<EndState extends string> {
  readonly outcomeLabels: ReadonlyMap<string, string>;
  readonly maybeActivity: Option.Option<StepActivity>;
  readonly kind: "workflow";
  readonly endStates: ReadonlyArray<EndState>;
  readonly workflow: SubWorkflow;
}

export type AnyStep<Fields> = RunnableStep<Fields, string, unknown> | SubWorkflowStep<string>;

/** A step a worker runs, whatever its fields are: only the workflow's own schema makes the fields its `run` takes. */
export interface AnyRunnableStep<out Services = unknown> extends Omit<RunnableStep<unknown, string>, "run"> {
  readonly run: (input: StepInput<never>) => Effect.fn.Return<StepReport<string, never, unknown>, unknown, Services>;
}

/** The services the code and agent steps of `Steps` require, together. */
export type ServicesOfSteps<Steps> = {
  [K in keyof Steps]: Steps[K] extends AnyRunnableStep<infer Services> ? Services : never;
}[keyof Steps];

/** Extracts the required container image of a single step, or `never` when the step declares no machine (`Option.none()`). */
export type StepMachineImage<Step> = Step extends { readonly maybeMachine: Option.Option<infer Spec> }
  ? [Spec] extends [never]
    ? never
    : Spec extends { readonly image: infer Image extends string }
      ? Image
      : never
  : never;

/**
 * Pure map of each machine-declaring step ID in `Steps` to `{ readonly image: Image }`, preserving literal image
 * types while excluding steps without a machine (`maybeMachine: Option.none()`).
 */
export type StepImagesOfSteps<Steps> = {
  readonly [K in keyof Steps & string as [StepMachineImage<Steps[K]>] extends [never] ? never : K]: {
    readonly image: StepMachineImage<Steps[K]>;
  };
};
