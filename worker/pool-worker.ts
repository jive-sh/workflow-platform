/**
 * First-party reactive worker pool loop (`runPoolWorker` and `workInPool`).
 *
 * Connects both personal laptops (via the unified `jive` CLI) and cloud compute machines directly to an organization's
 * first-party `workerPoolFunctions`:
 * - Registers on startup with `(runnerGroup, image, steps, maxConcurrency, warmKeys, ttlMs)`.
 * - Runs isolated ~60s heartbeats that omit unchanged `warmKeys` so idle workers touch only `workerPoolHeartbeats`.
 * - Subscribes reactively to `workerPool:assignedTasks` (zero 5s HTTP polling), claims each assigned task immediately
 *   inside the 20s claim timeout, executes it up to `maxConcurrency`, and reports `completeTask` / `failTask`.
 * - Handles graceful shutdown: stops accepting new deliveries, calls `drain`, waits for all in-flight tasks to finish
 *   while keeping heartbeats alive, stops heartbeats, and calls `unregister`.
 */
import { Array as Arr, Cause, Data, Deferred, Duration, Effect, Exit, Fiber, Option, pipe, Result, Schedule, Schema } from "effect";
import type { AnyWorkflow } from "../src/definition/workflow";
import { DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_TTL_MS, type WorkerPoolStep } from "../src/worker-pool/validators";
import type { PlatformCallFailed } from "./platform-client";
import { type PoolAssignedTask, type PoolRegisterResult, WorkerPoolClient } from "./pool-client";
import { type ServicesOfWorkflows, type WorkerOptions, type WorkerServices, verifyWorkerServices, workOnce } from "./worker";

/** A pool task claimed by this worker and handed to its executor. */
export interface PoolClaimedTask {
  readonly poolTaskId: string;
  readonly taskId: string;
  readonly runnerGroup: string;
  readonly workflow: string;
  readonly step: string;
  readonly leaseExpiresAt: number;
  readonly maybeAffinityKey: Option.Option<string>;
  readonly maybePayload: Option.Option<unknown>;
  readonly assignmentGeneration: number;
}

/**
 * Signals that a claimed pool task could not run on this worker right now and should be released back to the queue
 * (`failTask({ requeue: true })`) for another eligible worker rather than marked failed.
 */
export class PoolTaskRequeue extends Data.TaggedError("PoolTaskRequeue")<{ readonly reason: string }> {
  override get message() {
    return this.reason;
  }
}

/** Raised by `workInPool` when executing a workflow step via `workOnce` finishes as `failed` or `unreported`. */
export class PoolWorkflowStepFailed extends Data.TaggedError("PoolWorkflowStepFailed")<{
  readonly poolTaskId: string;
  readonly workflow: string;
  readonly step: string;
  readonly outcome: "failed" | "unreported";
}> {
  override get message() {
    return `workflow step ${this.workflow}.${this.step} for pool task ${this.poolTaskId} ended as ${this.outcome}`;
  }
}

/** Configuration for `runPoolWorker`, spread after `...POOL_WORKER_DEFAULTS`. */
export interface PoolWorkerOptions<R = never> {
  readonly runnerGroup: string;
  readonly maybeImage: Option.Option<string>;
  readonly maybeSteps: Option.Option<ReadonlyArray<WorkerPoolStep>>;
  readonly maxConcurrency: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTtlMs: number;
  readonly maybeLeaseMs: Option.Option<number>;
  /**
   * Reads this worker's current warm keys (e.g., from `GitMirrorWorkspace.warmKeys()`).
   * Sent on initial `register`, and thereafter ONLY sent on `heartbeat` or `completeTask` when changed.
   */
  readonly warmKeys: () => Effect.fn.Return<ReadonlyArray<string>, never>;
  /** Executes one claimed task. Returning succeeds (`completeTask`); failing reports `failTask`. */
  readonly execute: (task: PoolClaimedTask) => Effect.fn.Return<void, unknown, R>;
  /** Completing this Effect initiates graceful shutdown (`drain` -> await in-flight -> `unregister`). */
  readonly shutdown: Effect.Effect<void>;
}

/** Defaults for `runPoolWorker`: 1 concurrent task, ~60s isolated heartbeats, 180s TTL, no warm keys, runs until shutdown. */
export const POOL_WORKER_DEFAULTS = {
  maybeImage: Option.none(),
  maybeSteps: Option.none(),
  maxConcurrency: 1,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  heartbeatTtlMs: DEFAULT_HEARTBEAT_TTL_MS,
  maybeLeaseMs: Option.none(),
  warmKeys: function* (): Effect.fn.Return<ReadonlyArray<string>, never> {
    return [];
  },
  shutdown: Effect.never,
} as const;

/** Observable outcome returned once `runPoolWorker` finishes graceful shutdown. */
export interface PoolWorkerSummary {
  readonly registered: PoolRegisterResult;
  readonly completed: number;
  readonly failed: number;
  readonly skippedClaims: number;
  readonly heartbeats: number;
  readonly drained: boolean;
  readonly unregistered: boolean;
}

const sameStringList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((value, index) => Option.contains(Arr.get(b, index), value));

const PoolTaskRequeueShape = Schema.Struct({
  _tag: Schema.Literal("PoolTaskRequeue"),
  reason: Schema.String,
});

const requeueReasonOf = (cause: Cause.Cause<unknown>): Option.Option<string> =>
  pipe(
    Cause.findErrorOption(cause),
    Option.flatMap((error) => Schema.decodeUnknownOption(PoolTaskRequeueShape)(error)),
    Option.map((requeue) => requeue.reason),
  );

const reportPoolCall = <A>(call: () => Effect.fn.Return<A, PlatformCallFailed>) =>
  pipe(Effect.gen(call), Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(100))), times: 4 }), Effect.result);

/**
 * Runs a worker in first-party reactive pool mode:
 * 1. Calls `workerPool:register` on startup.
 * 2. Runs isolated ~60s `workerPool:heartbeat` omitting unchanged `warmKeys`.
 * 3. Subscribes reactively to `workerPool:assignedTasks` (zero 5s polling), claims tasks immediately, executes up to
 *    `maxConcurrency`, and reports `completeTask` / `failTask`.
 * 4. On `shutdown`, unsubscribes, calls `drain`, waits for all in-flight tasks to finish, stops heartbeats, and calls
 *    `unregister`.
 */
export const runPoolWorker = function* <R = never>(
  options: PoolWorkerOptions<R>,
): Effect.fn.Return<PoolWorkerSummary, PlatformCallFailed, WorkerPoolClient | R> {
  const client = yield* WorkerPoolClient;
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
  const initialWarmKeys = [...(yield* options.warmKeys())];

  const registered = yield* client.register({
    runnerGroup: options.runnerGroup,
    maybeImage: options.maybeImage,
    maybeSteps: options.maybeSteps,
    maxConcurrency,
    warmKeys: initialWarmKeys,
    ttlMs: options.heartbeatTtlMs,
  });
  let lastSentWarmKeys: ReadonlyArray<string> = initialWarmKeys;

  let isDraining = false;
  let completed = 0;
  let failed = 0;
  let skippedClaims = 0;
  let heartbeats = 0;
  const handledKeys = new Set<string>();
  const activeTasks = new Map<string, Fiber.Fiber<void, never>>();
  let pendingTasks: ReadonlyArray<PoolAssignedTask> = [];
  let maybeSubscriptionError = Option.none<PlatformCallFailed>();

  let maybeWaiter = Option.none<() => void>();
  let hasNotification = false;

  const notify = () => {
    hasNotification = true;
    if (Option.isSome(maybeWaiter)) {
      const wake = maybeWaiter.value;
      maybeWaiter = Option.none();
      wake();
    }
  };

  const waitForNotification = Effect.suspend(() => {
    if (hasNotification) {
      hasNotification = false;
      return Effect.void;
    }
    return Effect.callback<void>((resume) => {
      if (hasNotification) {
        hasNotification = false;
        resume(Effect.void);
        return;
      }
      maybeWaiter = Option.some(() => {
        hasNotification = false;
        resume(Effect.void);
      });
      return Effect.sync(() => {
        maybeWaiter = Option.none();
      });
    });
  });

  const shutdownFiber = yield* Effect.forkChild(
    pipe(
      options.shutdown,
      Effect.ensuring(
        Effect.sync(() => {
          isDraining = true;
          notify();
        }),
      ),
    ),
  );

  const heartbeatFiber = yield* Effect.forkChild(
    Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Duration.millis(options.heartbeatIntervalMs));
        const currentWarmKeys = [...(yield* options.warmKeys())];
        const warmKeysChanged = !sameStringList(lastSentWarmKeys, currentWarmKeys);
        const maybeWarmKeys = warmKeysChanged ? Option.some(currentWarmKeys) : Option.none<ReadonlyArray<string>>();
        const result = yield* Effect.result(
          Effect.gen(() =>
            client.heartbeat({
              maybeTtlMs: Option.some(options.heartbeatTtlMs),
              maybeWarmKeys,
            }),
          ),
        );
        if (Result.isFailure(result)) {
          yield* Effect.logWarning(`worker pool heartbeat failed for ${options.runnerGroup}: ${result.failure.message}`);
          continue;
        }
        heartbeats += 1;
        if (warmKeysChanged && (result.success.status === "online" || result.success.status === "draining")) {
          lastSentWarmKeys = currentWarmKeys;
        }
        if (!isDraining && (result.success.status === "offline" || result.success.status === "notRegistered")) {
          yield* Effect.logWarning(`worker pool heartbeat answered ${result.success.status} for ${options.runnerGroup}; re-registering`);
          const reregistered = yield* Effect.result(
            Effect.gen(() =>
              client.register({
                runnerGroup: options.runnerGroup,
                maybeImage: options.maybeImage,
                maybeSteps: options.maybeSteps,
                maxConcurrency,
                warmKeys: currentWarmKeys,
                ttlMs: options.heartbeatTtlMs,
              }),
            ),
          );
          if (Result.isSuccess(reregistered)) {
            lastSentWarmKeys = currentWarmKeys;
          }
        }
      }
    }),
  );

  const runAssignedTask = (assigned: PoolAssignedTask, dedupKey: string): Effect.Effect<void, never, R> =>
    pipe(
      Effect.gen(function* () {
        const claimed = yield* Effect.result(
          Effect.gen(() =>
            client.claimTask({
              poolTaskId: assigned.poolTaskId,
              maybeLeaseMs: options.maybeLeaseMs,
            }),
          ),
        );
        if (Result.isFailure(claimed)) {
          yield* Effect.logWarning(`worker pool claimTask failed for ${assigned.poolTaskId}: ${claimed.failure.message}`);
          skippedClaims += 1;
          return;
        }
        if (claimed.success.status !== "claimed") {
          skippedClaims += 1;
          return;
        }
        const task: PoolClaimedTask = {
          poolTaskId: claimed.success.poolTaskId,
          taskId: claimed.success.taskId,
          runnerGroup: assigned.runnerGroup,
          workflow: claimed.success.workflow,
          step: claimed.success.step,
          leaseExpiresAt: claimed.success.leaseExpiresAt,
          maybeAffinityKey: claimed.success.maybeAffinityKey,
          maybePayload: claimed.success.maybePayload,
          assignmentGeneration: assigned.assignmentGeneration,
        };
        const execution = yield* Effect.exit(Effect.gen(() => options.execute(task)));
        if (Exit.isSuccess(execution)) {
          const nextWarmKeys = [...(yield* options.warmKeys())];
          const warmKeysChanged = !sameStringList(lastSentWarmKeys, nextWarmKeys);
          const maybeWarmKeys = warmKeysChanged ? Option.some(nextWarmKeys) : Option.none<ReadonlyArray<string>>();
          const reported = yield* reportPoolCall(() =>
            client.completeTask({
              poolTaskId: task.poolTaskId,
              maybeWarmKeys,
            }),
          );
          if (Result.isSuccess(reported)) {
            completed += 1;
            if (warmKeysChanged && reported.success.status === "completed") {
              lastSentWarmKeys = nextWarmKeys;
            }
          } else {
            yield* Effect.logWarning(`worker pool completeTask failed for ${task.poolTaskId}: ${reported.failure.message}`);
          }
          return;
        }
        const maybeRequeue = requeueReasonOf(execution.cause);
        const error = Option.match(maybeRequeue, {
          onNone: () => Cause.pretty(execution.cause),
          onSome: (reason) => reason,
        });
        const reported = yield* reportPoolCall(() =>
          client.failTask({
            poolTaskId: task.poolTaskId,
            error,
            maybeRequeue: Option.isSome(maybeRequeue) ? Option.some(true) : Option.none(),
          }),
        );
        if (Result.isSuccess(reported)) {
          failed += 1;
        } else {
          yield* Effect.logWarning(`worker pool failTask failed for ${task.poolTaskId}: ${reported.failure.message}`);
        }
      }),
      Effect.ensuring(
        Effect.sync(() => {
          activeTasks.delete(dedupKey);
          notify();
        }),
      ),
    );

  const unsubscribe = yield* client.subscribeAssignedTasks({
    maybeRunnerGroup: Option.some(options.runnerGroup),
    onTasks: (tasks) => {
      if (isDraining) return;
      pendingTasks = [...tasks];
      const currentKeys = new Set(tasks.map((task) => `${task.poolTaskId}:${task.assignmentGeneration}`));
      for (const key of handledKeys) {
        if (!currentKeys.has(key) && !activeTasks.has(key)) handledKeys.delete(key);
      }
      notify();
    },
    onError: (error) => {
      maybeSubscriptionError = Option.some(error);
      notify();
    },
  });

  yield* pipe(
    Effect.gen(function* () {
      while (!isDraining) {
        if (Option.isSome(maybeSubscriptionError)) {
          const error = maybeSubscriptionError.value;
          maybeSubscriptionError = Option.none();
          yield* Effect.logWarning(`worker pool assignedTasks subscription error for ${options.runnerGroup}: ${error.message}`);
        }
        for (const assigned of pendingTasks) {
          if (activeTasks.size >= maxConcurrency) break;
          const dedupKey = `${assigned.poolTaskId}:${assigned.assignmentGeneration}`;
          if (handledKeys.has(dedupKey)) continue;
          handledKeys.add(dedupKey);
          const started = Deferred.makeUnsafe<boolean>();
          const taskFiber = yield* Effect.forkChild(pipe(Deferred.await(started), Effect.andThen(runAssignedTask(assigned, dedupKey))));
          activeTasks.set(dedupKey, taskFiber);
          yield* Deferred.succeed(started, true);
        }
        if (isDraining) break;
        yield* waitForNotification;
      }
    }),
    Effect.ensuring(unsubscribe),
  );

  // Graceful shutdown: drain -> finish in-flight runs (with heartbeats still active) -> stop heartbeats -> unregister.
  const drainResult = yield* Effect.result(Effect.gen(() => client.drain()));
  const drained = Result.isSuccess(drainResult) && drainResult.success.status === "draining";
  if (Result.isFailure(drainResult)) {
    yield* Effect.logWarning(`worker pool drain failed for ${options.runnerGroup}: ${drainResult.failure.message}`);
  }
  while (activeTasks.size > 0) {
    const running = [...activeTasks.values()];
    yield* Effect.forEach(running, (fiber) => Fiber.await(fiber), { concurrency: "unbounded" });
  }
  yield* Fiber.interrupt(heartbeatFiber);
  yield* Fiber.interrupt(shutdownFiber);
  const unregisterResult = yield* Effect.result(Effect.gen(() => client.unregister()));
  const unregistered = Result.isSuccess(unregisterResult) && unregisterResult.success.status === "unregistered";
  if (Result.isFailure(unregisterResult)) {
    yield* Effect.logWarning(`worker pool unregister failed for ${options.runnerGroup}: ${unregisterResult.failure.message}`);
  }

  return {
    registered,
    completed,
    failed,
    skippedClaims,
    heartbeats,
    drained,
    unregistered,
  };
};

/** Options for `workInPool`, combining first-party pool registration settings with `WorkerOptions`. */
export interface WorkflowPoolWorkerOptions<Workflows extends ReadonlyArray<AnyWorkflow> = ReadonlyArray<AnyWorkflow>> {
  readonly runnerGroup: string;
  readonly maybeImage: Option.Option<string>;
  readonly maxConcurrency: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTtlMs: number;
  readonly maybeLeaseMs: Option.Option<number>;
  readonly worker: WorkerOptions<Workflows>;
  readonly shutdown: Effect.Effect<void>;
}

/**
 * Runs a workflow worker in first-party reactive pool mode: verifies all declared step services up front, advertises
 * its eligible `(workflow, step)` pairs and `GitMirrorWorkspace.warmKeys()` (when present), and executes each claimed
 * pool task through `workOnce` narrowed to the claimed `(workflow, step)`.
 */
export const workInPool = function* <const Workflows extends ReadonlyArray<AnyWorkflow>>(
  options: WorkflowPoolWorkerOptions<Workflows>,
): Effect.fn.Return<PoolWorkerSummary, unknown, WorkerPoolClient | WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>();
  yield* verifyWorkerServices({ options: options.worker, context });
  const allSteps = options.worker.workflows.flatMap((workflow) => Object.keys(workflow.runnableSteps).map((step) => ({ workflow: workflow.name, step })));
  const steps: ReadonlyArray<WorkerPoolStep> = Option.match(options.worker.maybeSteps, {
    onNone: () => allSteps,
    onSome: (selected) => allSteps.filter((candidate) => selected.some((one) => one.workflow === candidate.workflow && one.step === candidate.step)),
  });
  return yield* runPoolWorker({
    runnerGroup: options.runnerGroup,
    maybeImage: options.maybeImage,
    maybeSteps: Option.some(steps),
    maxConcurrency: options.maxConcurrency,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    heartbeatTtlMs: options.heartbeatTtlMs,
    maybeLeaseMs: options.maybeLeaseMs,
    warmKeys: function* () {
      return Option.match(options.worker.maybeGitWorkspace, {
        onNone: () => [],
        onSome: (workspace) => workspace.warmKeys(),
      });
    },
    execute: function* (claimed) {
      const result = yield* workOnce({
        ...options.worker,
        maybeSteps: Option.some([{ workflow: claimed.workflow, step: claimed.step }]),
      });
      if (result._tag === "Idle") {
        yield* Effect.logWarning(
          `worker pool claimed ${claimed.poolTaskId} (${claimed.workflow}.${claimed.step}, task ${claimed.taskId}) but no runnable step remained`,
        );
        return;
      }
      if (result.outcome === "failed" || result.outcome === "unreported") {
        return yield* Effect.fail(
          new PoolWorkflowStepFailed({
            poolTaskId: claimed.poolTaskId,
            workflow: claimed.workflow,
            step: claimed.step,
            outcome: result.outcome,
          }),
        );
      }
    },
    shutdown: options.shutdown,
  });
};
