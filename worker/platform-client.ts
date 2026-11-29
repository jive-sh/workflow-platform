import type { ConvexHttpClient } from "convex/browser"
import type { FunctionReference } from "convex/server"
import { Context, Data, Effect, Schema } from "effect"
import type { FoundTask, TasksAt } from "../src/definition/tasks"
import type { StepMeasurements, TaskFile } from "../src/graph"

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

/** What a worker asks of the workflow platform in Convex: take a task, report on it, and read other tasks for its run. */
export interface IWorkflowPlatformClient {
  take(input: { readonly worker: string; readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>; readonly leaseMs: number }): Effect.fn.Return<TakenStep | null, PlatformCallFailed>
  complete(input: CompleteInput): Effect.fn.Return<void, PlatformCallFailed>
  fail(input: { readonly workflow: string; readonly run: string; readonly error: string; readonly measurements: StepMeasurements }): Effect.fn.Return<void, PlatformCallFailed>
  heartbeat(input: { readonly workflow: string; readonly run: string; readonly leaseMs: number }): Effect.fn.Return<void, PlatformCallFailed>
  /** Tasks of `in` that the run `run` of `workflow` asks for; Convex refuses a workflow its step may not read. */
  findTasks(input: {
    readonly workflow: string
    readonly run: string
    readonly in: string
    readonly where?: Readonly<Record<string, unknown>>
    readonly at?: TasksAt
    readonly limit: number
  }): Effect.fn.Return<ReadonlyArray<FoundTask>, PlatformCallFailed>
}

export class WorkflowPlatformClient extends Context.Service<WorkflowPlatformClient, IWorkflowPlatformClient>()("WorkflowPlatformClient") {}

/** The workforce functions `workforceFunctions` defines, as the workforce app's generated `api` names them. */
export interface WorkerFunctions {
  readonly take: FunctionReference<"mutation">
  readonly complete: FunctionReference<"mutation">
  readonly fail: FunctionReference<"mutation">
  readonly heartbeat: FunctionReference<"mutation">
  readonly findTasks: FunctionReference<"query">
}

export class ConvexWorkflowPlatformClient implements IWorkflowPlatformClient {
  constructor(
    private readonly client: ConvexHttpClient,
    private readonly functions: WorkerFunctions,
  ) {}

  private call(name: Exclude<keyof WorkerFunctions, "findTasks">, args: Record<string, unknown>) {
    return Effect.tryPromise({
      try: (): Promise<unknown> => this.client.mutation(this.functions[name], args),
      catch: (cause) => new PlatformCallFailed({ call: name, cause }),
    })
  }

  *take(input: { readonly worker: string; readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>; readonly leaseMs: number }) {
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

  *fail(input: { readonly workflow: string; readonly run: string; readonly error: string; readonly measurements: StepMeasurements }) {
    yield* this.call("fail", input)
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
}
