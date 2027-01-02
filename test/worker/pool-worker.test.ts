import { describe, expect, test } from "bun:test";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Deferred, Duration, Effect, Exit, Fiber, Option, pipe, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ComponentApi } from "../../component/_generated/component";
import componentSchema from "../../component/schema";
import { FileStore } from "../../src/definition/file-store";
import { TaskSchema, WORKER_POOL_DEFAULTS, Workflow, computeLauncherTables, workerPoolFunctions, workerTables } from "../../src/index";
import { PLATFORM_VERSION } from "../../src/platform-version";
import {
  COMPUTE_POOL_WORKER_DEFAULTS,
  type ComputeWorkerEnvironment,
  ConvexWorkerPoolClient,
  type IWorkerPoolClient,
  POOL_WORKER_DEFAULTS,
  PlatformCallFailed,
  PoolAssignedTask,
  type PoolClaimTaskInput,
  PoolClaimTaskResult,
  type PoolCompleteTaskInput,
  PoolCompleteTaskResult,
  PoolDrainResult,
  type PoolFailTaskInput,
  PoolFailTaskResult,
  type PoolHeartbeatInput,
  PoolHeartbeatResult,
  type PoolRegisterInput,
  PoolRegisterResult,
  PoolTaskRequeue,
  PoolUnregisterResult,
  type TakeInput,
  type TakenStep,
  type CompleteInput,
  WorkerPoolClient,
  WorkflowPlatformClient,
  runComputePoolWorker,
  runPoolWorker,
  workerPoolFunctionsOf,
} from "../../worker/index";
import { modules as componentModules } from "../component/modules";
import { workflowOf } from "../components";
import { answerFetch } from "../fetch";
import { nth } from "../present";
import { authorizeWorkerFor, testCredential } from "../sessions";
import { QuietOrganization, takenFrom } from "./fakes";

const ORGANIZATION = "acme";

const laptopIdentity = {
  issuer: "https://api.jive.sh",
  subject: "alice",
  organization: ORGANIZATION,
  purpose: "work",
  device: "macbook-1",
  deviceName: "Alice MacBook",
  workflows: ["review"],
};

const laptopTwoIdentity = {
  issuer: "https://api.jive.sh",
  subject: "bob",
  organization: ORGANIZATION,
  purpose: "work",
  device: "macbook-2",
  deviceName: "Bob MacBook",
  workflows: ["review"],
};

const computeIdentity = {
  issuer: "https://acme.convex.site",
  subject: "compute:pool/vm-1",
  organization: ORGANIZATION,
  purpose: "work",
  device: "compute:pool/vm-1",
  deviceName: "compute worker pool/vm-1",
  workflows: ["review"],
};

const startPoolHost = async () => {
  const poolComponent = workflowOf(componentsGeneric(), "workerPoolComponent");
  const hostFunctions = workerPoolFunctions({
    ...WORKER_POOL_DEFAULTS,
    organization: ORGANIZATION,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor("review")),
    maybeWorkerWorkflows: Option.some({ work: ["review"], intake: ["review"] }),
    pool: poolComponent.workerPool,
  });

  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workerPool.ts": () => Promise.resolve(hostFunctions),
  });
  app.registerComponent<ComponentApi>("workerPoolComponent", componentSchema, componentModules);

  type Subscriber = {
    readonly sessionToken: string;
    readonly maybeRunnerGroup: Option.Option<string>;
    readonly onTasks: (tasks: ReadonlyArray<PoolAssignedTask>) => void;
    readonly onError: (error: PlatformCallFailed) => void;
  };
  const subscribers = new Set<Subscriber>();
  let assignedQueryCalls = 0;

  const pushAssignedTo = async (subscriber: Subscriber) => {
    assignedQueryCalls += 1;
    const raw = await app.query(makeFunctionReference<"query">("workerPool:assignedTasks"), {
      sessionToken: subscriber.sessionToken,
      ...(Option.isSome(subscriber.maybeRunnerGroup) ? { runnerGroup: subscriber.maybeRunnerGroup.value } : {}),
    });
    const decoded = Schema.decodeUnknownSync(Schema.Array(PoolAssignedTask))(raw);
    subscriber.onTasks(decoded);
  };

  const notifyAllSubscribers = async () => {
    for (const subscriber of [...subscribers]) {
      await pushAssignedTo(subscriber);
    }
  };

  const clientFor = (sessionToken: string) => {
    const heartbeats: Array<PoolHeartbeatInput> = [];
    const registers: Array<PoolRegisterInput> = [];
    const claims: Array<string> = [];
    const completes: Array<PoolCompleteTaskInput> = [];
    const fails: Array<PoolFailTaskInput> = [];
    let drains = 0;
    let unregisters = 0;
    let subscribeCalls = 0;

    const callMutation = (call: string, fn: () => Promise<unknown>) =>
      Effect.tryPromise({
        try: fn,
        catch: (cause) => new PlatformCallFailed({ call, cause }),
      });

    const client: IWorkerPoolClient = {
      *register(input: PoolRegisterInput) {
        registers.push(input);
        const raw = yield* callMutation("workerPool:register", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
            sessionToken,
            runnerGroup: input.runnerGroup,
            ...(Option.isSome(input.maybeImage) ? { image: input.maybeImage.value } : {}),
            ...(Option.isSome(input.maybeSteps) ? { steps: input.maybeSteps.value.map(({ workflow, step }) => ({ workflow, step })) } : {}),
            maxConcurrency: input.maxConcurrency,
            ...(input.warmKeys.length > 0 ? { warmKeys: [...input.warmKeys] } : {}),
            ttlMs: input.ttlMs,
          }),
        );
        yield* callMutation("workerPool:assignedTasks", notifyAllSubscribers);
        return Schema.decodeUnknownSync(PoolRegisterResult)(raw);
      },
      *heartbeat(input: PoolHeartbeatInput) {
        heartbeats.push(input);
        const raw = yield* callMutation("workerPool:heartbeat", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:heartbeat"), {
            sessionToken,
            ...(Option.isSome(input.maybeTtlMs) ? { ttlMs: input.maybeTtlMs.value } : {}),
            ...(Option.isSome(input.maybeWarmKeys) ? { warmKeys: [...input.maybeWarmKeys.value] } : {}),
          }),
        );
        return Schema.decodeUnknownSync(PoolHeartbeatResult)(raw);
      },
      *drain() {
        drains += 1;
        const raw = yield* callMutation("workerPool:drain", () => app.mutation(makeFunctionReference<"mutation">("workerPool:drain"), { sessionToken }));
        return Schema.decodeUnknownSync(PoolDrainResult)(raw);
      },
      *unregister() {
        unregisters += 1;
        const raw = yield* callMutation("workerPool:unregister", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:unregister"), { sessionToken }),
        );
        yield* callMutation("workerPool:assignedTasks", notifyAllSubscribers);
        return Schema.decodeUnknownSync(PoolUnregisterResult)(raw);
      },
      *subscribeAssignedTasks(input) {
        subscribeCalls += 1;
        const entry: Subscriber = {
          sessionToken,
          maybeRunnerGroup: input.maybeRunnerGroup,
          onTasks: input.onTasks,
          onError: input.onError,
        };
        subscribers.add(entry);
        // Mirror Convex's reactive live query: push the initial snapshot once on subscribe, zero polling thereafter.
        yield* callMutation("workerPool:assignedTasks", () => pushAssignedTo(entry));
        return Effect.sync(() => {
          subscribers.delete(entry);
        });
      },
      *claimTask(input: PoolClaimTaskInput) {
        claims.push(input.poolTaskId);
        const raw = yield* callMutation("workerPool:claimTask", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:claimTask"), {
            sessionToken,
            poolTaskId: input.poolTaskId,
            ...(Option.isSome(input.maybeLeaseMs) ? { leaseMs: input.maybeLeaseMs.value } : {}),
          }),
        );
        yield* callMutation("workerPool:assignedTasks", notifyAllSubscribers);
        return Schema.decodeUnknownSync(PoolClaimTaskResult)(raw);
      },
      *completeTask(input: PoolCompleteTaskInput) {
        completes.push(input);
        const raw = yield* callMutation("workerPool:completeTask", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:completeTask"), {
            sessionToken,
            poolTaskId: input.poolTaskId,
            ...(Option.isSome(input.maybeWarmKeys) ? { warmKeys: [...input.maybeWarmKeys.value] } : {}),
          }),
        );
        yield* callMutation("workerPool:assignedTasks", notifyAllSubscribers);
        return Schema.decodeUnknownSync(PoolCompleteTaskResult)(raw);
      },
      *failTask(input: PoolFailTaskInput) {
        fails.push(input);
        const raw = yield* callMutation("workerPool:failTask", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:failTask"), {
            sessionToken,
            poolTaskId: input.poolTaskId,
            error: input.error,
            ...(Option.isSome(input.maybeRequeue) ? { requeue: input.maybeRequeue.value } : {}),
          }),
        );
        yield* callMutation("workerPool:assignedTasks", notifyAllSubscribers);
        return Schema.decodeUnknownSync(PoolFailTaskResult)(raw);
      },
    };

    return {
      client,
      stats: () => ({
        registers,
        heartbeats,
        claims,
        completes,
        fails,
        drains,
        unregisters,
        subscribeCalls,
        assignedQueryCalls,
      }),
    };
  };

  const enqueue = async (args: { readonly runnerGroup: string; readonly workflow: string; readonly step: string; readonly taskId: string }) => {
    const result = await app.mutation(makeFunctionReference<"mutation">("workerPool:enqueueTask"), args);
    await notifyAllSubscribers();
    return result;
  };

  return { app, poolComponent, clientFor, enqueue, notifyAllSubscribers, assignedQueryCalls: () => assignedQueryCalls };
};

const SentMutation = Schema.fromJsonString(
  Schema.Struct({
    path: Schema.String,
    args: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]),
  }),
);

describe("first-party reactive worker pool client and loop", () => {
  test("register -> reactive assignedTasks -> claimTask -> execute -> completeTask and failTask against workerPoolFunctions", async () => {
    const host = await startPoolHost();
    const { sessionToken } = testCredential(Option.some(laptopIdentity));
    const harness = host.clientFor(sessionToken);

    const shutdown = Deferred.makeUnsafe<boolean>();
    const executed: Array<string> = [];
    const seenAll = Deferred.makeUnsafe<boolean>();

    const fiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            maybeSteps: Option.some([{ workflow: "review", step: "check" }]),
            maxConcurrency: 2,
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(shutdown), () => {}),
            execute: function* (task) {
              executed.push(task.taskId);
              if (executed.length >= 2) yield* Deferred.succeed(seenAll, true);
              if (task.taskId === "task-fail") {
                return yield* Effect.fail(new Error("step exploded"));
              }
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, harness.client),
      ),
    );

    // Wait briefly for initial registration + live subscription to attach.
    await Effect.runPromise(Effect.sleep(Duration.millis(20)));
    await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "task-ok" });
    await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "task-fail" });

    await Effect.runPromise(Deferred.await(seenAll));
    await Effect.runPromise(Effect.sleep(Duration.millis(20)));
    await Effect.runPromise(Deferred.succeed(shutdown, true));
    const summary = await Effect.runPromise(Fiber.join(fiber));

    expect(summary.registered.owner).toBe("account:alice");
    expect(summary.registered.deviceId).toBe("macbook-1");
    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.drained).toBe(true);
    expect(summary.unregistered).toBe(true);
    expect(executed).toEqual(["task-ok", "task-fail"]);
    expect(harness.stats().claims.length).toBe(2);
    expect(harness.stats().completes.length).toBe(1);
    expect(harness.stats().fails.length).toBe(1);
    expect(nth(harness.stats().fails, 0).error).toContain("step exploded");
  });

  test("isolated heartbeat omits unchanged warmKeys and sends warmKeys only when membership changes", async () => {
    const host = await startPoolHost();
    const { sessionToken } = testCredential(Option.some(laptopIdentity));
    const harness = host.clientFor(sessionToken);

    let currentWarmKeys: ReadonlyArray<string> = ["acme/app#main"];
    const shutdown = Deferred.makeUnsafe<boolean>();

    const fiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            heartbeatIntervalMs: 25,
            heartbeatTtlMs: 180_000,
            warmKeys: function* () {
              return currentWarmKeys;
            },
            shutdown: Effect.map(Deferred.await(shutdown), () => {}),
            execute: function* () {},
          }),
        ),
        Effect.provideService(WorkerPoolClient, harness.client),
      ),
    );

    // Let at least 2 unchanged heartbeats fire.
    await Effect.runPromise(Effect.sleep(Duration.millis(70)));
    const unchangedCount = harness.stats().heartbeats.length;
    expect(unchangedCount).toBeGreaterThanOrEqual(2);
    for (const hb of harness.stats().heartbeats) {
      expect(Option.isNone(hb.maybeWarmKeys)).toBe(true);
    }

    // Mutate warm keys -> next heartbeat must carry the updated list, then subsequent heartbeats omit it again.
    currentWarmKeys = ["acme/app#main", "acme/app#feat-1"];
    await Effect.runPromise(Effect.sleep(Duration.millis(75)));

    await Effect.runPromise(Deferred.succeed(shutdown, true));
    const summary = await Effect.runPromise(Fiber.join(fiber));

    expect(summary.heartbeats).toBeGreaterThanOrEqual(unchangedCount + 1);
    const withWarmKeys = harness.stats().heartbeats.filter((hb) => Option.isSome(hb.maybeWarmKeys));
    expect(withWarmKeys.length).toBe(1);
    expect(nth(withWarmKeys, 0).maybeWarmKeys).toEqual(Option.some(["acme/app#main", "acme/app#feat-1"]));
  });

  test("graceful shutdown drains first, refuses new assignments, finishes in-flight tasks, then unregisters", async () => {
    const host = await startPoolHost();
    const { sessionToken } = testCredential(Option.some(laptopIdentity));
    const harness = host.clientFor(sessionToken);

    const taskStarted = Deferred.makeUnsafe<boolean>();
    const releaseTask = Deferred.makeUnsafe<boolean>();
    const shutdown = Deferred.makeUnsafe<boolean>();
    const events: Array<string> = [];

    const fiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(shutdown), () => {}),
            execute: function* (task) {
              events.push(`start:${task.taskId}`);
              yield* Deferred.succeed(taskStarted, true);
              yield* Deferred.await(releaseTask);
              events.push(`finish:${task.taskId}`);
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, harness.client),
      ),
    );

    await Effect.runPromise(Effect.sleep(Duration.millis(20)));
    await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "in-flight-1" });
    await Effect.runPromise(Deferred.await(taskStarted));

    // Trigger graceful shutdown while `in-flight-1` is still running.
    await Effect.runPromise(Deferred.succeed(shutdown, true));
    await Effect.runPromise(Effect.sleep(Duration.millis(25)));

    // Worker must already be drained on the server, must NOT have unregistered yet, and a newly enqueued task stays queued.
    expect(harness.stats().drains).toBe(1);
    expect(harness.stats().unregisters).toBe(0);
    const secondEnqueue = await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "after-drain-2" });
    expect(secondEnqueue).toEqual(expect.objectContaining({ status: "queued" }));

    // Allow the in-flight task to complete -> worker completes it and only then unregisters.
    await Effect.runPromise(Deferred.succeed(releaseTask, true));
    const summary = await Effect.runPromise(Fiber.join(fiber));

    expect(events).toEqual(["start:in-flight-1", "finish:in-flight-1"]);
    expect(summary.completed).toBe(1);
    expect(summary.drained).toBe(true);
    expect(summary.unregistered).toBe(true);
    expect(harness.stats().unregisters).toBe(1);
  });

  test("zero 5s polling when idle on the reactive subscription and duplicate snapshot delivery never double-claims", async () => {
    const host = await startPoolHost();
    const { sessionToken } = testCredential(Option.some(laptopIdentity));
    const harness = host.clientFor(sessionToken);

    const shutdown = Deferred.makeUnsafe<boolean>();
    const executed: Array<string> = [];
    const gate = Deferred.makeUnsafe<boolean>();
    const started = Deferred.makeUnsafe<boolean>();

    const fiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(shutdown), () => {}),
            execute: function* (task) {
              executed.push(task.taskId);
              yield* Deferred.succeed(started, true);
              yield* Deferred.await(gate);
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, harness.client),
      ),
    );

    // Stay idle for 120ms: only the single initial subscription snapshot should occur (zero polling).
    await Effect.runPromise(Effect.sleep(Duration.millis(120)));
    expect(harness.stats().subscribeCalls).toBe(1);
    expect(host.assignedQueryCalls()).toBe(1);
    expect(harness.stats().claims).toEqual([]);

    // Enqueue one task and push duplicate subscription updates while it runs -> claimed and executed exactly once.
    await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "once-1" });
    await Effect.runPromise(Deferred.await(started));
    await host.notifyAllSubscribers();
    await host.notifyAllSubscribers();
    await Effect.runPromise(Deferred.succeed(gate, true));
    await Effect.runPromise(Effect.sleep(Duration.millis(20)));

    await Effect.runPromise(Deferred.succeed(shutdown, true));
    const summary = await Effect.runPromise(Fiber.join(fiber));

    expect(summary.completed).toBe(1);
    expect(executed).toEqual(["once-1"]);
    expect(harness.stats().claims.length).toBe(1);
  });

  test("PoolTaskRequeue releases and reassigns a task cleanly to another eligible worker", async () => {
    const host = await startPoolHost();
    const { sessionToken: tokenA } = testCredential(Option.some(laptopIdentity));
    const { sessionToken: tokenB } = testCredential(Option.some(laptopTwoIdentity));
    const harnessA = host.clientFor(tokenA);
    const harnessB = host.clientFor(tokenB);

    const shutdownA = Deferred.makeUnsafe<boolean>();
    const shutdownB = Deferred.makeUnsafe<boolean>();
    const completedOnB = Deferred.makeUnsafe<boolean>();
    const seenByA: Array<string> = [];
    const seenByB: Array<string> = [];

    const fiberA = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(shutdownA), () => {}),
            execute: function* (task) {
              seenByA.push(task.taskId);
              return yield* Effect.fail(new PoolTaskRequeue({ reason: "local GPU busy" }));
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, harnessA.client),
      ),
    );
    await Effect.runPromise(Effect.sleep(Duration.millis(15)));

    const fiberB = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(shutdownB), () => {}),
            execute: function* (task) {
              seenByB.push(task.taskId);
              yield* Deferred.succeed(completedOnB, true);
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, harnessB.client),
      ),
    );
    await Effect.runPromise(Effect.sleep(Duration.millis(15)));

    await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "requeued-1" });
    await Effect.runPromise(Deferred.await(completedOnB));
    await Effect.runPromise(Effect.sleep(Duration.millis(20)));

    await Effect.runPromise(Deferred.succeed(shutdownA, true));
    await Effect.runPromise(Deferred.succeed(shutdownB, true));
    const [summaryA, summaryB] = await Effect.runPromise(Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]));

    expect(seenByA.length + seenByB.length).toBeGreaterThanOrEqual(1);
    expect(seenByB).toEqual(["requeued-1"]);
    expect(summaryB.completed).toBe(1);
    if (seenByA.length > 0) {
      expect(summaryA.failed).toBe(1);
      expect(nth(harnessA.stats().fails, 0).maybeRequeue).toEqual(Option.some(true));
    }
  });

  test("explicit owner/session isolation across personal laptop and launch-bound compute worker with zero POST /worker/token", async () => {
    const host = await startPoolHost();
    // Seed a live compute launch so compute:pool/vm-1 authenticates via launch-bound session without POST /worker/token.
    await host.app.run(async ({ db }) => {
      await db.insert("computeLaunches", {
        worker: "pool/vm-1",
        workflow: "review",
        holder: "workflow:review",
        connection: "c1",
        resource: "machines",
        step: "check",
        state: "running",
        startedAt: Date.now(),
        deadline: Date.now() + 600_000,
      });
    });

    const { sessionToken: laptopToken } = testCredential(Option.some(laptopIdentity));
    const { sessionToken: computeToken } = testCredential(Option.some(computeIdentity));
    const laptopHarness = host.clientFor(laptopToken);
    const computeHarness = host.clientFor(computeToken);

    const laptopShutdown = Deferred.makeUnsafe<boolean>();
    const computeShutdown = Deferred.makeUnsafe<boolean>();
    const laptopDone = Deferred.makeUnsafe<boolean>();
    const computeDone = Deferred.makeUnsafe<boolean>();
    const laptopTasks: Array<string> = [];
    const computeTasks: Array<string> = [];

    const laptopFiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(laptopShutdown), () => {}),
            execute: function* (task) {
              laptopTasks.push(task.taskId);
              yield* Deferred.succeed(laptopDone, true);
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, laptopHarness.client),
      ),
    );
    const computeFiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "cloud-do",
            heartbeatIntervalMs: 60_000,
            shutdown: Effect.map(Deferred.await(computeShutdown), () => {}),
            execute: function* (task) {
              computeTasks.push(task.taskId);
              yield* Deferred.succeed(computeDone, true);
            },
          }),
        ),
        Effect.provideService(WorkerPoolClient, computeHarness.client),
      ),
    );

    await Effect.runPromise(Effect.sleep(Duration.millis(20)));
    await host.enqueue({ runnerGroup: "laptops", workflow: "review", step: "check", taskId: "for-laptop" });
    await host.enqueue({ runnerGroup: "cloud-do", workflow: "review", step: "check", taskId: "for-compute" });

    await Effect.runPromise(Effect.all([Deferred.await(laptopDone), Deferred.await(computeDone)]));
    await Effect.runPromise(Effect.sleep(Duration.millis(20)));
    await Effect.runPromise(Deferred.succeed(laptopShutdown, true));
    await Effect.runPromise(Deferred.succeed(computeShutdown, true));
    const [laptopSummary, computeSummary] = await Effect.runPromise(Effect.all([Fiber.join(laptopFiber), Fiber.join(computeFiber)]));

    expect(laptopSummary.registered.owner).toBe("account:alice");
    expect(computeSummary.registered.owner).toBe("compute:acme");
    expect(laptopTasks).toEqual(["for-laptop"]);
    expect(computeTasks).toEqual(["for-compute"]);

    // Unauthenticated session fails closed on register before starting any loop.
    const { sessionToken: unknownToken } = testCredential(Option.none());
    const unauthHarness = host.clientFor(unknownToken);
    const unauthExit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() =>
          runPoolWorker({
            ...POOL_WORKER_DEFAULTS,
            runnerGroup: "laptops",
            shutdown: Effect.void,
            execute: function* () {},
          }),
        ),
        Effect.provideService(WorkerPoolClient, unauthHarness.client),
      ),
    );
    expect(Exit.isFailure(unauthExit)).toBe(true);

    // Verify ConvexWorkerPoolClient HTTP wire format directly: sends sessionToken, never owner/deviceId, never /worker/token, omits unchanged warmKeys.
    const requests: Array<{ readonly url: string; readonly path: string; readonly args: Readonly<Record<string, unknown>> }> = [];
    answerFetch(async (request) => {
      const parsed = Schema.decodeSync(SentMutation)(await request.text());
      const args = nth(parsed.args, 0);
      requests.push({ url: request.url, path: parsed.path, args });
      if (parsed.path === "workerPool:register") {
        return Response.json({
          status: "success",
          value: {
            owner: "account:alice",
            deviceId: "macbook-1",
            runnerGroup: "laptops",
            state: "online",
            maxConcurrency: 1,
            activeCount: 0,
            heartbeatAt: 1,
            expiresAt: 180_001,
            assignedTaskIds: [],
          },
          logLines: [],
        });
      }
      if (parsed.path === "workerPool:heartbeat") {
        return Response.json({ status: "success", value: { status: "online", heartbeatAt: 2, expiresAt: 180_002 }, logLines: [] });
      }
      return Response.json({ status: "success", value: { status: "unregistered", releasedTasks: 0 }, logLines: [] });
    });

    const http = new ConvexHttpClient("https://org.example", { logger: false });
    const live = new ConvexClient("https://org.example", { disabled: true });
    const wireClient = new ConvexWorkerPoolClient(http, live, workerPoolFunctionsOf("workerPool"), "jive_org_direct_session");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* wireClient.register({
            runnerGroup: "laptops",
            maybeImage: Option.some("ghcr.io/jive-sh/bun:1"),
            maybeSteps: Option.some([{ workflow: "review", step: "check" }]),
            maxConcurrency: 2,
            warmKeys: ["acme/app#main"],
            ttlMs: 180_000,
          });
          yield* wireClient.heartbeat({ maybeTtlMs: Option.some(180_000), maybeWarmKeys: Option.none() });
          yield* wireClient.heartbeat({ maybeTtlMs: Option.some(180_000), maybeWarmKeys: Option.some(["acme/app#main", "acme/app#pr"]) });
        }),
      );
    } finally {
      await live.close();
    }

    expect(requests.some((req) => req.url.includes("/worker/token"))).toBe(false);
    expect(requests.length).toBe(3);
    for (const req of requests) {
      expect(req.args["sessionToken"]).toBe("jive_org_direct_session");
      expect("owner" in req.args).toBe(false);
      expect("deviceId" in req.args).toBe(false);
    }
    expect("warmKeys" in nth(requests, 1).args).toBe(false);
    expect(nth(requests, 2).args["warmKeys"]).toEqual(["acme/app#main", "acme/app#pr"]);
  });

  test("runComputePoolWorker advertises step machine image, runs Workflow.make steps with WorkerRouteFileStore, and shuts down gracefully", async () => {
    const checked = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "checked",
      task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
      endStates: ["done"],
      budgets: { agents: 0, cpu: 2 },
      resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        onMachine: step.code({
          ...Workflow.STEP_DEFAULTS,
          endStates: ["done"],
          maybeMachine: Workflow.machine({
            image: "ghcr.io/jive-sh/bun:1",
            command: ["bun", "run", "worker"],
            cpus: 2,
            memoryGib: 4,
            timeoutSeconds: 300,
            network: { kind: "none" },
            filesystems: [],
          }),
          access: { ...Workflow.NO_ACCESS, resources: ["machines"], services: [FileStore] },
          run: function* (input) {
            const store = yield* FileStore;
            const file = yield* store.write({ name: "out.txt", bytes: new TextEncoder().encode(`v=${input.fields.n}`) });
            return pipe(Workflow.outcome("done"), Workflow.withNote(`saved:${file.ref}`));
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "done" }, to: { end: "done" } },
      ],
    });

    const kept = new Map<string, Uint8Array>();
    const siteServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const maybeAuth = Option.fromNullOr(request.headers.get("authorization"));
        if (url.pathname !== "/worker/files" || !Option.contains(maybeAuth, "Bearer jive_org_compute_pool")) {
          return new Response("", { status: 401 });
        }
        const run = Option.getOrElse(Option.fromNullOr(url.searchParams.get("run")), () => "");
        const name = Option.getOrElse(Option.fromNullOr(url.searchParams.get("name")), () => "");
        const ref = `${run}/${name}`;
        kept.set(ref, new Uint8Array(await request.arrayBuffer()));
        return Response.json({ name, ref });
      },
    });

    const completedStep = Deferred.makeUnsafe<boolean>();
    class PoolStepPlatform extends QuietOrganization {
      readonly notes: Array<Option.Option<string>> = [];
      private readonly queue: Array<TakenStep> = [
        takenFrom({
          run: "run-pool-1",
          workflow: "checked",
          step: "onMachine",
          task: { id: "task-1", fields: { n: 42 }, files: [], notes: [] },
        }),
      ];
      override *takeNext(_input: TakeInput) {
        return Option.fromUndefinedOr(this.queue.shift());
      }
      override *complete(input: CompleteInput) {
        this.notes.push(Option.fromUndefinedOr(input.note));
        yield* Deferred.succeed(completedStep, true);
        return Option.none();
      }
    }

    const platform = new PoolStepPlatform();
    const registeredInputs: Array<PoolRegisterInput> = [];
    let maybePushTasks = Option.none<(tasks: ReadonlyArray<PoolAssignedTask>) => void>();
    const fakePoolClient: IWorkerPoolClient = {
      *register(input) {
        registeredInputs.push(input);
        return {
          owner: "compute:acme",
          deviceId: "compute:pool/vm-1",
          runnerGroup: input.runnerGroup,
          state: "online",
          maxConcurrency: input.maxConcurrency,
          activeCount: 0,
          heartbeatAt: 1,
          expiresAt: 180_001,
          assignedTaskIds: [],
        };
      },
      *heartbeat() {
        return { status: "online", heartbeatAt: 2, expiresAt: 180_002 };
      },
      *drain() {
        return { status: "draining", activeCount: 0 };
      },
      *unregister() {
        return { status: "unregistered", releasedTasks: 0 };
      },
      *subscribeAssignedTasks(input) {
        maybePushTasks = Option.some(input.onTasks);
        input.onTasks([]);
        return Effect.sync(() => {
          maybePushTasks = Option.none();
        });
      },
      *claimTask(input) {
        return {
          status: "claimed",
          poolTaskId: input.poolTaskId,
          taskId: "task-1",
          workflow: "checked",
          step: "onMachine",
          leaseExpiresAt: Date.now() + 120_000,
          maybeAffinityKey: Option.none(),
          maybePayload: Option.none(),
        };
      },
      *completeTask() {
        return { status: "completed", maybeNextAssignedTaskId: Option.none() };
      },
      *failTask() {
        return { status: "failed", maybeNextAssignedTaskId: Option.none() };
      },
    };

    const environment: ComputeWorkerEnvironment = {
      JIVE_ORGANIZATION_URL: "https://unused.convex.cloud",
      JIVE_ORGANIZATION_SITE_URL: siteServer.url.origin,
      JIVE_WORKER_MODULE: "workers",
      JIVE_ORG_SESSION_TOKEN: "jive_org_compute_pool",
      JIVE_WORKER_ID: "compute:pool/vm-1",
      JIVE_WORKFLOW: "checked",
      JIVE_WORKFLOW_MODULE: "checked-package/workflows",
      JIVE_COMPUTE_RESOURCE: "machines",
      JIVE_COMPUTE_STEP: Option.some("onMachine"),
      JIVE_PLATFORM_VERSION: Option.some(PLATFORM_VERSION),
    };

    const shutdown = Deferred.makeUnsafe<boolean>();
    try {
      const fiber = Effect.runFork(
        pipe(
          Effect.gen(() =>
            runComputePoolWorker({
              ...COMPUTE_POOL_WORKER_DEFAULTS,
              environment,
              runnerGroup: "cloud-bun",
              shutdown: Effect.map(Deferred.await(shutdown), () => {}),
              importWorkflowModule: async () => ({ checked }),
            }),
          ),
          Effect.provideService(WorkerPoolClient, fakePoolClient),
          Effect.provideService(WorkflowPlatformClient, platform),
          Effect.provide(FetchHttpClient.layer),
        ),
      );

      await Effect.runPromise(Effect.sleep(Duration.millis(20)));
      expect(Option.isSome(maybePushTasks)).toBe(true);
      if (Option.isSome(maybePushTasks)) {
        maybePushTasks.value([
          {
            poolTaskId: "pt-1",
            taskId: "task-1",
            runnerGroup: "cloud-bun",
            workflow: "checked",
            step: "onMachine",
            status: "assigned",
            maybeAffinityKey: Option.none(),
            maybePayload: Option.none(),
            enqueuedAt: 1,
            assignedAt: 2,
            claimDeadlineAt: 22_000,
            assignmentGeneration: 1,
          },
        ]);
      }

      await Effect.runPromise(Deferred.await(completedStep));
      await Effect.runPromise(Effect.sleep(Duration.millis(20)));
      await Effect.runPromise(Deferred.succeed(shutdown, true));
      const summary = await Effect.runPromise(Fiber.join(fiber));

      expect(nth(registeredInputs, 0).maybeImage).toEqual(Option.some("ghcr.io/jive-sh/bun:1"));
      expect(nth(registeredInputs, 0).maybeSteps).toEqual(Option.some([{ workflow: "checked", step: "onMachine" }]));
      expect(summary.completed).toBe(1);
      expect(summary.drained).toBe(true);
      expect(summary.unregistered).toBe(true);
      expect(platform.notes).toEqual([Option.some("saved:run-pool-1/out.txt")]);
      expect(new TextDecoder().decode(Option.getOrThrow(Option.fromUndefinedOr(kept.get("run-pool-1/out.txt"))))).toBe("v=42");
    } finally {
      await siteServer.stop(true);
    }
  });
});
