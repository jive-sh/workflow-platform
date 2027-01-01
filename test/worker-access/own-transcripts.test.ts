import { expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import {
  componentsGeneric,
  createFunctionHandle,
  defineSchema,
  httpRouter,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, pipe, Result, Schema, Struct } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { ComponentApi } from "../../component/_generated/component";
import platformSchema from "../../component/schema";
import {
  TaskSchema,
  WORKER_ACCESS_DEFAULTS,
  Workflow,
  computeLauncherTables,
  installedWorkflowsOf,
  noSpend,
  outsideFailureValidator,
  stepMeasurementsValidator,
  taskFileValidator,
  workerFunctions,
  workerHttp,
  workerTables,
  type WorkerAccessInput,
} from "../../src";
import { AgentRunFailed, AgentRunner, type IAgentRunner, RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { FileStore, FileStoreError, type IFileStore } from "../../src/definition/file-store";
import { deleteReleasedTranscripts, findTranscriptPlace, transcriptArgs, type TranscriptFileModel } from "../../src/workflows/transcripts";
import { attempt } from "../../src/worker-access/refusals";
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS, WorkerRouteFileStore, WorkflowPlatformClient } from "../../worker";
import { workOnce, WORKER_DEFAULTS, type WorkResult } from "../../worker/worker";
import { modules } from "../component/modules";
import { answerFetch } from "../fetch";
import { jsonNull } from "../nulls";
import { found, nth } from "../present";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { workflowReferences } from "./workflow-references";

/*
 * A transcript belongs to the run that stored it, and the platform's own worker stores each one fresh: the real worker
 * loop, the real worker functions and file routes and the real component, with the organization's own workflow functions
 * made here as thin as `workflowFunctions` makes them. A worker's calls reach them over the Convex client and the file
 * routes, as they reach a deployment. No honest run is refused: not a retried one, not one with several agent calls, not
 * one whose completion was sent again after its answer was lost. A run that reports another run's transcript is refused,
 * so pruning the older run of a task leaves the newer one's transcript readable, and deleting the newer one deletes it.
 */

const NAME = "transcribing";
const ORGANIZATION_URL = "https://organization.example";
const SITE_URL = "https://organization-site.example";
const FOREIGN_FILE = "a file the run reports wasn't stored for its task";
const DAY = 24 * 60 * 60 * 1000;

/** How many times each task's step has run, so its first try fails after its agent calls and its second completes. */
const tries = new Map<string, number>();
const transcribing = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: NAME,
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    write: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
      maybeRetries: Option.some({ limit: 3, delayMs: 0, giveUp: "done" } as const),
      maybeRetention: Option.some({ days: 1, keepAtLeastRuns: 1 }),
      run: function* (input) {
        const agents = yield* AgentRunner;
        const attempt = Option.getOrElse(Option.fromUndefinedOr(tries.get(input.taskId)), () => 0) + 1;
        tries.set(input.taskId, attempt);
        yield* agents.run({ ...RUN_DEFAULTS, prompt: `try ${attempt}, call 1`, files: [] });
        yield* agents.run({ ...RUN_DEFAULTS, prompt: `try ${attempt}, call 2`, files: [] });
        if (attempt === 1) return yield* Effect.fail(new Error("the first try fails after its agent calls"));
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
  ],
});

const identity = {
  issuer: "https://api.jive.sh",
  subject: "account",
  organization: "acme",
  purpose: "work",
  device: "laptop",
  deviceName: "laptop",
  workflows: [NAME],
};

const fileMutation: MutationBuilder<TranscriptFileModel, "internal"> = internalMutationGeneric;
const fileQuery: QueryBuilder<TranscriptFileModel, "internal"> = internalQueryGeneric;

/** A worker's call as the Convex client sends it, and what a ConvexError carries. */
const Call = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]) }));
const WithData = Schema.Struct({ data: Schema.Unknown });

/** What a worker was answered, call by call: the function, and the error's message where it failed. */
interface Answered {
  readonly path: string;
  readonly maybeError: Option.Option<string>;
}

const organization = async () => {
  tries.clear();
  const components: Record<string, object> = componentsGeneric();
  const { installed } = installedWorkflowsOf({ workflows: [transcribing], components });
  const componentOf = () => installed(NAME).component;
  const access: WorkerAccessInput = {
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor(NAME)),
    maybeWorkerWorkflows: Option.some({ work: [NAME], intake: [] }),
    organization: identity.organization,
    module: "workers",
    requirePackageVersionFor: [],
    maybeWorkerScopedPool: Option.none(),
    workflows: workflowReferences,
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/files", method: "POST", handler: routes.storeFile });
  router.route({ path: "/worker/files", method: "GET", handler: routes.readFile });
  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/http.ts": async () => ({ default: router }),
    "./convex/workers.ts": async () => functions,
    // The organization's own workflow functions, as thin as `workflowFunctions` makes them for one workflow.
    "./convex/workflows.ts": async () => ({
      register: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          const hook = (name: string) => createFunctionHandle(makeFunctionReference<"mutation">(`workflows:${name}`));
          const hooks = {
            startSubWorkflowTasks: await hook("startSubWorkflowTasks"),
            subWorkflowTaskEnded: await hook("subWorkflowTaskEnded"),
            releaseFiles: await hook("releaseFiles"),
          };
          await ctx.runMutation(componentOf().workflows.register, { graph: transcribing.graph, hooks });
        },
      }),
      take: internalMutationGeneric({
        // What `workers:take` adds for a worker of this platform version is for model choice, which no step here makes.
        args: {
          worker: v.string(),
          steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
          leaseMs: v.number(),
          organizationClassifierBesideLocalWriter: v.optional(v.boolean()),
        },
        handler: async (ctx, { worker, steps, leaseMs }) => ctx.runMutation(componentOf().worker.take, { worker, steps, leaseMs }),
      }),
      complete: internalMutationGeneric({
        args: {
          workflow: v.string(),
          run: v.string(),
          endState: v.string(),
          fields: v.optional(v.any()),
          files: v.optional(v.array(taskFileValidator)),
          measurements: v.optional(stepMeasurementsValidator),
          note: v.optional(v.string()),
        },
        handler: async (ctx, args) => ctx.runMutation(componentOf().worker.complete, args),
      }),
      fail: internalMutationGeneric({
        args: {
          workflow: v.string(),
          run: v.string(),
          error: v.string(),
          measurements: v.optional(stepMeasurementsValidator),
          outside: v.optional(outsideFailureValidator),
        },
        handler: async (ctx, args) => ctx.runMutation(componentOf().worker.fail, Struct.omit(args, ["workflow"])),
      }),
      heartbeat: internalMutationGeneric({
        args: { workflow: v.string(), run: v.string(), leaseMs: v.number() },
        handler: async (ctx, { run, leaseMs }) => ctx.runMutation(componentOf().worker.heartbeat, { run, leaseMs }),
      }),
      workflow: internalQueryGeneric({
        args: { workflow: v.string() },
        handler: async (ctx, args) => ctx.runQuery(componentOf().workflows.get, args),
      }),
      releaseFiles: fileMutation({
        args: { workflow: v.string() },
        handler: async (ctx, args) => {
          const released = await deleteReleasedTranscripts(ctx, componentOf());
          if (released.more) await ctx.scheduler.runAfter(0, makeFunctionReference<"mutation">("workflows:releaseFiles"), args);
          return released;
        },
      }),
      transcriptFile: fileQuery({
        args: transcriptArgs,
        handler: async (ctx, args) => {
          const maybePlace = await findTranscriptPlace(ctx, componentOf(), args);
          if (Option.isNone(maybePlace)) return;
          return maybePlace.value;
        },
      }),
      startSubWorkflowTasks: internalMutationGeneric({ args: {}, handler: async () => {} }),
      subWorkflowTaskEnded: internalMutationGeneric({ args: {}, handler: async () => {} }),
    }),
  });
  const component = app.registerComponent<ComponentApi>(NAME, platformSchema, modules);
  await app.mutation(makeFunctionReference<"mutation">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});
  const sessionToken = sessionFor(identity);

  /** Every answer the organization gave a worker, in order. */
  const answered: Array<Answered> = [];
  /** How many more of the run's completions are carried out and then answered with a lost connection. */
  const losing = { completions: 0 };
  const call = (kind: string, path: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    if (kind === "query") return app.query(makeFunctionReference<"query">(path), args);
    if (kind === "action") return app.action(makeFunctionReference<"action">(path), args);
    return app.mutation(makeFunctionReference<"mutation">(path), args);
  };
  answerFetch(async (request) => {
    const url = new URL(request.url);
    if (url.origin === SITE_URL) {
      const body = request.method === "POST" ? { body: await request.arrayBuffer() } : {};
      return app.fetch(`${url.pathname}${url.search}`, { method: request.method, headers: request.headers, ...body });
    }
    const { path, args } = Schema.decodeSync(Call)(await request.text());
    const done = await attempt(() => call(url.pathname.slice("/api/".length), path, args[0]));
    answered.push({ path, maybeError: Result.isFailure(done) ? Option.some(String(done.failure)) : Option.none() });
    if (path === "workers:complete" && losing.completions > 0) {
      losing.completions -= 1;
      return new Response("the connection was lost", { status: 502 });
    }
    if (Result.isSuccess(done))
      return Response.json({ status: "success", value: Option.getOrElse(Option.fromNullishOr(done.success), () => jsonNull), logLines: [] });
    const maybeData = Option.map(Schema.decodeUnknownOption(WithData)(done.failure), ({ data }) => data);
    return Response.json({
      status: "error",
      errorMessage: String(done.failure),
      ...(Option.isSome(maybeData) ? { errorData: maybeData.value } : {}),
      logLines: [],
    });
  });

  /**
   * One turn of the platform's worker loop: each run keeps its files through the organization's file routes, and the
   * organization's agent runner writes each agent call's transcript there as a new file, as the platform's own does.
   * `maybeNamed` makes the runner name that file as every call's transcript instead, storing nothing.
   */
  const workOnceNaming = (maybeNamed: Option.Option<{ readonly name: string; readonly ref: string }>) =>
    Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;
          let maybeStore = Option.none<IFileStore>();
          const runner: IAgentRunner = {
            maybeForResource: Option.none(),
            *run(input) {
              const maybeRunStore = maybeStore;
              if (Option.isNone(maybeRunStore)) return yield* Effect.fail(new AgentRunFailed({ cause: "the worker took no run" }));
              const store = maybeRunStore.value;
              const transcript = Option.isSome(maybeNamed)
                ? maybeNamed.value
                : yield* Effect.mapError(
                    Effect.gen(() => store.write({ name: `${input.prompt}.jsonl`, bytes: new TextEncoder().encode(input.prompt) })),
                    (cause) => new AgentRunFailed({ cause }),
                  );
              return { maybeUsage: Option.none(), output: "text", agent: "writer", transcript, stoppedAtTurnLimit: false, spend: noSpend };
            },
          };
          const fileStoreOf = (taken: { readonly run: string }): IFileStore => {
            const store = new WorkerRouteFileStore(http, SITE_URL, sessionToken, taken.run);
            maybeStore = Option.some(store);
            return store;
          };
          return yield* pipe(
            Effect.gen(() =>
              workOnce({
                ...WORKER_DEFAULTS,
                worker: identity.device,
                workflows: [transcribing],
                leaseMs: 600_000,
                maybeFileStoreOf: Option.some(fileStoreOf),
              }),
            ),
            Effect.provideService(AgentRunner, runner),
          );
        }),
        Effect.provideService(
          WorkflowPlatformClient,
          new ConvexWorkflowPlatformClient(
            new ConvexHttpClient(ORGANIZATION_URL, { logger: false }),
            {
              ...WORKER_FUNCTION_DEFAULTS,
              take: makeFunctionReference<"mutation">("workers:take"),
              complete: makeFunctionReference<"mutation">("workers:complete"),
              fail: makeFunctionReference<"mutation">("workers:fail"),
              heartbeat: makeFunctionReference<"mutation">("workers:heartbeat"),
              findTasks: makeFunctionReference<"query">("workers:findTasks"),
            },
            { sessionToken },
          ),
        ),
        Effect.provideService(FileStore, noSharedFileStore),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
  /** One turn of the worker loop whose runner reports each transcript as it stored it. */
  const work = async (): Promise<WorkResult> => {
    const result = await workOnceNaming(Option.none());
    await app.finishAllScheduledFunctions(() => {});
    return result;
  };

  const createTask = () => app.mutation(component.tasks.create, { workflow: NAME, fields: {} });
  /** The organization's record of each stored file, by the run that stored it, in the order they were stored. */
  const storedBy = () =>
    app.run(async ({ db }) =>
      (await db.query("workerFiles").withIndex("by_creation_time").take(64)).map((row) => ({
        ref: row.ref,
        run: Option.getOrElse(Option.fromUndefinedOr(row.run), () => "none"),
      })),
    );
  /** What a member is answered for a transcript of a task's try of the step: where it is, or nothing for one it can't read. */
  const transcriptOf = (task: string, call: number, transcript: number) =>
    app.query(makeFunctionReference<"query">("workflows:transcriptFile"), { workflow: NAME, task, step: "write", call, transcript });
  /** Whether a file is still stored. */
  const isStored = (ref: string) => app.run(async ({ storage }) => Option.isSome(Option.fromNullOr(await storage.get(ref))));
  return { app, component, sessionToken, answered, losing, work, workOnceNaming, createTask, storedBy, transcriptOf, isStored };
};

/** The worker's own store, which no run of this worker uses: each run keeps its files through the routes. */
const noSharedFileStore: IFileStore = {
  *write(input) {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "every run keeps its files through the routes" }));
  },
  *read(file) {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "every run keeps its files through the routes" }));
  },
};

const runOf = (result: WorkResult): string => (result._tag === "Ran" ? result.taken.run : "idle");
const outcomeOf = (result: WorkResult): string => (result._tag === "Ran" ? result.outcome : "idle");

test("the platform's worker is never refused a transcript it stored: a retried run, two agent calls a run", async () => {
  const { answered, work, createTask, storedBy, transcriptOf } = await organization();
  const task = await createTask();
  const failed = await work();
  const completed = await work();
  expect([outcomeOf(failed), outcomeOf(completed)]).toEqual(["failed", "completed"]);
  expect(answered.filter(({ maybeError }) => Option.isSome(maybeError))).toEqual([]);
  const first = runOf(failed);
  const second = runOf(completed);
  const stored = await storedBy();
  expect(stored.map(({ run }) => run)).toEqual([first, first, second, second]);
  for (const [call, run] of [first, second].entries()) {
    for (const transcript of [0, 1]) {
      const { ref } = nth(
        stored.filter((file) => file.run === run),
        transcript,
      );
      expect(await transcriptOf(task, call + 1, transcript)).toEqual({ at: "stored", name: `try ${call + 1}, call ${transcript + 1}.jsonl`, ref });
    }
  }
}, 60_000);

test("a completion sent again after its answer was lost passes the check again, and the run stays completed with its transcripts", async () => {
  const { answered, losing, work, createTask, storedBy, transcriptOf } = await organization();
  const task = await createTask();
  expect(outcomeOf(await work())).toBe("failed");
  losing.completions = 1;
  const sentTwice = await work();
  const completions = answered.filter(({ path }) => path === "workers:complete");
  expect(completions.length).toBeGreaterThan(1);
  expect(Option.isNone(Option.getOrThrow(Option.fromUndefinedOr(completions[0])).maybeError)).toBe(true);
  // The ones after the first are refused because the run has ended, never because of its transcripts.
  const refusals = answered.flatMap(({ maybeError }) => Option.toArray(maybeError));
  expect(refusals.length).toBeGreaterThan(0);
  expect(refusals.filter((refusal) => refusal.includes(FOREIGN_FILE))).toEqual([]);
  expect(refusals.every((refusal) => refusal.includes("StepRunNotRunning"))).toBe(true);
  const second = runOf(sentTwice);
  const refs = (await storedBy()).filter(({ run }) => run === second).map(({ ref }) => ref);
  expect(await transcriptOf(task, 2, 0)).toEqual({ at: "stored", name: "try 2, call 1.jsonl", ref: nth(refs, 0) });
  expect(await transcriptOf(task, 2, 1)).toEqual({ at: "stored", name: "try 2, call 2.jsonl", ref: nth(refs, 1) });
}, 60_000);

test("a run may not report an older run's transcript, so pruning the older run leaves the newer one's to read until it goes too", async () => {
  const { app, component, sessionToken, answered, work, workOnceNaming, createTask, storedBy, transcriptOf, isStored } = await organization();
  const task = await createTask();
  const older = runOf(await work());
  const olderRefs = (await storedBy()).map(({ ref }) => ref);
  const olderFirst = Option.getOrThrow(Option.fromUndefinedOr(olderRefs[0]));

  // A runner that names the older run's first transcript as the newer run's: the report is refused, and the run left to its lease.
  const refused = await workOnceNaming(Option.some({ name: "try 1, call 1.jsonl", ref: olderFirst }));
  expect(outcomeOf(refused)).toBe("unreported");
  const lastOf = (path: string) =>
    Option.flatMap(
      Arr.findLast(answered, (one) => one.path === path),
      ({ maybeError }) => maybeError,
    );
  for (const path of ["workers:complete", "workers:fail"]) expect(Option.exists(lastOf(path), (error) => error.includes(FOREIGN_FILE))).toBe(true);
  const newer = runOf(refused);
  const running = await found(app.query(component.tasks.get, { task }));
  expect(running.stepRuns.map(({ status, transcripts }) => ({ status, transcripts: transcripts.length }))).toEqual([
    { status: "failed", transcripts: 2 },
    { status: "running", transcripts: 0 },
  ]);

  // The newer run reports what it stored itself, as a worker does once it is honest.
  const kept = await app.fetch(`/worker/files?run=${newer}&name=own.jsonl`, {
    method: "POST",
    body: "its own",
    headers: { "x-jive-session-token": sessionToken },
  });
  const own = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, ref: Schema.String }))(await kept.json());
  const measurements = { spend: noSpend, used: { ownCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 }, files: [], transcripts: [own] };
  await app.mutation(makeFunctionReference<"mutation">("workers:complete"), { sessionToken, workflow: NAME, run: newer, endState: "done", measurements });

  // Retention prunes the older run alone: its transcripts go with it, and a member still reads the newer run's.
  await app.action(component.retention.pruneNow, { workflow: NAME, now: Date.now() + 3 * DAY });
  await app.finishAllScheduledFunctions(() => {});
  expect(await Promise.all(olderRefs.map(isStored))).toEqual([false, false]);
  expect(await transcriptOf(task, 2, 0)).toEqual({ at: "stored", name: "own.jsonl", ref: own.ref });
  expect((await storedBy()).map(({ run }) => run)).toEqual([newer]);
  expect(olderRefs).not.toContain(own.ref);
  expect(older).not.toBe(newer);

  // Once the last run that names it is deleted, so is the file, with its record.
  await app.mutation(component.workflows.remove, { workflow: NAME });
  await app.finishAllScheduledFunctions(() => {});
  expect(await isStored(own.ref)).toBe(false);
  expect(await storedBy()).toEqual([]);
}, 60_000);
