/**
 * First-party worker pool Convex client (`workerPoolFunctions` endpoints).
 *
 * Authenticates directly with the worker's existing organization session token (`jive_org_...`) — either a synced
 * personal device session or a launch-bound compute machine session — with zero `POST /worker/token` exchange and
 * never sending client-supplied `owner` or `deviceId`. Mutations run over `ConvexHttpClient` and per-device
 * `assignedTasks` arrives reactively over `ConvexClient.onUpdate` with zero HTTP polling.
 */
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { type FunctionReference, makeFunctionReference } from "convex/server";
import { Cause, Context, Effect, Exit, Option, pipe, Schema } from "effect";
import { optionalField } from "../src/optional-field";
import type { WorkerPoolStep } from "../src/worker-pool/validators";
import { PlatformCallFailed } from "./platform-client";

const WorkerPoolStateSchema = Schema.Union([Schema.Literal("online"), Schema.Literal("draining"), Schema.Literal("offline")]);

export const PoolRegisterResult = Schema.Struct({
  owner: Schema.String,
  deviceId: Schema.String,
  runnerGroup: Schema.String,
  state: WorkerPoolStateSchema,
  maxConcurrency: Schema.Number,
  activeCount: Schema.Number,
  heartbeatAt: Schema.Number,
  expiresAt: Schema.Number,
  assignedTaskIds: Schema.Array(Schema.String),
});
export type PoolRegisterResult = typeof PoolRegisterResult.Type;

export const PoolHeartbeatResult = Schema.Union([
  Schema.Struct({
    status: Schema.Union([Schema.Literal("online"), Schema.Literal("draining")]),
    heartbeatAt: Schema.Number,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    status: Schema.Union([Schema.Literal("offline"), Schema.Literal("notRegistered")]),
  }),
]);
export type PoolHeartbeatResult = typeof PoolHeartbeatResult.Type;

export const PoolDrainResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("draining"), activeCount: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("notFound") }),
]);
export type PoolDrainResult = typeof PoolDrainResult.Type;

export const PoolUnregisterResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unregistered"), releasedTasks: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("notFound"), releasedTasks: Schema.Number }),
]);
export type PoolUnregisterResult = typeof PoolUnregisterResult.Type;

/** One task currently assigned to this worker device, pushed reactively by `workerPool:assignedTasks`. */
export const PoolAssignedTask = pipe(
  Schema.Struct({
    poolTaskId: Schema.String,
    taskId: Schema.String,
    runnerGroup: Schema.String,
    workflow: Schema.String,
    step: Schema.String,
    status: Schema.Literal("assigned"),
    maybeAffinityKey: Schema.OptionFromOptionalKey(Schema.String),
    maybePayload: Schema.OptionFromOptionalKey(Schema.Unknown),
    enqueuedAt: Schema.Number,
    assignedAt: Schema.Number,
    claimDeadlineAt: Schema.Number,
    assignmentGeneration: Schema.Number,
  }),
  Schema.encodeKeys({ maybeAffinityKey: "affinityKey", maybePayload: "payload" }),
);
export type PoolAssignedTask = typeof PoolAssignedTask.Type;
const PoolAssignedTasks = Schema.Array(PoolAssignedTask);

export const PoolClaimTaskResult = Schema.Union([
  pipe(
    Schema.Struct({
      status: Schema.Literal("claimed"),
      poolTaskId: Schema.String,
      taskId: Schema.String,
      workflow: Schema.String,
      step: Schema.String,
      leaseExpiresAt: Schema.Number,
      maybeAffinityKey: Schema.OptionFromOptionalKey(Schema.String),
      maybePayload: Schema.OptionFromOptionalKey(Schema.Unknown),
    }),
    Schema.encodeKeys({ maybeAffinityKey: "affinityKey", maybePayload: "payload" }),
  ),
  Schema.Struct({
    status: Schema.Union([Schema.Literal("notFound"), Schema.Literal("notAssigned"), Schema.Literal("expired")]),
  }),
]);
export type PoolClaimTaskResult = typeof PoolClaimTaskResult.Type;

export const PoolCompleteTaskResult = Schema.Union([
  pipe(
    Schema.Struct({
      status: Schema.Literal("completed"),
      maybeNextAssignedTaskId: Schema.OptionFromOptionalKey(Schema.String),
    }),
    Schema.encodeKeys({ maybeNextAssignedTaskId: "nextAssignedTaskId" }),
  ),
  Schema.Struct({
    status: Schema.Union([Schema.Literal("notFound"), Schema.Literal("notOwned")]),
  }),
]);
export type PoolCompleteTaskResult = typeof PoolCompleteTaskResult.Type;

export const PoolFailTaskResult = Schema.Union([
  pipe(
    Schema.Struct({
      status: Schema.Union([Schema.Literal("failed"), Schema.Literal("requeued")]),
      maybeNextAssignedTaskId: Schema.OptionFromOptionalKey(Schema.String),
    }),
    Schema.encodeKeys({ maybeNextAssignedTaskId: "nextAssignedTaskId" }),
  ),
  Schema.Struct({
    status: Schema.Union([Schema.Literal("notFound"), Schema.Literal("notOwned")]),
  }),
]);
export type PoolFailTaskResult = typeof PoolFailTaskResult.Type;

export interface PoolRegisterInput {
  readonly runnerGroup: string;
  readonly maybeImage: Option.Option<string>;
  readonly maybeSteps: Option.Option<ReadonlyArray<WorkerPoolStep>>;
  readonly maxConcurrency: number;
  readonly warmKeys: ReadonlyArray<string>;
  readonly ttlMs: number;
}

export interface PoolHeartbeatInput {
  readonly maybeTtlMs: Option.Option<number>;
  /** Omit (`Option.none()`) whenever warm keys are unchanged so heartbeats touch only `workerPoolHeartbeats`. */
  readonly maybeWarmKeys: Option.Option<ReadonlyArray<string>>;
}

export interface PoolClaimTaskInput {
  readonly poolTaskId: string;
  readonly maybeLeaseMs: Option.Option<number>;
}

export interface PoolCompleteTaskInput {
  readonly poolTaskId: string;
  readonly maybeWarmKeys: Option.Option<ReadonlyArray<string>>;
}

export interface PoolFailTaskInput {
  readonly poolTaskId: string;
  readonly error: string;
  readonly maybeRequeue: Option.Option<boolean>;
}

/** References to an organization's `workerPoolFunctions` module endpoints. */
export interface WorkerPoolFunctions {
  readonly register: FunctionReference<"mutation">;
  readonly heartbeat: FunctionReference<"mutation">;
  readonly drain: FunctionReference<"mutation">;
  readonly unregister: FunctionReference<"mutation">;
  readonly assignedTasks: FunctionReference<"query">;
  readonly claimTask: FunctionReference<"mutation">;
  readonly completeTask: FunctionReference<"mutation">;
  readonly failTask: FunctionReference<"mutation">;
}

/** Builds typed Convex function references for an organization's mounted `workerPoolFunctions` module. */
export const workerPoolFunctionsOf = (moduleName: string): WorkerPoolFunctions => ({
  register: makeFunctionReference<"mutation">(`${moduleName}:register`),
  heartbeat: makeFunctionReference<"mutation">(`${moduleName}:heartbeat`),
  drain: makeFunctionReference<"mutation">(`${moduleName}:drain`),
  unregister: makeFunctionReference<"mutation">(`${moduleName}:unregister`),
  assignedTasks: makeFunctionReference<"query">(`${moduleName}:assignedTasks`),
  claimTask: makeFunctionReference<"mutation">(`${moduleName}:claimTask`),
  completeTask: makeFunctionReference<"mutation">(`${moduleName}:completeTask`),
  failTask: makeFunctionReference<"mutation">(`${moduleName}:failTask`),
});

/** Capability boundary for a worker participating in an organization's first-party worker pool. */
export interface IWorkerPoolClient {
  register(input: PoolRegisterInput): Effect.fn.Return<PoolRegisterResult, PlatformCallFailed>;
  heartbeat(input: PoolHeartbeatInput): Effect.fn.Return<PoolHeartbeatResult, PlatformCallFailed>;
  drain(): Effect.fn.Return<PoolDrainResult, PlatformCallFailed>;
  unregister(): Effect.fn.Return<PoolUnregisterResult, PlatformCallFailed>;
  /**
   * Subscribes reactively to this authenticated device's `assignedTasks` live query and returns an Effect that
   * closes the subscription. Zero HTTP polling.
   */
  subscribeAssignedTasks(input: {
    readonly maybeRunnerGroup: Option.Option<string>;
    readonly onTasks: (tasks: ReadonlyArray<PoolAssignedTask>) => void;
    readonly onError: (error: PlatformCallFailed) => void;
  }): Effect.fn.Return<Effect.Effect<void>, PlatformCallFailed>;
  claimTask(input: PoolClaimTaskInput): Effect.fn.Return<PoolClaimTaskResult, PlatformCallFailed>;
  completeTask(input: PoolCompleteTaskInput): Effect.fn.Return<PoolCompleteTaskResult, PlatformCallFailed>;
  failTask(input: PoolFailTaskInput): Effect.fn.Return<PoolFailTaskResult, PlatformCallFailed>;
}

export class WorkerPoolClient extends Context.Service<WorkerPoolClient, IWorkerPoolClient>()("WorkerPoolClient") {}

const decodeRegister = Schema.decodeUnknownEffect(PoolRegisterResult);
const decodeHeartbeat = Schema.decodeUnknownEffect(PoolHeartbeatResult);
const decodeDrain = Schema.decodeUnknownEffect(PoolDrainResult);
const decodeUnregister = Schema.decodeUnknownEffect(PoolUnregisterResult);
const decodeClaimTask = Schema.decodeUnknownEffect(PoolClaimTaskResult);
const decodeCompleteTask = Schema.decodeUnknownEffect(PoolCompleteTaskResult);
const decodeFailTask = Schema.decodeUnknownEffect(PoolFailTaskResult);

/**
 * First-party worker pool client backed by `ConvexHttpClient` (mutations) and `ConvexClient` (reactive live query).
 * Passes only `sessionToken` (`jive_org_...`) directly — zero `POST /worker/token` exchange, and never sends
 * client-supplied `owner` or `deviceId`.
 */
export class ConvexWorkerPoolClient implements IWorkerPoolClient {
  constructor(
    private readonly http: ConvexHttpClient,
    private readonly live: ConvexClient,
    private readonly functions: WorkerPoolFunctions,
    private readonly sessionToken: string,
  ) {}

  private mutate(name: "register" | "heartbeat" | "drain" | "unregister" | "claimTask" | "completeTask" | "failTask", args: Readonly<Record<string, unknown>>) {
    return Effect.tryPromise({
      try: (): Promise<unknown> => this.http.mutation(this.functions[name], { ...args, sessionToken: this.sessionToken }),
      catch: (cause) => new PlatformCallFailed({ call: `workerPool:${name}`, cause }),
    });
  }

  *register(input: PoolRegisterInput) {
    const raw = yield* this.mutate("register", {
      runnerGroup: input.runnerGroup,
      ...optionalField("image", input.maybeImage),
      ...optionalField(
        "steps",
        Option.map(input.maybeSteps, (steps) => steps.map(({ workflow, step }) => ({ workflow, step }))),
      ),
      maxConcurrency: input.maxConcurrency,
      ...(input.warmKeys.length > 0 ? { warmKeys: [...input.warmKeys] } : {}),
      ttlMs: input.ttlMs,
    });
    return yield* Effect.mapError(decodeRegister(raw), (cause) => new PlatformCallFailed({ call: "workerPool:register", cause }));
  }

  *heartbeat(input: PoolHeartbeatInput) {
    // Omit `warmKeys` when unchanged so the server only reads/patches `workerPoolHeartbeats` (zero OCC contention).
    const raw = yield* this.mutate("heartbeat", {
      ...optionalField("ttlMs", input.maybeTtlMs),
      ...optionalField(
        "warmKeys",
        Option.map(input.maybeWarmKeys, (keys) => [...keys]),
      ),
    });
    return yield* Effect.mapError(decodeHeartbeat(raw), (cause) => new PlatformCallFailed({ call: "workerPool:heartbeat", cause }));
  }

  *drain() {
    const raw = yield* this.mutate("drain", {});
    return yield* Effect.mapError(decodeDrain(raw), (cause) => new PlatformCallFailed({ call: "workerPool:drain", cause }));
  }

  *unregister() {
    const raw = yield* this.mutate("unregister", {});
    return yield* Effect.mapError(decodeUnregister(raw), (cause) => new PlatformCallFailed({ call: "workerPool:unregister", cause }));
  }

  *subscribeAssignedTasks(input: {
    readonly maybeRunnerGroup: Option.Option<string>;
    readonly onTasks: (tasks: ReadonlyArray<PoolAssignedTask>) => void;
    readonly onError: (error: PlatformCallFailed) => void;
  }) {
    const args: Record<string, unknown> = {
      sessionToken: this.sessionToken,
      ...optionalField("runnerGroup", input.maybeRunnerGroup),
    };
    const unsubscribe = this.live.onUpdate(
      this.functions.assignedTasks,
      args,
      (value: unknown) => {
        const decoded = Schema.decodeUnknownExit(PoolAssignedTasks)(value);
        if (Exit.isFailure(decoded)) {
          input.onError(new PlatformCallFailed({ call: "workerPool:assignedTasks", cause: Cause.pretty(decoded.cause) }));
          return;
        }
        input.onTasks(decoded.value);
      },
      (error: Error) => {
        input.onError(new PlatformCallFailed({ call: "workerPool:assignedTasks", cause: error }));
      },
    );
    return Effect.sync(() => {
      unsubscribe();
    });
  }

  *claimTask(input: PoolClaimTaskInput) {
    const raw = yield* this.mutate("claimTask", {
      poolTaskId: input.poolTaskId,
      ...optionalField("leaseMs", input.maybeLeaseMs),
    });
    return yield* Effect.mapError(decodeClaimTask(raw), (cause) => new PlatformCallFailed({ call: "workerPool:claimTask", cause }));
  }

  *completeTask(input: PoolCompleteTaskInput) {
    const raw = yield* this.mutate("completeTask", {
      poolTaskId: input.poolTaskId,
      ...optionalField(
        "warmKeys",
        Option.map(input.maybeWarmKeys, (keys) => [...keys]),
      ),
    });
    return yield* Effect.mapError(decodeCompleteTask(raw), (cause) => new PlatformCallFailed({ call: "workerPool:completeTask", cause }));
  }

  *failTask(input: PoolFailTaskInput) {
    const raw = yield* this.mutate("failTask", {
      poolTaskId: input.poolTaskId,
      error: input.error,
      ...optionalField("requeue", input.maybeRequeue),
    });
    return yield* Effect.mapError(decodeFailTask(raw), (cause) => new PlatformCallFailed({ call: "workerPool:failTask", cause }));
  }
}

/**
 * Constructs a first-party worker pool client pointed at an organization's Convex deployment using an existing
 * organization or launch-bound `sessionToken` (`jive_org_...`), plus a `close` Effect that tears down the live
 * WebSocket connection after unregistering.
 */
export const organizationWorkerPoolClient = (input: {
  readonly url: string;
  readonly module: string;
  readonly sessionToken: string;
}): { readonly client: ConvexWorkerPoolClient; readonly close: Effect.Effect<void> } => {
  const http = new ConvexHttpClient(input.url, { logger: false });
  const live = new ConvexClient(input.url, { logger: false, unsavedChangesWarning: false });
  const client = new ConvexWorkerPoolClient(http, live, workerPoolFunctionsOf(input.module), input.sessionToken);
  return {
    client,
    close: Effect.gen(function* () {
      yield* Effect.result(Effect.tryPromise({ try: () => live.close(), catch: (cause) => cause }));
    }),
  };
};
