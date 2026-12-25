import type { ConvexHttpClient } from "convex/browser"
import { type FunctionReference, getFunctionName } from "convex/server"
import { Context, Data, Effect, Option, Schema } from "effect"
import type { FoundTask, TasksAt } from "../src/definition/tasks"
import type { ActivityModelWindow } from "../src/activity"
import type { SelectedModel } from "../src/model-selection"
import type { OutsideFailure, StepMeasurements, TaskFile } from "../src/graph"

export class PlatformCallFailed extends Data.TaggedError("PlatformCallFailed")<{ readonly call: string; readonly cause: unknown }> {
  override get message() {
    return `${this.call} failed: ${String(this.cause)}`
  }
}

const TaskNote = Schema.Struct({
  workflow: Schema.String,
  step: Schema.optionalKey(Schema.String),
  note: Schema.String,
  at: Schema.Number,
  by: Schema.optionalKey(Schema.Struct({ workflow: Schema.String, step: Schema.String, task: Schema.String })),
})
const File = Schema.Struct({ name: Schema.String, ref: Schema.String })

const TakenStep = Schema.Struct({
  run: Schema.String,
  workflow: Schema.String,
  step: Schema.String,
  task: Schema.Struct({ id: Schema.String, fields: Schema.Unknown, files: Schema.Array(File), notes: Schema.Array(TaskNote) }),
  lastFingerprint: Schema.optionalKey(Schema.String),
  modelResource: Schema.optionalKey(Schema.String),
  modelChoice: Schema.optionalKey(Schema.Struct({ resource: Schema.String, model: Schema.String, connector: Schema.String })),
  resources: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ connection: Schema.String, provider: Schema.String, type: Schema.String, instance: Schema.String })),
  ),
})
export type TakenStep = typeof TakenStep.Type
const decodeTaken = Schema.decodeUnknownEffect(Schema.NullOr(TakenStep))

const Found = Schema.Array(
  Schema.Struct({
    taskId: Schema.String,
    workflow: Schema.String,
    fields: Schema.Unknown,
    files: Schema.Array(File),
    notes: Schema.Array(TaskNote),
    at: Schema.Union([Schema.Struct({ line: Schema.String }), Schema.Struct({ step: Schema.String }), Schema.Struct({ end: Schema.String })]),
  }),
)
const decodeFound = Schema.decodeUnknownEffect(Found)

/** A write to another task as a worker reports it: its files already kept in the organization's file store. */
export interface ReportedOtherWrite {
  readonly workflow: string
  readonly task: string
  readonly fields?: Readonly<Record<string, unknown>>
  readonly files?: ReadonlyArray<TaskFile>
  readonly note: string
  readonly requeue?: { readonly event: string }
}

export interface CompleteInput {
  readonly run: string
  readonly workflow: string
  readonly endState: string
  readonly fields?: Record<string, unknown>
  readonly files?: ReadonlyArray<TaskFile>
  readonly measurements: StepMeasurements
  readonly note?: string
  /** From a step that syncs a declared item list: every item on it, as encoded task fields. */
  readonly listed?: ReadonlyArray<unknown>
  /** Writes to other tasks, applied with the run's own result. */
  readonly others?: ReadonlyArray<ReportedOtherWrite>
}

export interface FailInput {
  readonly workflow: string
  readonly run: string
  readonly error: string
  readonly measurements: StepMeasurements
  readonly outside?: OutsideFailure
}

const WorkflowBudgets = Schema.Array(
  Schema.Struct({ workflow: Schema.String, budgets: Schema.NullOr(Schema.Struct({ agents: Schema.Number, cpu: Schema.Number })) }),
)
/** Each workflow's budget limits as registered, or null for one not registered. */
export type WorkflowBudgets = typeof WorkflowBudgets.Type
const decodeBudgets = Schema.decodeUnknownEffect(WorkflowBudgets)

export interface WorkerModelOffer extends SelectedModel {
  readonly available: boolean
  readonly windows?: readonly ActivityModelWindow[] | null
  /** The public plan name, when the provider gives one. */
  readonly plan?: string
}

export interface TakeInput {
  readonly worker: string
  readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>
  readonly leaseMs: number
  readonly modelPriority?: true
  readonly modelGroups?: true
  readonly modelOffers?: ReadonlyArray<WorkerModelOffer & { readonly workflow: string }>
}

/** What a worker asks of the workflow platform in Convex: take a task, report on it, and read other tasks for its run. */
export interface IWorkflowPlatformClient {
  /**
   * Each workflow's budget limits, so a worker asks `take` only for steps a budget can admit. Every component call in
   * `take` costs tens of milliseconds, and `take` makes one per workflow it is given, so asking for all 30 of a
   * workforce's workflows held each take near a second while nothing could run (2026-11-29). The workforce's `budgets`
   * query reads only the workflow rows, which change only when a workflow registers or its budgets are set, so Convex
   * answers it from its cache. None when the workforce has no `budgets` function: the worker then asks for every step.
   */
  budgets(): Effect.fn.Return<Option.Option<WorkflowBudgets>, PlatformCallFailed>
  take(input: TakeInput): Effect.fn.Return<TakenStep | null, PlatformCallFailed>
  complete(input: CompleteInput): Effect.fn.Return<void, PlatformCallFailed>
  /** Reports a failed run; `outside`, sent only when an outside service failed it, makes it no try. */
  fail(input: FailInput): Effect.fn.Return<void, PlatformCallFailed>
  heartbeat(input: { readonly workflow: string; readonly run: string; readonly leaseMs: number }): Effect.fn.Return<void, PlatformCallFailed>
  /**
   * Where a thread of its own can send this client's heartbeats (`heartbeat-thread.ts`): the deployment's URL and the
   * heartbeat function's name. A step can hold the worker's thread for minutes, and a heartbeat behind it lost a working
   * run's lease (2026-11-29). None for a client with no deployment behind it (a test's fake): its heartbeats run inline.
   */
  heartbeatTarget?(): Option.Option<HeartbeatTarget>
  /** Tasks of `in` that the run `run` of `workflow` asks for; Convex refuses a workflow its step may not read. */
  findTasks(input: {
    readonly workflow: string
    readonly run: string
    readonly in: string
    readonly where?: Readonly<Record<string, unknown>>
    readonly at?: TasksAt
    readonly limit: number
  }): Effect.fn.Return<ReadonlyArray<FoundTask>, PlatformCallFailed>
  /**
   * The organization's comment functions, called as a run (`WorkflowComments`); none when its server has none, and a
   * worker then refuses to start for a step that uses them.
   */
  commentCalls?(): Option.Option<ICommentCalls>
  /**
   * The organization's resource call, made as a run (`Resources`); none when its server has none, and a worker then
   * refuses to start for a step that uses it.
   */
  resourceCalls?(): Option.Option<IResourceCalls>
}

/** The organization's resource call, as a run makes it: one resource function of the connector its resource is bound to. */
export interface IResourceCalls {
  call(input: {
    readonly run: string
    readonly resource: string
    readonly module: string
    readonly function: string
    readonly args: Readonly<Record<string, unknown>>
  }): Effect.fn.Return<unknown, PlatformCallFailed>
}

/** The organization's comment functions, as a run calls them; answers are decoded by the run's `WorkflowComments`. */
export interface ICommentCalls {
  get(input: { readonly run: string; readonly comment: string }): Effect.fn.Return<unknown, PlatformCallFailed>
  react(input: { readonly run: string; readonly comment: string; readonly agent: string; readonly emoji: string; readonly on: boolean }): Effect.fn.Return<void, PlatformCallFailed>
  reply(input: { readonly run: string; readonly conversation: string; readonly agent: string; readonly text: string; readonly key: string }): Effect.fn.Return<unknown, PlatformCallFailed>
  edit(input: { readonly run: string; readonly comment: string; readonly text: string }): Effect.fn.Return<void, PlatformCallFailed>
}

/**
 * Where a heartbeat thread sends a run's heartbeats; `adminKey` where the workforce's functions are internal, `authToken`
 * where a worker calls the organization's worker functions with its own token.
 */
export interface HeartbeatTarget {
  readonly url: string
  readonly heartbeat: string
  readonly adminKey?: string
  readonly authToken?: string
}

export class WorkflowPlatformClient extends Context.Service<WorkflowPlatformClient, IWorkflowPlatformClient>()("WorkflowPlatformClient") {}

/** The workforce functions `workforceFunctions` defines, as the workforce app's generated `api` names them. */
export interface WorkerFunctions {
  readonly take: FunctionReference<"mutation">
  readonly complete: FunctionReference<"mutation">
  readonly fail: FunctionReference<"mutation">
  readonly heartbeat: FunctionReference<"mutation">
  readonly findTasks: FunctionReference<"query">
  /** Each workflow's budget limits (`IWorkflowPlatformClient.budgets`); a workforce without it is asked for every step. */
  readonly budgets?: FunctionReference<"query">
  /** The organization's comment functions (`IWorkflowPlatformClient.commentCalls`); absent, no step may use `WorkflowComments`. */
  readonly comments?: {
    readonly get: FunctionReference<"query">
    readonly react: FunctionReference<"mutation">
    readonly reply: FunctionReference<"mutation">
    readonly edit: FunctionReference<"mutation">
  }
  /** The organization's resource call (`IWorkflowPlatformClient.resourceCalls`); absent, no step may use `Resources`. */
  readonly resourceCall?: FunctionReference<"action">
}

export class ConvexWorkflowPlatformClient implements IWorkflowPlatformClient {
  constructor(
    private readonly client: ConvexHttpClient,
    private readonly functions: WorkerFunctions,
    /**
     * The deployment's admin key, when `client` is an `adminClient`, or the worker's token, when `client` carries one
     * (`setAuth`): the heartbeat thread's own client needs it too.
     */
    private readonly options: { readonly adminKey?: string; readonly authToken?: string } = {},
  ) {}

  private call(name: Exclude<keyof WorkerFunctions, "findTasks" | "budgets" | "comments" | "resourceCall">, args: Record<string, unknown>) {
    return Effect.tryPromise({
      try: (): Promise<unknown> => this.client.mutation(this.functions[name], args),
      catch: (cause) => new PlatformCallFailed({ call: name, cause }),
    })
  }

  *budgets() {
    const maybeBudgets = Option.fromUndefinedOr(this.functions.budgets)
    if (Option.isNone(maybeBudgets)) return Option.none<WorkflowBudgets>()
    const read = yield* Effect.tryPromise({
      try: (): Promise<unknown> => this.client.query(maybeBudgets.value, {}),
      catch: (cause) => new PlatformCallFailed({ call: "budgets", cause }),
    })
    return Option.some(yield* Effect.mapError(decodeBudgets(read), (cause) => new PlatformCallFailed({ call: "budgets", cause })))
  }

  *take(input: TakeInput) {
    const taken = yield* this.call("take", { ...input, steps: [...input.steps] })
    return yield* Effect.mapError(decodeTaken(taken), (cause) => new PlatformCallFailed({ call: "take", cause }))
  }

  *complete(input: CompleteInput) {
    yield* this.call("complete", {
      ...input,
      ...(input.files !== undefined ? { files: [...input.files] } : {}),
      ...(input.listed !== undefined ? { listed: [...input.listed] } : {}),
      ...(input.others !== undefined ? { others: input.others.map((other) => ({ ...other, ...(other.files !== undefined ? { files: [...other.files] } : {}) })) } : {}),
    })
  }

  *fail(input: FailInput) {
    yield* this.call("fail", { ...input })
  }

  heartbeatTarget() {
    const target: HeartbeatTarget = {
      url: this.client.url,
      heartbeat: getFunctionName(this.functions.heartbeat),
      ...(this.options.adminKey !== undefined ? { adminKey: this.options.adminKey } : {}),
      ...(this.options.authToken !== undefined ? { authToken: this.options.authToken } : {}),
    }
    return Option.some(target)
  }

  *heartbeat(input: { readonly workflow: string; readonly run: string; readonly leaseMs: number }) {
    yield* this.call("heartbeat", input)
  }

  *findTasks(input: {
    readonly workflow: string
    readonly run: string
    readonly in: string
    readonly where?: Readonly<Record<string, unknown>>
    readonly at?: TasksAt
    readonly limit: number
  }) {
    const found = yield* Effect.tryPromise({
      try: (): Promise<unknown> => this.client.query(this.functions.findTasks, { ...input }),
      catch: (cause) => new PlatformCallFailed({ call: "findTasks", cause }),
    })
    return yield* Effect.mapError(decodeFound(found), (cause) => new PlatformCallFailed({ call: "findTasks", cause }))
  }

  commentCalls(): Option.Option<ICommentCalls> {
    const client = this.client
    return Option.map(Option.fromUndefinedOr(this.functions.comments), (functions): ICommentCalls => {
      const query = (call: string, args: Record<string, unknown>) =>
        Effect.tryPromise({ try: (): Promise<unknown> => client.query(functions.get, args), catch: (cause) => new PlatformCallFailed({ call, cause }) })
      const mutation = (call: "react" | "reply" | "edit", args: Record<string, unknown>) =>
        Effect.tryPromise({ try: (): Promise<unknown> => client.mutation(functions[call], args), catch: (cause) => new PlatformCallFailed({ call: `comment ${call}`, cause }) })
      return {
        *get(input) {
          return yield* query("comment get", { ...input })
        },
        *react(input) {
          yield* mutation("react", { ...input })
        },
        *reply(input) {
          return yield* mutation("reply", { ...input })
        },
        *edit(input) {
          yield* mutation("edit", { ...input })
        },
      }
    })
  }

  resourceCalls(): Option.Option<IResourceCalls> {
    const client = this.client
    return Option.map(Option.fromUndefinedOr(this.functions.resourceCall), (resourceCall): IResourceCalls => ({
      *call(input) {
        return yield* Effect.tryPromise({
          try: (): Promise<unknown> => client.action(resourceCall, { ...input, args: { ...input.args } }),
          catch: (cause) => new PlatformCallFailed({ call: `resource call ${input.module}.${input.function}`, cause }),
        })
      },
    }))
  }
}
