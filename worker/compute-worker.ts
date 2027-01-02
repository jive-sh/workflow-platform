/**
 * A COMPUTE WORKER: the process a compute connector's machine runs for one workflow of an organization. The organization's
 * server runs the platform launcher with everything this needs in its
 * environment, and this takes that workflow's tasks for the steps on the machine's compute resource until none is left,
 * then exits, so the machine is removed; for a workflow that keeps its machines warm (`keepWarm`), it waits for more as
 * `workWhileWarm` says. It calls the organization's worker functions with the worker's synced session, which
 * names only this worker and this workflow, keeps each run's files through the organization's worker file routes, and
 * sends each run's `Resources` calls to the organization's `resourceCall`, which passes them to the connector the
 * resource is bound to. What the machine itself holds (a toolchain on its image) is the step's to use directly.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Cause, Clock, Data, Duration, Effect, Exit, Option, pipe, Predicate, Record, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { FileStore, FileStoreError, type IFileStore } from "../src/definition/file-store";
import type { AnyWorkflow } from "../src/definition/workflow";
import { gitMirrorMountOf } from "../src/compute/git-mirrors";
import { WARM_RETAKE_AFTER_MS } from "../src/compute/machine";
import { PLATFORM_VERSION } from "../src/platform-version";
import { computeResourcesOf, warmKeepingOf } from "../src/graph";
import { DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_TTL_MS } from "../src/worker-pool/validators";
import { CLOSED_PROCESS_DEFAULTS, closeToOtherProcesses } from "./closed-process";
import { createGitMirrorWorkspace, GIT_MIRROR_WORKSPACE_DEFAULTS, type GitMirrorWorkspace } from "./git-workspace";
import { ConvexWorkflowPlatformClient, PlatformCallFailed, type TakenStep, WorkflowPlatformClient } from "./platform-client";
import { organizationWorkerPoolClient, WorkerPoolClient } from "./pool-client";
import { type PoolWorkerSummary, workInPool } from "./pool-worker";
import { readSessionDescriptor } from "./session-descriptor";
import { SessionDeadline, startSessionWatchdog } from "./session-watchdog";
import { type IMachineLaunch, isSameAnswer, logRun, MachineLaunch, type MachineSession, WaitingAnswer, workWhileWarm } from "./warm-machine";
import { WORKER_DEFAULTS, workUntilIdle } from "./worker";

/** What the launcher puts in the machine's environment, checked before anything else runs. */
export const ComputeWorkerEnvironment = Schema.Struct({
  /** The organization's Convex address (`https://<deployment>.convex.cloud`), where its worker functions are. */
  JIVE_ORGANIZATION_URL: Schema.String,
  /** The organization's HTTP address (`https://<deployment>.convex.site`), where its worker file routes are. */
  JIVE_ORGANIZATION_SITE_URL: Schema.String,
  /** The app module exporting the organization's worker functions (`workerFunctions`), such as `workers`. */
  JIVE_WORKER_MODULE: Schema.String,
  /** This worker's session token, restricted to this worker and this workflow only. */
  JIVE_ORG_SESSION_TOKEN: Schema.String,
  /** This worker's id, recorded on every run it takes. */
  JIVE_WORKER_ID: Schema.String,
  /** The workflow this worker serves, and the module that exports its definition. */
  JIVE_WORKFLOW: Schema.String,
  JIVE_WORKFLOW_MODULE: Schema.String,
  /** The compute resource of the workflow whose steps this machine runs. */
  JIVE_COMPUTE_RESOURCE: Schema.String,
  /** The one step this machine was started for. None on a machine of a resource whose steps name no machine. */
  JIVE_COMPUTE_STEP: Schema.OptionFromOptionalKey(Schema.String),
  /** The platform version the organization's server runs, which this worker must run too. None from a server before 6.3.0. */
  JIVE_PLATFORM_VERSION: Schema.OptionFromOptionalKey(Schema.String),
});

/** What the launcher adds to a warm machine's environment, both or neither. */
export const WarmMachineEnvironment = Schema.Struct({
  /** The app module of the launcher that started the machine, whose `renew` and `waiting` it calls. */
  JIVE_LAUNCHER_MODULE: Schema.OptionFromOptionalKey(Schema.String),
  /** When its first session ends, in milliseconds since the epoch, unless it renews it. */
  JIVE_SESSION_EXPIRES_AT: Schema.OptionFromOptionalKey(Schema.NumberFromString),
});

/** What the launcher or CLI adds when a compute machine runs in first-party reactive worker pool mode. */
export const PoolMachineEnvironment = Schema.Struct({
  /** The organization module exporting `workerPoolFunctions`, such as `workerPool`. */
  JIVE_WORKER_POOL_MODULE: Schema.OptionFromOptionalKey(Schema.String),
  /** The organization-declared runner group name this machine registers under. */
  JIVE_RUNNER_GROUP: Schema.OptionFromOptionalKey(Schema.String),
  /** Optional max concurrent tasks for this pool worker (defaults to 1). */
  JIVE_RUNNER_GROUP_MAX_CONCURRENCY: Schema.OptionFromOptionalKey(Schema.NumberFromString),
});
export type PoolMachineEnvironment = typeof PoolMachineEnvironment.Type;
export type ComputeWorkerEnvironment = typeof ComputeWorkerEnvironment.Type;

export class ComputeWorkerMisconfigured extends Data.TaggedError("ComputeWorkerMisconfigured")<{ readonly reason: string }> {
  override get message() {
    return `this compute worker can't start: ${this.reason}`;
  }
}

/** How long a taken task stays this worker's without a heartbeat; heartbeats go every third of it. */
const LEASE_MS = 2 * 60_000;

const isWorkflowDefinition = (value: unknown): value is AnyWorkflow =>
  Predicate.isObject(value) && "name" in value && "graph" in value && "runnableSteps" in value;

interface NamedWorkflow {
  readonly exports: Readonly<Record<string, unknown>>;
  readonly workflow: string;
}
/** The definition named `workflow` among a module's exports, whatever each export is called. */
export const findWorkflow = (input: NamedWorkflow): Option.Option<AnyWorkflow<never>> =>
  Arr.findFirst(Object.values(input.exports), (value): value is AnyWorkflow<never> => isWorkflowDefinition(value) && value.name === input.workflow);

/**
 * The steps of `workflow` on its compute resource `resource`, as `workUntilIdle` takes them: the one step a machine of
 * its own was started for, or else every step that names no machine.
 */
export const computeStepsOf = (input: { readonly workflow: AnyWorkflow; readonly resource: string; readonly maybeStep: Option.Option<string> }) => {
  const { name, graph, runnableSteps } = input.workflow;
  const maybeResource = Arr.findFirst(computeResourcesOf(graph), (one) => one.resource === input.resource);
  const steps = Option.match(maybeResource, { onNone: () => [], onSome: (resource) => resource.steps });
  const namesMachine = (step: string) => Option.isSome(Option.flatMap(Record.get(runnableSteps, step), (one) => one.maybeMachine));
  const isTaken = Option.match(input.maybeStep, { onNone: () => (step: string) => !namesMachine(step), onSome: (own) => (step: string) => step === own });
  return steps.filter(isTaken).map((step) => ({ workflow: name, step }));
};

/** Where a compute machine makes each task's checkout: its own disk, never a mounted volume. */
export const COMPUTE_CHECKOUTS_ROOT = join(tmpdir(), "jive-checkouts");

/**
 * The git mirror workspace of a machine started for one step whose machine keeps git mirrors (`gitMirrors`), on that
 * mount's path and read-only when the mount is; none for any other machine, which works as before 6.8.0. Its runs fetch
 * only a repository bound to their step, from where its git-host connector says it is (`gitCheckoutOf`), never by name.
 */
export const gitWorkspaceOf = (input: { readonly workflow: AnyWorkflow; readonly maybeStep: Option.Option<string> }): Option.Option<GitMirrorWorkspace> =>
  pipe(
    Option.flatMap(input.maybeStep, (step) => Record.get(input.workflow.runnableSteps, step)),
    Option.flatMap((step) => step.maybeMachine),
    Option.flatMap(gitMirrorMountOf),
    Option.map((mount) =>
      createGitMirrorWorkspace({
        ...GIT_MIRROR_WORKSPACE_DEFAULTS,
        mirrorsRoot: mount.path,
        worktreesRoot: COMPUTE_CHECKOUTS_ROOT,
        maybeReadOnly: Option.some(mount.readOnly),
        resolveRemoteUrl: (repo) => {
          throw new Error(`a compute worker fetches ${repo} only through its step's bound git-host repository resource, never by name`);
        },
      }),
    ),
  );

const Receipt = Schema.Struct({ name: Schema.String, ref: Schema.String });

/** One run's files, kept by the organization's worker file routes, which check that the run is this worker's. */
export class WorkerRouteFileStore implements IFileStore {
  constructor(
    private readonly http: HttpClient.HttpClient,
    private readonly site: string,
    private readonly token: string,
    private readonly run: string,
  ) {}

  private request(request: HttpClientRequest.HttpClientRequest) {
    return pipe(
      request,
      HttpClientRequest.bearerToken(this.token),
      this.http.execute,
      Effect.flatMap((response) => (response.status === 200 ? Effect.succeed(response) : Effect.fail(`HTTP ${response.status}`))),
    );
  }

  *write(input: { readonly name: string; readonly bytes: Uint8Array }) {
    return yield* pipe(
      HttpClientRequest.post(`${this.site}/worker/files`),
      HttpClientRequest.setUrlParams({ run: this.run, name: input.name }),
      HttpClientRequest.bodyUint8Array(input.bytes),
      (request) => this.request(request),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(Receipt)),
      Effect.mapError((cause) => new FileStoreError({ file: input.name, cause })),
    );
  }

  *read(file: { readonly name: string; readonly ref: string }) {
    const bytes = yield* pipe(
      HttpClientRequest.get(`${this.site}/worker/files`),
      HttpClientRequest.setUrlParams({ run: this.run, ref: file.ref }),
      (request) => this.request(request),
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.mapError((cause) => new FileStoreError({ file: file.name, cause })),
    );
    return new Uint8Array(bytes);
  }
}

/** A file store for a worker given no run: every run brings its own (`WorkerRouteFileStore`), so this is never asked. */
const noSharedFileStore: IFileStore = {
  *write(input) {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "a compute worker keeps files only per run" }));
  },
  *read(file) {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "a compute worker keeps files only per run" }));
  },
};

/** The organization's worker functions, called with the worker's synced session. */
export const organizationWorkerPlatform = (env: ComputeWorkerEnvironment): ConvexWorkflowPlatformClient => {
  const convex = new ConvexHttpClient(env.JIVE_ORGANIZATION_URL, { logger: false });
  const functionOf = <Kind extends "mutation" | "query" | "action">(name: string) => makeFunctionReference<Kind>(`${env.JIVE_WORKER_MODULE}:${name}`);
  return new ConvexWorkflowPlatformClient(
    convex,
    {
      take: functionOf<"mutation">("take"),
      complete: functionOf<"mutation">("complete"),
      fail: functionOf<"mutation">("fail"),
      heartbeat: functionOf<"mutation">("heartbeat"),
      findTasks: functionOf<"query">("findTasks"),
      maybeBudgets: Option.some(functionOf<"query">("budgets")),
      maybeComments: Option.some({
        get: functionOf<"query">("commentGet"),
        react: functionOf<"mutation">("commentReact"),
        reply: functionOf<"mutation">("commentReply"),
        edit: functionOf<"mutation">("commentEdit"),
      }),
      maybeResourceCall: Option.some(functionOf<"action">("resourceCall")),
      maybeClaimKey: Option.some(functionOf<"mutation">("claimKey")),
    },
    { sessionToken: env.JIVE_ORG_SESSION_TOKEN },
  );
};

/** What the launcher's `renew` answers a warm machine. */
export const RenewAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("renewed"), sessionToken: Schema.String, expiresAt: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);
const decodeRenewAnswer = Schema.decodeUnknownEffect(RenewAnswer);
const decodeWaitingAnswer = Schema.decodeUnknownOption(WaitingAnswer);

/**
 * The launcher that started a warm machine, in the organization's deployment: `renew` over HTTP, and `waiting` as a live
 * query over Convex's WebSocket client, so a waiting machine is told of a change instead of asking on a timer.
 */
export const organizationMachineLaunch = (env: ComputeWorkerEnvironment & { readonly launcherModule: string; readonly expiresAt: number }): IMachineLaunch => {
  const http = new ConvexHttpClient(env.JIVE_ORGANIZATION_URL, { logger: false });
  const live = new ConvexClient(env.JIVE_ORGANIZATION_URL, { logger: false, unsavedChangesWarning: false });
  const renew = makeFunctionReference<"mutation">(`${env.launcherModule}:renew`);
  const waiting = makeFunctionReference<"query">(`${env.launcherModule}:waiting`);
  const machineCall = (session: MachineSession) => ({ worker: env.JIVE_WORKER_ID, sessionToken: session.token });
  return {
    firstSession: { token: env.JIVE_ORG_SESSION_TOKEN, expiresAt: env.expiresAt },
    *renew(session) {
      const answer = yield* pipe(
        Effect.tryPromise({ try: (): Promise<unknown> => http.mutation(renew, machineCall(session)), catch: (cause) => cause }),
        Effect.flatMap(decodeRenewAnswer),
        Effect.mapError((cause) => new PlatformCallFailed({ call: "renew", cause })),
      );
      if (answer.status === "refused") {
        yield* Effect.log(`the launcher refused to renew this machine's session: ${answer.reason}`);
        return Option.none<MachineSession>();
      }
      return Option.some({ token: answer.sessionToken, expiresAt: answer.expiresAt });
    },
    *nextAnswer({ session, maybeSkipped, until }) {
      const next = Effect.callback<WaitingAnswer, PlatformCallFailed>((resume) => {
        let isDone = false;
        let unsubscribe = () => {};
        const finish = (effect: Effect.Effect<WaitingAnswer, PlatformCallFailed>) => {
          if (isDone) return;
          isDone = true;
          unsubscribe();
          resume(effect);
        };
        const subscription = live.onUpdate(
          waiting,
          machineCall(session),
          (value: unknown) =>
            Option.match(decodeWaitingAnswer(value), {
              onNone: () => finish(Effect.fail(new PlatformCallFailed({ call: "waiting", cause: "the launcher answered no waiting answer" }))),
              onSome: (answer) => {
                if (!Option.exists(maybeSkipped, (skipped) => isSameAnswer(skipped, answer))) finish(Effect.succeed(answer));
              },
            }),
          (error: Error) => finish(Effect.fail(new PlatformCallFailed({ call: "waiting", cause: error }))),
        );
        unsubscribe = () => subscription();
        if (isDone) subscription();
        return Effect.sync(() => subscription());
      });
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.timeoutOption(next, Duration.millis(Math.max(0, until - now)));
    },
    platformWith: (session) => organizationWorkerPlatform({ ...env, JIVE_ORG_SESSION_TOKEN: session.token }),
  };
};

/** Validates version, imports the workflow module, computes eligible steps, and checks any git mirror workspace. */
const prepareComputeWorker = function* (input: {
  readonly environment: ComputeWorkerEnvironment;
  readonly importWorkflowModule: (specifier: string) => Promise<Readonly<Record<string, unknown>>>;
}) {
  const env = input.environment;
  // A worker of another version than its server's may not speak what the server expects, so it takes nothing.
  if (!Option.contains(env.JIVE_PLATFORM_VERSION, PLATFORM_VERSION)) {
    const server = Option.match(env.JIVE_PLATFORM_VERSION, { onNone: () => "a version before 6.3.0", onSome: (version) => version });
    return yield* Effect.fail(
      new ComputeWorkerMisconfigured({
        reason: `it runs @jive-sh/workflow-platform ${PLATFORM_VERSION}, but its organization's server runs ${server}. machineCommand installs the server's version; an image with the worker in it needs that version too`,
      }),
    );
  }
  const exports = yield* Effect.tryPromise({
    try: () => input.importWorkflowModule(env.JIVE_WORKFLOW_MODULE),
    catch: (cause) => new ComputeWorkerMisconfigured({ reason: `${env.JIVE_WORKFLOW_MODULE} could not be imported: ${String(cause)}` }),
  });
  const maybeWorkflow = findWorkflow({ exports, workflow: env.JIVE_WORKFLOW });
  if (Option.isNone(maybeWorkflow))
    return yield* Effect.fail(new ComputeWorkerMisconfigured({ reason: `${env.JIVE_WORKFLOW_MODULE} exports no workflow named ${env.JIVE_WORKFLOW}` }));
  const workflow = maybeWorkflow.value;
  const steps = computeStepsOf({ workflow, resource: env.JIVE_COMPUTE_RESOURCE, maybeStep: env.JIVE_COMPUTE_STEP });
  if (steps.length === 0)
    return yield* Effect.fail(
      new ComputeWorkerMisconfigured({ reason: `no step of ${env.JIVE_WORKFLOW} uses the compute resource ${env.JIVE_COMPUTE_RESOURCE}` }),
    );

  const maybeGitWorkspace = gitWorkspaceOf({ workflow, maybeStep: env.JIVE_COMPUTE_STEP });
  // A machine that can't keep its step's mirrors takes nothing, so it ends saying why instead of failing every run.
  const maybeGitProblem = yield* Option.match(maybeGitWorkspace, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (workspace) => Effect.gen(() => workspace.machineProblem()),
  });
  if (Option.isSome(maybeGitProblem))
    return yield* Effect.fail(new ComputeWorkerMisconfigured({ reason: `its step keeps git mirrors (gitMirrors), but ${maybeGitProblem.value}` }));
  return { workflow, steps, maybeGitWorkspace };
};

/**
 * Works the workflow's steps on its compute resource and returns how many runs it took: until none has a task this
 * worker may take, or, for a workflow that keeps its machines warm, as `workWhileWarm` says, with the `MachineLaunch` and
 * `SessionDeadline` it is given. The workflow's module is imported here, so the machine needs it installed beside this
 * package.
 */
export const runComputeWorker = function* (input: {
  readonly environment: ComputeWorkerEnvironment;
  readonly importWorkflowModule: (specifier: string) => Promise<Readonly<Record<string, unknown>>>;
}) {
  const env = input.environment;
  const { workflow, steps, maybeGitWorkspace } = yield* prepareComputeWorker(input);
  const http = yield* HttpClient.HttpClient;
  /** What the worker loop does with a session's token: every run's files go through the organization's routes with it. */
  const optionsWith = (token: string) => ({
    ...WORKER_DEFAULTS,
    worker: env.JIVE_WORKER_ID,
    workflows: [workflow],
    maybeSteps: Option.some(steps),
    leaseMs: LEASE_MS,
    maybeFileStoreOf: Option.some((taken: TakenStep) => new WorkerRouteFileStore(http, env.JIVE_ORGANIZATION_SITE_URL, token, taken.run)),
    maybeGitWorkspace,
  });
  const maybeKeeping = warmKeepingOf(workflow.graph);
  const runs = yield* pipe(
    Option.isNone(maybeKeeping)
      ? Effect.gen(function* () {
          const results = yield* Effect.gen(() => workUntilIdle(optionsWith(env.JIVE_ORG_SESSION_TOKEN)));
          for (const result of results) if (result._tag === "Ran") yield* logRun(result);
          return results.length;
        })
      : Effect.gen(function* () {
          const maybeWarm = Option.all({
            launch: yield* Effect.serviceOption(MachineLaunch),
            deadline: yield* Effect.serviceOption(SessionDeadline),
            machine: Option.flatMap(
              Option.flatMap(env.JIVE_COMPUTE_STEP, (step) => Record.get(workflow.runnableSteps, step)),
              (step) => step.maybeMachine,
            ),
          });
          if (Option.isNone(maybeWarm))
            return yield* Effect.fail(
              new ComputeWorkerMisconfigured({
                reason: `${env.JIVE_WORKFLOW} keeps its machines warm, but this machine was started without a launcher to renew its session`,
              }),
            );
          const { launch, deadline, machine } = maybeWarm.value;
          return yield* pipe(
            Effect.gen(() =>
              workWhileWarm({
                options: (session) => optionsWith(session.token),
                keeping: maybeKeeping.value,
                runLimitMs: machine.timeoutSeconds * 1000,
                retakeAfterMs: WARM_RETAKE_AFTER_MS,
                session: launch.firstSession,
              }),
            ),
            Effect.provideService(MachineLaunch, launch),
            Effect.provideService(SessionDeadline, deadline),
          );
        }),
    Effect.provideService(FileStore, noSharedFileStore),
  );
  yield* Effect.log(`compute worker ${env.JIVE_WORKER_ID} found no more tasks of ${env.JIVE_WORKFLOW} after ${runs} runs`);
  return runs;
};

/** Defaults for `runComputePoolWorker`. */
export const COMPUTE_POOL_WORKER_DEFAULTS = {
  maxConcurrency: 1,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  heartbeatTtlMs: DEFAULT_HEARTBEAT_TTL_MS,
  shutdown: Effect.never,
} as const;

/**
 * Runs a cloud compute machine in first-party reactive worker pool mode using its existing launch-bound
 * `JIVE_ORG_SESSION_TOKEN` (zero `POST /worker/token`), isolated ~60s heartbeats, reactive `assignedTasks`
 * subscription, and graceful `drain` -> finish in-flight -> `unregister` shutdown.
 */
export const runComputePoolWorker = function* (input: {
  readonly environment: ComputeWorkerEnvironment;
  readonly runnerGroup: string;
  readonly maxConcurrency: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTtlMs: number;
  readonly shutdown: Effect.Effect<void>;
  readonly importWorkflowModule: (specifier: string) => Promise<Readonly<Record<string, unknown>>>;
}): Effect.fn.Return<PoolWorkerSummary, unknown, WorkflowPlatformClient | WorkerPoolClient | HttpClient.HttpClient> {
  const env = input.environment;
  const { workflow, steps, maybeGitWorkspace } = yield* prepareComputeWorker({
    environment: env,
    importWorkflowModule: input.importWorkflowModule,
  });
  const http = yield* HttpClient.HttpClient;
  const maybeImage = pipe(
    Option.flatMap(env.JIVE_COMPUTE_STEP, (step) => Record.get(workflow.runnableSteps, step)),
    Option.flatMap((step) => step.maybeMachine),
    Option.map((machine) => machine.image),
  );
  const summary = yield* pipe(
    Effect.gen(() =>
      workInPool({
        runnerGroup: input.runnerGroup,
        maybeImage,
        maxConcurrency: input.maxConcurrency,
        heartbeatIntervalMs: input.heartbeatIntervalMs,
        heartbeatTtlMs: input.heartbeatTtlMs,
        maybeLeaseMs: Option.some(LEASE_MS),
        worker: {
          ...WORKER_DEFAULTS,
          worker: env.JIVE_WORKER_ID,
          workflows: [workflow],
          maybeSteps: Option.some(steps),
          leaseMs: LEASE_MS,
          maybeFileStoreOf: Option.some(
            (taken: TakenStep) => new WorkerRouteFileStore(http, env.JIVE_ORGANIZATION_SITE_URL, env.JIVE_ORG_SESSION_TOKEN, taken.run),
          ),
          maybeGitWorkspace,
        },
        shutdown: input.shutdown,
      }),
    ),
    Effect.provideService(FileStore, noSharedFileStore),
  );
  yield* Effect.log(`compute pool worker ${env.JIVE_WORKER_ID} (${input.runnerGroup}) stopped after ${summary.completed} completed, ${summary.failed} failed`);
  return summary;
};

const awaitShutdownSignal = Effect.callback<void>((resume) => {
  const onSignal = () => resume(Effect.void);
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return Effect.sync(() => {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  });
});

if (import.meta.main) {
  const program = pipe(
    // First, before it reads the session: no other process of the machine's user may read its environment or memory.
    Effect.suspend(() =>
      Option.match(closeToOtherProcesses(CLOSED_PROCESS_DEFAULTS), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new ComputeWorkerMisconfigured({ reason })),
      }),
    ),
    // Then the session, from the descriptor machineCommand hands it over on, or else from the launcher's variable.
    Effect.andThen(
      pipe(
        readSessionDescriptor(Option.fromUndefinedOr(process.env["JIVE_ORG_SESSION_FD"])),
        Effect.mapError((reason) => new ComputeWorkerMisconfigured({ reason })),
      ),
    ),
    Effect.flatMap((maybeSession) => {
      const present = Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));
      const launched = Option.match(maybeSession, { onNone: () => present, onSome: (session) => ({ ...present, JIVE_ORG_SESSION_TOKEN: session }) });
      return pipe(
        Effect.all({
          environment: Schema.decodeUnknownEffect(ComputeWorkerEnvironment)(launched),
          warm: Schema.decodeUnknownEffect(WarmMachineEnvironment)(launched),
          pool: Schema.decodeUnknownEffect(PoolMachineEnvironment)(launched),
        }),
        Effect.mapError(() => new ComputeWorkerMisconfigured({ reason: "its environment lacks a JIVE_ variable the launcher sets" })),
      );
    }),
    // A session that came in the variable leaves the worker's process.env, which a step may hand on to a program it starts.
    Effect.tap(() => Effect.sync(() => delete process.env["JIVE_ORG_SESSION_TOKEN"])),
    Effect.flatMap(({ environment, warm, pool }) => {
      const maybePoolConfig = Option.all({
        poolModule: pool.JIVE_WORKER_POOL_MODULE,
        runnerGroup: pool.JIVE_RUNNER_GROUP,
      });
      if (Option.isSome(maybePoolConfig)) {
        const { poolModule, runnerGroup } = maybePoolConfig.value;
        const maxConcurrency = Option.getOrElse(pool.JIVE_RUNNER_GROUP_MAX_CONCURRENCY, () => COMPUTE_POOL_WORKER_DEFAULTS.maxConcurrency);
        const poolConnection = organizationWorkerPoolClient({
          url: environment.JIVE_ORGANIZATION_URL,
          module: poolModule,
          sessionToken: environment.JIVE_ORG_SESSION_TOKEN,
        });
        return pipe(
          Effect.gen(() =>
            runComputePoolWorker({
              ...COMPUTE_POOL_WORKER_DEFAULTS,
              environment,
              runnerGroup,
              maxConcurrency,
              shutdown: awaitShutdownSignal,
              importWorkflowModule: (specifier) => import(specifier),
            }),
          ),
          Effect.map(() => {}),
          Effect.ensuring(poolConnection.close),
          Effect.provideService(WorkerPoolClient, poolConnection.client),
          Effect.provideService(WorkflowPlatformClient, organizationWorkerPlatform(environment)),
        );
      }
      return pipe(
        Effect.gen(() => runComputeWorker({ environment, importWorkflowModule: (specifier) => import(specifier) })),
        Effect.map(() => {}),
        Effect.provideService(WorkflowPlatformClient, organizationWorkerPlatform(environment)),
        // A warm machine's launcher renews its session and tells it of tasks; its watchdog ends it once the session does.
        (work) =>
          Option.match(Option.all({ launcherModule: warm.JIVE_LAUNCHER_MODULE, expiresAt: warm.JIVE_SESSION_EXPIRES_AT }), {
            onNone: () => work,
            onSome: ({ launcherModule, expiresAt }) =>
              pipe(
                work,
                Effect.provideService(MachineLaunch, organizationMachineLaunch({ ...environment, launcherModule, expiresAt })),
                Effect.provideService(SessionDeadline, startSessionWatchdog(expiresAt)),
              ),
          }),
      );
    }),
    Effect.tapCause((cause) => Effect.logError(Cause.pretty(cause))),
    Effect.provide(FetchHttpClient.layer),
  );
  // The machine's exit code is the worker's result: 0 once no task is left, 1 when it could not work. process.exit ends it
  // even while a client it opened is still open. Not BunRuntime.runMain: it would also add a SIGTERM handler that interrupts
  // the program, where today SIGTERM ends the worker at once, or does nothing to one that is its container's first process.
  Effect.runFork(
    pipe(
      Effect.exit(program),
      Effect.flatMap((exit) => Effect.sync(() => process.exit(Exit.isSuccess(exit) ? 0 : 1))),
    ),
  );
}
