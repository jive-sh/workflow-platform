/**
 * A COMPUTE WORKER: the process a compute connector's machine runs for one workflow of an organization. The organization's
 * server runs the platform launcher with everything this needs in its
 * environment, and this takes that workflow's tasks for the steps on the machine's compute resource until none is left,
 * then exits, so the machine is removed. It calls the organization's worker functions with the worker's own token, which
 * names only this worker and this workflow, keeps each run's files through the organization's worker file routes, and
 * sends each run's `Resources` calls to the organization's `resourceCall`, which passes them to the connector the
 * resource is bound to. What the machine itself holds (a toolchain on its image) is the step's to use directly.
 */
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Cause, Data, Effect, Option, pipe, Predicate, Record, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { FileStore, FileStoreError, type IFileStore } from "../src/definition/file-store";
import type { AnyWorkflow } from "../src/definition/workflow";
import { computeResourcesOf } from "../src/graph";
import { ConvexWorkflowPlatformClient, type TakenStep, WorkflowPlatformClient } from "./platform-client";
import { WORKER_DEFAULTS, workUntilIdle } from "./worker";

/** What the launcher puts in the machine's environment, checked before anything else runs. */
export const ComputeWorkerEnvironment = Schema.Struct({
  /** The organization's Convex address (`https://<deployment>.convex.cloud`), where its worker functions are. */
  JIVE_ORGANIZATION_URL: Schema.String,
  /** The organization's HTTP address (`https://<deployment>.convex.site`), where its worker file routes are. */
  JIVE_ORGANIZATION_SITE_URL: Schema.String,
  /** The app module exporting the organization's worker functions (`workerFunctions`), such as `workers`. */
  JIVE_WORKER_MODULE: Schema.String,
  /** This worker's token, which the organization's server signed for this worker and this workflow only. */
  JIVE_WORKER_TOKEN: Schema.String,
  /** This worker's id, recorded on every run it takes. */
  JIVE_WORKER_ID: Schema.String,
  /** The workflow this worker serves, and the module that exports its definition. */
  JIVE_WORKFLOW: Schema.String,
  JIVE_WORKFLOW_MODULE: Schema.String,
  /** The compute resource of the workflow whose steps this machine runs. */
  JIVE_COMPUTE_RESOURCE: Schema.String,
  /** The one step this machine was started for. None on a machine of a resource whose steps name no machine. */
  JIVE_COMPUTE_STEP: Schema.OptionFromOptionalKey(Schema.String),
});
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

/** The organization's worker functions, called with the worker's own token. */
export const organizationWorkerPlatform = (env: ComputeWorkerEnvironment): ConvexWorkflowPlatformClient => {
  const convex = new ConvexHttpClient(env.JIVE_ORGANIZATION_URL, { logger: false });
  convex.setAuth(env.JIVE_WORKER_TOKEN);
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
    },
    { authToken: env.JIVE_WORKER_TOKEN },
  );
};

/**
 * Works the workflow's steps on its compute resource until none has a task this worker may take, and returns how many
 * runs it took. The workflow's module is imported here, so the machine needs it installed beside this package.
 */
export const runComputeWorker = function* (input: {
  readonly environment: ComputeWorkerEnvironment;
  readonly importWorkflowModule: (specifier: string) => Promise<Readonly<Record<string, unknown>>>;
}) {
  const env = input.environment;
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

  const http = yield* HttpClient.HttpClient;
  const results = yield* pipe(
    Effect.gen(() =>
      workUntilIdle({
        ...WORKER_DEFAULTS,
        worker: env.JIVE_WORKER_ID,
        workflows: [workflow],
        maybeSteps: Option.some(steps),
        leaseMs: LEASE_MS,
        maybeFileStoreOf: Option.some((taken: TakenStep) => new WorkerRouteFileStore(http, env.JIVE_ORGANIZATION_SITE_URL, env.JIVE_WORKER_TOKEN, taken.run)),
      }),
    ),
    Effect.provideService(FileStore, noSharedFileStore),
  );
  for (const result of results) {
    if (result._tag === "Ran") yield* Effect.log(`run ${result.taken.run}: step ${result.taken.step} of task ${result.taken.task.id} ${result.outcome}`);
  }
  yield* Effect.log(`compute worker ${env.JIVE_WORKER_ID} found no more tasks of ${env.JIVE_WORKFLOW} after ${results.length} runs`);
  return results.length;
};

if (import.meta.main) {
  const program = pipe(
    Schema.decodeUnknownEffect(ComputeWorkerEnvironment)(process.env),
    Effect.mapError(() => new ComputeWorkerMisconfigured({ reason: "its environment lacks a JIVE_ variable the launcher sets" })),
    Effect.flatMap((environment) =>
      pipe(
        Effect.gen(() => runComputeWorker({ environment, importWorkflowModule: (specifier) => import(specifier) })),
        Effect.provideService(WorkflowPlatformClient, organizationWorkerPlatform(environment)),
      ),
    ),
    Effect.tapCause((cause) => Effect.logError(Cause.pretty(cause))),
    Effect.provide(FetchHttpClient.layer),
  );
  // The machine's exit code is the worker's result: 0 once no task is left, 1 when it could not work.
  Effect.runPromiseExit(program).then((exit) => process.exit(exit._tag === "Success" ? 0 : 1));
}
