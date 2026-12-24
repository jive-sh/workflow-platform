import type { MachineSpec } from "../compute/machine"
import type { ActivityDescription, ActivityUsage, RunnableActivity } from "../activity"
import type { Context, Effect, Option } from "effect"
import type { BoundResource, Retention, Retries, SubWorkflow, TaskFile, TaskNote } from "../graph"
import type { Tasks } from "./tasks"
import type { SelectedModel } from "../model-selection"

export interface StepInput<Fields> {
  readonly taskId: string
  /** The routing decision for this claim. Credential material stays in the connector. */
  readonly modelChoice?: Readonly<SelectedModel>
  readonly fields: Fields
  readonly files: ReadonlyArray<TaskFile>
  /**
   * Everything said about the task so far, oldest first: its own step runs' notes, the reasons calls sent it back, and
   * the notes on the tasks above it whose sub-workflow steps made it. An agent step puts what it needs of them in its
   * prompt.
   */
  readonly notes: ReadonlyArray<TaskNote>
  /** For an inputs gate (`inputsChanged`): the fingerprint its last settled turn recorded. */
  readonly lastFingerprint: Option.Option<string>
  /** What the organization bound the resources in the step's `access.resources` to, by name; absent for a step that names none. */
  readonly resources?: Readonly<Record<string, BoundResource>>
}

/**
 * A write a step's run makes to another task: fields (as stored, encoded by that task's workflow's schema) laid over its
 * own, files added to its own, and a note saying what was done. `workflow` is the step's own when absent.
 */
export interface OtherTaskWrite {
  readonly workflow?: string
  readonly taskId: string
  readonly fields?: Readonly<Record<string, unknown>>
  readonly files?: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>
  readonly note: string
  /** Sends the task back through this task or request event of its workflow once written, as a requeue does. */
  readonly requeue?: { readonly event: string }
}

/** What a step reports: one of its end states, and the fields and files it changed (omitted ones stay as they were). */
export interface StepOutcome<EndState extends string, Fields> {
  readonly endState: EndState
  readonly fields?: Partial<Fields>
  readonly files?: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>
  /** What the step measured of processes it started, which the worker cannot see. */
  readonly used?: { readonly childCpuSeconds?: number; readonly compiles?: number; readonly usage?: readonly ActivityUsage[] }
  /** What the step has to say about the task, such as why it matched or what blocked it; kept on the step's run. */
  readonly note?: string
  /** What the step read of its inputs, as one fingerprint; the step's next run is given it as `lastFingerprint`. */
  readonly fingerprint?: string
  /** From a step that syncs a declared item list (`syncList`): every item on it now, each as its task's fields. */
  readonly listed?: ReadonlyArray<Fields>
  /**
   * Writes to other tasks, of workflows the step's `access.tasks.write` lists, applied with this outcome in one
   * transaction. A task in a step at that moment is skipped, and the run records it with why. A run that fails writes none.
   */
  readonly others?: ReadonlyArray<OtherTaskWrite>
}

/** A service a step can be given: the platform's (`AgentRunner`, `FileStore`, `ProgramBuild`) or one of the organization's. */
export type ServiceKey = Context.Key<any, any>

/** The workflows whose tasks a step may read through `Tasks` and write through `others`, its own included only if listed. */
export interface TasksGrant {
  readonly read: ReadonlyArray<string>
  readonly write: ReadonlyArray<string>
}

/**
 * What a step's code may use. Nothing listed grants nothing: the step sees only its own task. The worker gives a run
 * only these services, and Convex refuses a read or write of tasks outside `tasks`.
 */
export interface StepAccess<Services extends ReadonlyArray<ServiceKey>, Grant extends TasksGrant | undefined> {
  readonly services?: Services
  readonly tasks?: Grant
  /** The workflow's declared resources the step uses, by name; its run is given these and no others. */
  readonly resources?: ReadonlyArray<string>
}

/** The requirements a step with this access may have: its listed services, and `Tasks` when it lists any tasks. */
export type Granted<Services extends ReadonlyArray<ServiceKey>, Grant extends TasksGrant | undefined> =
  | Context.Service.Identifier<Services[number]>
  | (Grant extends TasksGrant ? Tasks : never)

/**
 * A step a worker runs: code, or an agent. An agent step takes one unit of its workflow's agent budget, a code step one
 * of its CPU budget. `Services` are what its `run` requires, which its `access` declares.
 */
export interface RunnableStep<Fields, EndState extends string, Services = never> {
  /** Display names for the step's outcomes, projected onto their queues when building the graph. */
  readonly outcomeLabels?: ReadonlyMap<string, string>
  readonly activity?: RunnableActivity
  /** The name of this step's ordered connector and model preferences in the workflow. */
  readonly modelGroup?: string
  readonly kind: "code" | "agent"
  readonly machine?: MachineSpec
  readonly endStates: ReadonlyArray<EndState>
  readonly run: (input: StepInput<Fields>) => Effect.fn.Return<StepOutcome<EndState, Fields>, unknown, Services>
  /** What the step declared it uses; the worker provides exactly these services. */
  readonly access: { readonly services: ReadonlyArray<ServiceKey>; readonly tasks?: TasksGrant; readonly resources?: ReadonlyArray<string> }
  /** How a failed run is tried again; absent tries it again at once, however often it fails. */
  readonly retries?: Retries & { readonly giveUp: EndState }
  /** Set on an inputs gate: the workflow end states whose turns settle a fingerprint (`inputsChanged`). */
  readonly inputsSettledBy?: ReadonlyArray<string>
  /** Set on a list sync (`syncList`): the id of the `list` event whose tasks it keeps in step with the list. */
  readonly syncs?: string
  /** What its records keep, over its workflow's (`retentionOf`). */
  readonly retention?: Retention
}

/** A step that is another workflow; it runs inside Convex and takes none of its own workflow's budget. */
export interface SubWorkflowStep<EndState extends string> {
  readonly outcomeLabels?: ReadonlyMap<string, string>
  readonly activity?: ActivityDescription
  readonly kind: "workflow"
  readonly endStates: ReadonlyArray<EndState>
  readonly workflow: SubWorkflow
}

export type AnyStep<Fields> = RunnableStep<Fields, string, any> | SubWorkflowStep<string>

/** The services the code and agent steps of `Steps` require, together. */
export type ServicesOfSteps<Steps> = {
  [K in keyof Steps]: Steps[K] extends RunnableStep<any, any, infer Services> ? Services : never
}[keyof Steps]
