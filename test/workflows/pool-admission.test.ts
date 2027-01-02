import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric, type FunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Deferred, Duration, Effect, Fiber, Option, pipe, Schema } from "effect";
import { internal } from "../../component/_generated/api";
import type { ComponentApi } from "../../component/_generated/component";
import componentSchema from "../../component/schema";
import {
  FileStore,
  POOL_ADMISSION_BATCH,
  RUNNER_GROUP_DEFAULTS,
  TaskSchema,
  WORKFLOW_FUNCTIONS_DEFAULTS,
  WORKFLOW_VIEW_DEFAULTS,
  WORKER_POOL_DEFAULTS,
  Workflow,
  bindRunnerGroup,
  bindWorkflowRunnerGroups,
  computeLauncherTables,
  defineRunnerGroup,
  resourceTables,
  runnerGroupLookupOf,
  spendingLimitTables,
  workerPoolFunctions,
  workerTables,
  workflowAdmissionTables,
  workflowFunctions,
  workflowViewFunctions,
  type AuthorizeWorkflowPerson,
  type BoundRunnerGroup,
  type WorkflowConnectorInventory,
} from "../../src";
import { optionalField } from "../../src/optional-field";
import {
  type CompleteInput,
  type IWorkerPoolClient,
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
  PoolUnregisterResult,
  type TakeInput,
  WORKER_DEFAULTS,
  WorkerPoolClient,
  WorkflowPlatformClient,
  workInPool,
} from "../../worker";
import { TakenStep, type FailInput } from "../../worker/platform-client";
import { modules as componentModules } from "../component/modules";
import { workflowOf } from "../components";
import { nth } from "../present";
import { authorizeWorkerFor, sessionOf, testCredential } from "../sessions";
import { QuietOrganization } from "../worker/fakes";
import { PROVIDERS } from "./providers";

const ORGANIZATION = "acme";
const START = Date.parse("2027-01-02T00:00:00Z");

const OWNER_IDENTITY = {
  subject: "owner-1",
  issuer: "https://jive.sh",
  tokenIdentifier: "https://jive.sh|owner-1",
  organization: ORGANIZATION,
  role: "owner",
  kind: "person",
};

const Person = Schema.Struct({
  subject: Schema.String,
  organization: Schema.String,
  kind: Schema.Literal("person"),
  role: Schema.Literals(["owner", "member"]),
});
const decodePerson = Schema.decodeUnknownOption(Person);

const PoolTaskRow = Schema.Struct({
  _id: Schema.String,
  runnerGroup: Schema.String,
  workflow: Schema.String,
  step: Schema.String,
  taskId: Schema.String,
  status: Schema.String,
  affinityKey: Schema.optionalKey(Schema.String),
});

const ScheduledJobRow = Schema.Struct({
  name: Schema.String,
  scheduledTime: Schema.Number,
  state: Schema.Struct({ kind: Schema.String }),
});

const TakenRunId = Schema.Struct({ run: Schema.String });
const TaskStatusState = Schema.Struct({ state: Schema.String });

const authorizePerson: AuthorizeWorkflowPerson = async (_ctx, { ownerOnly, sessionToken }) => {
  const maybePerson = Option.flatMap(sessionOf(sessionToken), decodePerson);
  const allowed = Option.exists(maybePerson, (caller) => caller.organization === ORGANIZATION && (!ownerOnly || caller.role === "owner"));
  return allowed ? { status: "allowed", account: Option.getOrThrow(maybePerson).subject } : { status: "refused", reason: "refused" };
};

const emptyInventory: WorkflowConnectorInventory = {
  findAddress: () => Option.none(),
  findConnection: async () => Option.none(),
  connections: async () => [],
  providing: async () => [],
  findComputeConnection: async () => Option.none(),
  inferenceAvailable: async () => false,
  findModelCapacity: async () => Option.none(),
};

const buildGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "builders",
  compute: "cloud",
  image: "ghcr.io/jive-sh/builder:1",
});

const verifyGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "verifiers",
  compute: "cloud",
  image: "ghcr.io/jive-sh/verifier:1",
});

const agentGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "agents",
  compute: "cloud",
  image: "ghcr.io/jive-sh/agent:1",
});

afterEach(() => {
  setSystemTime();
});

interface PipelineConfig {
  readonly budgets: { readonly agents: number; readonly cpu: number };
  readonly retryDelayMs: number;
  readonly maybeOnBuild: Option.Option<(name: string) => void>;
  readonly maybeOnVerify: Option.Option<(name: string) => void>;
}

const PIPELINE_DEFAULTS: PipelineConfig = {
  budgets: { agents: 0, cpu: 2 },
  retryDelayMs: 30_000,
  maybeOnBuild: Option.none(),
  maybeOnVerify: Option.none(),
};

const makePipelineWorkflow = (config: PipelineConfig = PIPELINE_DEFAULTS) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "pipeline",
    task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String, built: Schema.optionalKey(Schema.Boolean) }) }),
    endStates: ["done", "failed"],
    budgets: config.budgets,
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      build: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["built", "failed"],
        maybeAffinityBranch: Option.some({ repo: "acme/app", branch: "main" }),
        maybeRetries: Option.some({ limit: 3, delayMs: config.retryDelayMs, giveUp: "failed" as const }),
        run: function* ({ fields }) {
          if (Option.isSome(config.maybeOnBuild)) config.maybeOnBuild.value(fields.name);
          return pipe(Workflow.outcome("built"), Workflow.withFields({ ...fields, built: true }));
        },
      }),
      verify: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* ({ fields }) {
          if (Option.isSome(config.maybeOnVerify)) config.maybeOnVerify.value(fields.name);
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "build" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "build", endState: "built" }, to: { step: "verify" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "build", endState: "failed" }, to: { end: "failed" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "verify", endState: "done" }, to: { end: "done" } },
    ],
  });

const makeMixedAgentWorkflow = () => {
  const base = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "mixed",
    task: TaskSchema.make({ fields: Schema.Struct({ item: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 2, cpu: 2 },
    events: {
      arriveAgent: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
      arriveCode: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    },
    steps: (step) => ({
      think: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
      lint: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arriveAgent" }, to: { step: "think" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "arriveCode" }, to: { step: "lint" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "think", endState: "done" }, to: { end: "done" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "lint", endState: "done" }, to: { end: "done" } },
    ],
  });
  return {
    ...base,
    graph: {
      ...base.graph,
      steps: base.graph.steps.map((step) => (step.id === "think" ? { ...step, kind: "agent" as const } : step)),
    },
  };
};

type InspectApi = ComponentApi & {
  readonly inspect: {
    readonly listPoolTasks: FunctionReference<"query", "internal", Record<string, never>, unknown>;
    readonly listScheduled: FunctionReference<"query", "internal", Record<string, never>, unknown>;
    readonly runReleaseRetries: FunctionReference<"mutation", "internal", { workflow: string }, unknown>;
  };
};

const startIntegratedHost = async <
  Workflows extends ReadonlyArray<ReturnType<typeof makePipelineWorkflow> | ReturnType<typeof makeMixedAgentWorkflow>>,
>(input: {
  readonly workflows: Workflows;
  readonly runnerGroupBindings: ReadonlyArray<BoundRunnerGroup>;
  readonly wireWorkerPool: boolean;
}) => {
  const components = componentsGeneric();
  const poolComponent = workflowOf(components, "workerPoolComponent");
  const workflowNames = input.workflows.map((wf) => wf.name);
  const primaryWorkflow = Option.getOrElse(Arr.head(workflowNames), () => "pipeline");

  const wfFunctions = workflowFunctions({
    ...WORKFLOW_FUNCTIONS_DEFAULTS,
    organization: ORGANIZATION,
    workflowNames,
    workflows: input.workflows,
    components,
    workerModelResources: {},
    inventory: emptyInventory,
    otherUses: [],
    boundCalls: PROVIDERS,
    authorizePerson,
    findResourceFunction: async () => ({ status: "refused", reason: "none" }),
    maybeWorkerPoolEnqueue: input.wireWorkerPool ? Option.some(makeFunctionReference<"mutation">("workerPool:enqueueTask")) : Option.none(),
    runnerGroupBindings: input.runnerGroupBindings,
  });

  const viewFunctions = workflowViewFunctions({
    ...WORKFLOW_VIEW_DEFAULTS,
    workflows: input.workflows,
    components,
    authorizePerson,
  });

  const poolFunctions = workerPoolFunctions({
    ...WORKER_POOL_DEFAULTS,
    organization: ORGANIZATION,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor(primaryWorkflow)),
    maybeWorkerWorkflows: Option.some({ work: workflowNames, intake: workflowNames }),
    pool: poolComponent.workerPool,
  });

  const app = convexTest(
    defineSchema({
      ...resourceTables,
      ...computeLauncherTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...workerTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflows.ts": () => Promise.resolve(wfFunctions),
      "./convex/workflowView.ts": () => Promise.resolve(viewFunctions),
      "./convex/workerPool.ts": () => Promise.resolve(poolFunctions),
    },
  );

  const inspectModule = () =>
    Promise.resolve({
      listPoolTasks: queryGeneric({
        args: {},
        handler: (ctx) => ctx.db.query("workerPoolTasks").withIndex("by_creation_time").take(256),
      }),
      listScheduled: queryGeneric({
        args: {},
        handler: (ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256),
      }),
      runReleaseRetries: mutationGeneric({
        args: { workflow: v.string() },
        handler: async (ctx, args) => {
          await ctx.runMutation(internal.worker.releaseRetries, args);
        },
      }),
    });

  const registeredWorkflowComponents = new Map<string, InspectApi>();
  for (const name of workflowNames) {
    const handle = app.registerComponent<InspectApi>(name, componentSchema, {
      ...componentModules,
      "./inspect.ts": inspectModule,
    });
    registeredWorkflowComponents.set(name, handle);
  }
  const poolInspect = app.registerComponent<InspectApi>("workerPoolComponent", componentSchema, {
    ...componentModules,
    "./inspect.ts": inspectModule,
  });

  await app.action(makeFunctionReference<"action">("workflows:register"), {});

  type Subscriber = {
    readonly sessionToken: string;
    readonly maybeRunnerGroup: Option.Option<string>;
    readonly onTasks: (tasks: ReadonlyArray<PoolAssignedTask>) => void;
    readonly onError: (error: PlatformCallFailed) => void;
  };
  const subscribers = new Set<Subscriber>();

  const pushAssignedTo = async (subscriber: Subscriber) => {
    const raw = await app.query(makeFunctionReference<"query">("workerPool:assignedTasks"), {
      sessionToken: subscriber.sessionToken,
      ...(Option.isSome(subscriber.maybeRunnerGroup) ? { runnerGroup: subscriber.maybeRunnerGroup.value } : {}),
    });
    subscriber.onTasks(Schema.decodeUnknownSync(Schema.Array(PoolAssignedTask))(raw));
  };

  const flushAndNotify = async () => {
    await app.finishAllScheduledFunctions(() => {});
    for (const subscriber of [...subscribers]) {
      await pushAssignedTo(subscriber);
    }
  };

  const poolClientFor = (sessionToken: string): IWorkerPoolClient => {
    const call = (name: string, fn: () => Promise<unknown>) =>
      Effect.tryPromise({
        try: fn,
        catch: (cause) => new PlatformCallFailed({ call: name, cause }),
      });
    return {
      *register(args: PoolRegisterInput) {
        const raw = yield* call("workerPool:register", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
            sessionToken,
            runnerGroup: args.runnerGroup,
            ...(Option.isSome(args.maybeImage) ? { image: args.maybeImage.value } : {}),
            ...(Option.isSome(args.maybeSteps) ? { steps: args.maybeSteps.value.map(({ workflow, step }) => ({ workflow, step })) } : {}),
            maxConcurrency: args.maxConcurrency,
            ...(args.warmKeys.length > 0 ? { warmKeys: [...args.warmKeys] } : {}),
            ttlMs: args.ttlMs,
          }),
        );
        yield* call("notify", flushAndNotify);
        return Schema.decodeUnknownSync(PoolRegisterResult)(raw);
      },
      *heartbeat(args: PoolHeartbeatInput) {
        const raw = yield* call("workerPool:heartbeat", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:heartbeat"), {
            sessionToken,
            ...(Option.isSome(args.maybeTtlMs) ? { ttlMs: args.maybeTtlMs.value } : {}),
            ...(Option.isSome(args.maybeWarmKeys) ? { warmKeys: [...args.maybeWarmKeys.value] } : {}),
          }),
        );
        return Schema.decodeUnknownSync(PoolHeartbeatResult)(raw);
      },
      *drain() {
        const raw = yield* call("workerPool:drain", () => app.mutation(makeFunctionReference<"mutation">("workerPool:drain"), { sessionToken }));
        return Schema.decodeUnknownSync(PoolDrainResult)(raw);
      },
      *unregister() {
        const raw = yield* call("workerPool:unregister", () => app.mutation(makeFunctionReference<"mutation">("workerPool:unregister"), { sessionToken }));
        yield* call("notify", flushAndNotify);
        return Schema.decodeUnknownSync(PoolUnregisterResult)(raw);
      },
      *subscribeAssignedTasks(sub) {
        const entry: Subscriber = {
          sessionToken,
          maybeRunnerGroup: sub.maybeRunnerGroup,
          onTasks: sub.onTasks,
          onError: sub.onError,
        };
        subscribers.add(entry);
        yield* call("workerPool:assignedTasks", () => pushAssignedTo(entry));
        return Effect.sync(() => {
          subscribers.delete(entry);
        });
      },
      *claimTask(args: PoolClaimTaskInput) {
        const raw = yield* call("workerPool:claimTask", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:claimTask"), {
            sessionToken,
            poolTaskId: args.poolTaskId,
            ...(Option.isSome(args.maybeLeaseMs) ? { leaseMs: args.maybeLeaseMs.value } : {}),
          }),
        );
        yield* call("notify", flushAndNotify);
        return Schema.decodeUnknownSync(PoolClaimTaskResult)(raw);
      },
      *completeTask(args: PoolCompleteTaskInput) {
        const raw = yield* call("workerPool:completeTask", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:completeTask"), {
            sessionToken,
            poolTaskId: args.poolTaskId,
            ...(Option.isSome(args.maybeWarmKeys) ? { warmKeys: [...args.maybeWarmKeys.value] } : {}),
          }),
        );
        yield* call("notify", flushAndNotify);
        return Schema.decodeUnknownSync(PoolCompleteTaskResult)(raw);
      },
      *failTask(args: PoolFailTaskInput) {
        const raw = yield* call("workerPool:failTask", () =>
          app.mutation(makeFunctionReference<"mutation">("workerPool:failTask"), {
            sessionToken,
            poolTaskId: args.poolTaskId,
            error: args.error,
            ...(Option.isSome(args.maybeRequeue) ? { requeue: args.maybeRequeue.value } : {}),
          }),
        );
        yield* call("notify", flushAndNotify);
        return Schema.decodeUnknownSync(PoolFailTaskResult)(raw);
      },
    };
  };

  class HostPlatformClient extends QuietOrganization {
    constructor(private readonly workerId: string) {
      super();
    }
    override *takeNext(args: TakeInput) {
      const raw = yield* Effect.tryPromise({
        try: () =>
          app.mutation(makeFunctionReference<"mutation">("workflows:take"), {
            worker: this.workerId,
            steps: args.steps.map(({ workflow, step }) => ({ workflow, step })),
            leaseMs: args.leaseMs,
          }),
        catch: (cause) => new PlatformCallFailed({ call: "workflows:take", cause }),
      });
      return Schema.decodeUnknownSync(Schema.OptionFromNullOr(TakenStep))(raw);
    }
    override *complete(args: CompleteInput) {
      yield* Effect.tryPromise({
        try: () =>
          app.mutation(makeFunctionReference<"mutation">("workflows:complete"), {
            workflow: args.workflow,
            run: args.run,
            endState: args.endState,
            ...optionalField("fields", Option.fromUndefinedOr(args.fields)),
            ...optionalField(
              "files",
              Option.map(Option.fromUndefinedOr(args.files), (files) => [...files]),
            ),
            measurements: args.measurements,
            ...optionalField("note", Option.fromUndefinedOr(args.note)),
          }),
        catch: (cause) => new PlatformCallFailed({ call: "workflows:complete", cause }),
      });
      yield* Effect.tryPromise({
        try: flushAndNotify,
        catch: (cause) => new PlatformCallFailed({ call: "flushAndNotify", cause }),
      });
      return Option.none();
    }
    override *fail(args: FailInput) {
      yield* Effect.tryPromise({
        try: () =>
          app.mutation(makeFunctionReference<"mutation">("workflows:fail"), {
            workflow: args.workflow,
            run: args.run,
            error: args.error,
            measurements: args.measurements,
          }),
        catch: (cause) => new PlatformCallFailed({ call: "workflows:fail", cause }),
      });
      yield* Effect.tryPromise({
        try: flushAndNotify,
        catch: (cause) => new PlatformCallFailed({ call: "flushAndNotify", cause }),
      });
    }
  }

  const allPoolTasks = async () => Schema.decodeUnknownSync(Schema.Array(PoolTaskRow))(await app.query(poolInspect.inspect.listPoolTasks, {}));

  const workflowComponentOf = (name: string) =>
    Option.getOrThrowWith(Option.fromUndefinedOr(registeredWorkflowComponents.get(name)), () => new Error(`missing component ${name}`));

  const scheduledJobsOf = async (workflow: string) =>
    Schema.decodeUnknownSync(Schema.Array(ScheduledJobRow))(await app.query(workflowComponentOf(workflow).inspect.listScheduled, {}));

  const runReleaseRetriesFor = async (workflow: string) => {
    await app.mutation(workflowComponentOf(workflow).inspect.runReleaseRetries, { workflow });
  };

  const ownerToken = testCredential(Option.some(OWNER_IDENTITY)).sessionToken;

  return {
    app,
    flushAndNotify,
    poolClientFor,
    platformClientFor: (workerId: string) => new HostPlatformClient(workerId),
    allPoolTasks,
    scheduledJobsOf,
    runReleaseRetriesFor,
    ownerToken,
  };
};

describe("engine-to-pool admission (Part 1c)", () => {
  test("runnerGroupLookupOf rejects conflicting bindings and deduplicates identical ones", () => {
    const b1 = bindRunnerGroup({ workflow: "pipeline", step: "build", stepImage: "ghcr.io/jive-sh/builder:1", runnerGroup: buildGroup });
    const lookup = runnerGroupLookupOf([b1, b1]);
    expect(lookup.findRunnerGroup("pipeline", "build")).toEqual(Option.some("builders"));
    expect(lookup.findRunnerGroup("pipeline", "verify")).toEqual(Option.none());

    const conflicting = bindRunnerGroup({
      workflow: "pipeline",
      step: "build",
      stepImage: "ghcr.io/jive-sh/verifier:1",
      runnerGroup: verifyGroup,
    });
    expect(() => runnerGroupLookupOf([b1, conflicting])).toThrow(/Conflicting runner group bindings/);
  });

  test("full round trip: createTask -> auto pool admission with affinityKey -> reactive workInPool -> step2 auto admission -> workflow completion", async () => {
    setSystemTime(new Date(START));
    const trace: Array<string> = [];
    const pipeline = makePipelineWorkflow({
      ...PIPELINE_DEFAULTS,
      maybeOnBuild: Option.some((name) => {
        trace.push(`build:${name}`);
      }),
      maybeOnVerify: Option.some((name) => {
        trace.push(`verify:${name}`);
      }),
    });
    const bindings = bindWorkflowRunnerGroups({
      workflow: "pipeline",
      steps: {
        build: { image: "ghcr.io/jive-sh/builder:1" },
        verify: { image: "ghcr.io/jive-sh/verifier:1" },
      } as const,
      bindings: {
        build: buildGroup,
        verify: verifyGroup,
      },
    });

    const host = await startIntegratedHost({
      workflows: [pipeline],
      runnerGroupBindings: bindings,
      wireWorkerPool: true,
    });

    const builderToken = testCredential(
      Option.some({
        issuer: "https://api.jive.sh",
        subject: "alice",
        organization: ORGANIZATION,
        purpose: "work",
        device: "builder-1",
        deviceName: "Builder 1",
        workflows: ["pipeline"],
      }),
    ).sessionToken;
    const verifierToken = testCredential(
      Option.some({
        issuer: "https://api.jive.sh",
        subject: "bob",
        organization: ORGANIZATION,
        purpose: "work",
        device: "verifier-1",
        deviceName: "Verifier 1",
        workflows: ["pipeline"],
      }),
    ).sessionToken;

    const shutdownBuilder = Deferred.makeUnsafe<boolean>();
    const shutdownVerifier = Deferred.makeUnsafe<boolean>();
    const noopFileStore: FileStore.IFileStore = {
      *write(file) {
        return { name: file.name, ref: `mem/${file.name}` };
      },
      *read() {
        return new Uint8Array();
      },
    };

    const builderFiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          workInPool({
            runnerGroup: "builders",
            maybeImage: Option.none(),
            maxConcurrency: 1,
            heartbeatIntervalMs: 60_000,
            heartbeatTtlMs: 180_000,
            maybeLeaseMs: Option.none(),
            worker: {
              ...WORKER_DEFAULTS,
              worker: "builder-1",
              leaseMs: 60_000,
              workflows: [pipeline],
              maybeSteps: Option.some([{ workflow: "pipeline", step: "build" }]),
            },
            shutdown: Effect.map(Deferred.await(shutdownBuilder), () => {}),
          }),
        ),
        Effect.provideService(WorkerPoolClient, host.poolClientFor(builderToken)),
        Effect.provideService(WorkflowPlatformClient, host.platformClientFor("builder-1")),
        Effect.provideService(FileStore.FileStore, noopFileStore),
      ),
    );

    const verifierFiber = Effect.runFork(
      pipe(
        Effect.gen(() =>
          workInPool({
            runnerGroup: "verifiers",
            maybeImage: Option.none(),
            maxConcurrency: 1,
            heartbeatIntervalMs: 60_000,
            heartbeatTtlMs: 180_000,
            maybeLeaseMs: Option.none(),
            worker: {
              ...WORKER_DEFAULTS,
              worker: "verifier-1",
              leaseMs: 60_000,
              workflows: [pipeline],
              maybeSteps: Option.some([{ workflow: "pipeline", step: "verify" }]),
            },
            shutdown: Effect.map(Deferred.await(shutdownVerifier), () => {}),
          }),
        ),
        Effect.provideService(WorkerPoolClient, host.poolClientFor(verifierToken)),
        Effect.provideService(WorkflowPlatformClient, host.platformClientFor("verifier-1")),
        Effect.provideService(FileStore.FileStore, noopFileStore),
      ),
    );

    await Effect.runPromise(Effect.sleep(Duration.millis(25)));

    // Create task with task-level affinityBranch override; step 1 is auto-admitted -> builder runs -> step 2 auto-admitted -> verifier runs -> done!
    const taskId = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: "release-1" },
        affinityBranch: { repo: "acme/app", branch: "feat/pool" },
      }),
    );
    await host.flushAndNotify();

    // Wait for both steps to complete through the reactive pool workers.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const status: unknown = await host.app.query(makeFunctionReference<"query">("workflows:taskStatus"), { workflow: "pipeline", task: taskId });
      const maybeStatus = Schema.decodeUnknownOption(TaskStatusState)(status);
      if (Option.exists(maybeStatus, ({ state }) => state === "ended")) break;
      await Effect.runPromise(Effect.sleep(Duration.millis(15)));
    }

    await Effect.runPromise(Deferred.succeed(shutdownBuilder, true));
    await Effect.runPromise(Deferred.succeed(shutdownVerifier, true));
    const [builderSummary, verifierSummary] = await Effect.runPromise(Effect.all([Fiber.join(builderFiber), Fiber.join(verifierFiber)]));

    expect(trace).toEqual(["build:release-1", "verify:release-1"]);
    expect(builderSummary.completed).toBe(1);
    expect(verifierSummary.completed).toBe(1);

    const finalStatus = await host.app.query(makeFunctionReference<"query">("workflows:taskStatus"), { workflow: "pipeline", task: taskId });
    expect(finalStatus).toMatchObject({ state: "ended", endedAs: "done", fields: { name: "release-1", built: true } });

    // Verify pool tasks carried expected runner groups and preserved affinityKey from affinityBranch.
    const poolTasks = await host.allPoolTasks();
    expect(poolTasks).toHaveLength(2);
    expect(nth(poolTasks, 0)).toMatchObject({
      runnerGroup: "builders",
      workflow: "pipeline",
      step: "build",
      taskId,
      affinityKey: "acme/app#feat/pool",
      status: "completed",
    });
    expect(nth(poolTasks, 1)).toMatchObject({
      runnerGroup: "verifiers",
      workflow: "pipeline",
      step: "verify",
      taskId,
      affinityKey: "acme/app#feat/pool",
      status: "completed",
    });
  });

  test("paused workflow blocks pool admission until unpaused, then admits waiting tasks in bounded batches", async () => {
    setSystemTime(new Date(START));
    const pipeline = makePipelineWorkflow({ ...PIPELINE_DEFAULTS, budgets: { agents: 0, cpu: POOL_ADMISSION_BATCH + 4 } });
    const bindings = [bindRunnerGroup({ workflow: "pipeline", step: "build", stepImage: "ghcr.io/jive-sh/builder:1", runnerGroup: buildGroup })];

    const host = await startIntegratedHost({
      workflows: [pipeline],
      runnerGroupBindings: bindings,
      wireWorkerPool: true,
    });

    // Pause organization workflows before creating tasks.
    await host.app.mutation(makeFunctionReference<"mutation">("workflowView:setWorkflowPause"), {
      paused: true,
      sessionToken: host.ownerToken,
    });

    const total = POOL_ADMISSION_BATCH + 4;
    for (let i = 0; i < total; i += 1) {
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: `item-${i}` },
      });
    }
    await host.flushAndNotify();

    // Zero tasks enqueued into workerPool while paused.
    expect(await host.allPoolTasks()).toHaveLength(0);

    // Unpause -> bounded batches (16 + 4 = 20) admit every waiting eligible task cleanly!
    await host.app.mutation(makeFunctionReference<"mutation">("workflowView:setWorkflowPause"), {
      paused: false,
      sessionToken: host.ownerToken,
    });
    await host.flushAndNotify();

    const poolTasks = await host.allPoolTasks();
    expect(poolTasks).toHaveLength(total);
    expect(new Set(poolTasks.map((t) => t.taskId)).size).toBe(total);
    expect(poolTasks.every((t) => Option.contains(Option.fromUndefinedOr(t.affinityKey), "acme/app#main"))).toBe(true);
  });

  test("spending hold blocks bound agent steps while permitting code steps, and admits agent tasks once cleared via setSpendingLimit or recordSpendingReading", async () => {
    setSystemTime(new Date(START));
    const mixed = makeMixedAgentWorkflow();
    const bindings = [
      bindRunnerGroup({ workflow: "mixed", step: "think", stepImage: "ghcr.io/jive-sh/agent:1", runnerGroup: agentGroup }),
      bindRunnerGroup({ workflow: "mixed", step: "lint", stepImage: "ghcr.io/jive-sh/builder:1", runnerGroup: buildGroup }),
    ];

    const host = await startIntegratedHost({
      workflows: [mixed],
      runnerGroupBindings: bindings,
      wireWorkerPool: true,
    });

    // Establish spending hold: limit $10, reading $15 -> holds = true.
    await host.app.mutation(makeFunctionReference<"mutation">("workflowView:setSpendingLimit"), {
      limit: 10,
      sessionToken: host.ownerToken,
    });
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:recordSpendingReading"), {
      read: { kind: "read", reading: { used: 15, readAt: START, resetsAt: START + 86_400_000 } },
    });

    const agentTask1 = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "mixed",
        event: "arriveAgent",
        fields: { item: "agent-1" },
      }),
    );
    const codeTask = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "mixed",
        event: "arriveCode",
        fields: { item: "code-1" },
      }),
    );
    await host.flushAndNotify();

    // Code step WAS admitted, agent step was NOT admitted while spending hold is active!
    const whileHeld = await host.allPoolTasks();
    expect(whileHeld.map((t) => ({ step: t.step, taskId: t.taskId }))).toEqual([{ step: "lint", taskId: codeTask }]);

    // Clear hold via setSpendingLimit (raising limit to $20) -> agentTask1 is admitted automatically!
    await host.app.mutation(makeFunctionReference<"mutation">("workflowView:setSpendingLimit"), {
      limit: 20,
      sessionToken: host.ownerToken,
    });
    await host.flushAndNotify();

    const afterLimitRaised = await host.allPoolTasks();
    expect(afterLimitRaised.map((t) => ({ step: t.step, taskId: t.taskId }))).toEqual([
      { step: "lint", taskId: codeTask },
      { step: "think", taskId: agentTask1 },
    ]);

    // Trigger hold again ($25 used > $20 limit), create agentTask2, then clear via recordSpendingReading ($5 used <= $20 limit).
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:recordSpendingReading"), {
      read: { kind: "read", reading: { used: 25, readAt: START + 1_000, resetsAt: START + 86_400_000 } },
    });
    const agentTask2 = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "mixed",
        event: "arriveAgent",
        fields: { item: "agent-2" },
      }),
    );
    await host.flushAndNotify();
    expect((await host.allPoolTasks()).some((t) => t.taskId === agentTask2)).toBe(false);

    await host.app.mutation(makeFunctionReference<"mutation">("workflows:recordSpendingReading"), {
      read: { kind: "read", reading: { used: 5, readAt: START + 2_000, resetsAt: START + 86_400_000 } },
    });
    await host.flushAndNotify();
    expect((await host.allPoolTasks()).some((t) => t.taskId === agentTask2 && t.step === "think" && t.runnerGroup === "agents")).toBe(true);
  });

  test("budget enforcement caps admitted tasks to available budget room and admits queued tasks when budget increases", async () => {
    setSystemTime(new Date(START));
    const pipeline = makePipelineWorkflow({ ...PIPELINE_DEFAULTS, budgets: { agents: 0, cpu: 1 } });
    const bindings = [bindRunnerGroup({ workflow: "pipeline", step: "build", stepImage: "ghcr.io/jive-sh/builder:1", runnerGroup: buildGroup })];

    const host = await startIntegratedHost({
      workflows: [pipeline],
      runnerGroupBindings: bindings,
      wireWorkerPool: true,
    });

    const t1 = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: "first" },
      }),
    );
    setSystemTime(new Date(START + 10));
    const t2 = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: "second" },
      }),
    );
    await host.flushAndNotify();

    // Budget cpu = 1 -> only oldest task t1 is admitted; t2 stays in the engine queue!
    expect((await host.allPoolTasks()).map((t) => t.taskId)).toEqual([t1]);

    // Raise budget to 2 -> t2 is admitted immediately!
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:setBudgets"), {
      workflow: "pipeline",
      budgets: { agents: 0, cpu: 2 },
    });
    await host.flushAndNotify();
    expect((await host.allPoolTasks()).map((t) => t.taskId)).toEqual([t1, t2]);
  });

  test("delayed retry (notBefore in future) schedules retry wakeup, is NOT enqueued early, and IS admitted once ready", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const pipeline = makePipelineWorkflow({ ...PIPELINE_DEFAULTS, retryDelayMs: 30_000 });
    const bindings = [bindRunnerGroup({ workflow: "pipeline", step: "build", stepImage: "ghcr.io/jive-sh/builder:1", runnerGroup: buildGroup })];

    const host = await startIntegratedHost({
      workflows: [pipeline],
      runnerGroupBindings: bindings,
      wireWorkerPool: true,
    });

    const workerToken = testCredential(
      Option.some({
        issuer: "https://api.jive.sh",
        subject: "alice",
        organization: ORGANIZATION,
        purpose: "work",
        device: "builder-retry",
        deviceName: "Builder Retry",
        workflows: ["pipeline"],
      }),
    ).sessionToken;

    await host.app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
      sessionToken: workerToken,
      runnerGroup: "builders",
    });

    const taskId = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: "flaky" },
      }),
    );
    await host.flushAndNotify();

    const initialPoolTasks = await host.allPoolTasks();
    expect(initialPoolTasks).toHaveLength(1);
    const firstPoolTask = nth(initialPoolTasks, 0);
    expect(firstPoolTask.status).toBe("assigned");

    // Claim pool task, take engine run, fail both engine run (30s retry delay) and pool task.
    await host.app.mutation(makeFunctionReference<"mutation">("workerPool:claimTask"), {
      sessionToken: workerToken,
      poolTaskId: firstPoolTask._id,
    });
    const taken = Schema.decodeUnknownSync(TakenRunId)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:take"), {
        worker: "builder-retry",
        steps: [{ workflow: "pipeline", step: "build" }],
        leaseMs: 60_000,
      }),
    );
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:fail"), {
      workflow: "pipeline",
      run: taken.run,
      error: "boom",
    });
    await host.app.mutation(makeFunctionReference<"mutation">("workerPool:failTask"), {
      sessionToken: workerToken,
      poolTaskId: firstPoolTask._id,
      error: "boom",
    });

    // Verify retry wakeup was scheduled at notBefore = now + 30_000.
    const scheduled = await host.scheduledJobsOf("pipeline");
    const retryJobs = scheduled.filter((job) => job.name.includes("releaseRetries"));
    expect(retryJobs.length).toBeGreaterThanOrEqual(1);
    expect(nth(retryJobs, retryJobs.length - 1).scheduledTime).toBeGreaterThanOrEqual(now + 30_000);

    // Advance only 10s (< 30s delay) and invoke admitPoolWork directly -> MUST NOT enqueue early!
    now += 10_000;
    setSystemTime(new Date(now));
    const early = await host.app.mutation(makeFunctionReference<"mutation">("workflows:admitPoolWork"), { workflow: "pipeline" });
    expect(early).toEqual({ admitted: 0, more: false });
    expect(await host.allPoolTasks()).toHaveLength(1);

    // Advance past 30s delay and trigger the scheduled releaseRetries wakeup -> releaseRetries -> advance -> admitPoolWork!
    now += 25_000;
    setSystemTime(new Date(now));
    await host.runReleaseRetriesFor("pipeline");
    await host.flushAndNotify();

    const afterRetry = await host.allPoolTasks();
    expect(afterRetry).toHaveLength(2);
    expect(nth(afterRetry, 1)).toMatchObject({
      runnerGroup: "builders",
      workflow: "pipeline",
      step: "build",
      taskId,
      status: "assigned",
    });
  });

  test("moveTaskTo admits moved task into bound runner group and duplicate admission checks create zero duplicates", async () => {
    setSystemTime(new Date(START));
    const pipeline = makePipelineWorkflow();
    const bindings = [bindRunnerGroup({ workflow: "pipeline", step: "verify", stepImage: "ghcr.io/jive-sh/verifier:1", runnerGroup: verifyGroup })];

    const host = await startIntegratedHost({
      workflows: [pipeline],
      runnerGroupBindings: bindings,
      wireWorkerPool: true,
    });

    // `build` is unbound -> creating a task produces 0 pool tasks.
    const taskId = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: "moved-item" },
      }),
    );
    await host.flushAndNotify();
    expect(await host.allPoolTasks()).toHaveLength(0);

    // Operator moves task to bound `verify` step -> admitted into `verifiers` pool!
    const moveResult = await host.app.mutation(makeFunctionReference<"mutation">("workflowView:moveTaskTo"), {
      workflow: "pipeline",
      task: taskId,
      step: "verify",
      sessionToken: host.ownerToken,
    });
    expect(moveResult).toEqual({ status: "moved", step: "verify" });
    await host.flushAndNotify();

    expect((await host.allPoolTasks()).map((t) => ({ runnerGroup: t.runnerGroup, step: t.step, taskId: t.taskId }))).toEqual([
      { runnerGroup: "verifiers", step: "verify", taskId },
    ]);

    // Repeated admission calls are strictly idempotent: still exactly 1 pool task row.
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:admitPoolWork"), { workflow: "pipeline" });
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:admitPoolWork"), { workflow: "pipeline" });
    expect(await host.allPoolTasks()).toHaveLength(1);
  });

  test("default maybeWorkerPoolEnqueue Option.none() emits zero pool tasks and keeps classic take/complete unchanged", async () => {
    setSystemTime(new Date(START));
    const pipeline = makePipelineWorkflow();
    const bindings = [bindRunnerGroup({ workflow: "pipeline", step: "build", stepImage: "ghcr.io/jive-sh/builder:1", runnerGroup: buildGroup })];

    const host = await startIntegratedHost({
      workflows: [pipeline],
      runnerGroupBindings: bindings,
      wireWorkerPool: false,
    });

    const taskId = Schema.decodeUnknownSync(Schema.String)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), {
        workflow: "pipeline",
        fields: { name: "classic" },
      }),
    );
    await host.flushAndNotify();
    expect(await host.allPoolTasks()).toHaveLength(0);

    const taken = Schema.decodeUnknownSync(TakenRunId)(
      await host.app.mutation(makeFunctionReference<"mutation">("workflows:take"), {
        worker: "classic-worker",
        steps: [{ workflow: "pipeline", step: "build" }],
        leaseMs: 60_000,
      }),
    );
    await host.app.mutation(makeFunctionReference<"mutation">("workflows:complete"), {
      workflow: "pipeline",
      run: taken.run,
      endState: "built",
      fields: { name: "classic", built: true },
    });
    await host.flushAndNotify();
    expect(await host.allPoolTasks()).toHaveLength(0);
    expect(await host.app.query(makeFunctionReference<"query">("workflows:taskStatus"), { workflow: "pipeline", task: taskId })).toEqual({
      state: "queued",
      step: "verify",
    });
  });
});
