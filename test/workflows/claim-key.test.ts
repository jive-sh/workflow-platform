import { describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Effect, Option, pipe, Result, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import platformSchema from "../../component/schema";
import {
  TaskSchema,
  WORKER_ACCESS_DEFAULTS,
  WORKFLOW_FUNCTIONS_DEFAULTS,
  Workflow,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
  workflowFunctions,
  type WorkerAccessInput,
  type WorkflowConnectorInventory,
} from "../../src";
import { FileStore, FileStoreError, type IFileStore } from "../../src/definition/file-store";
import { MAX_CLAIM_KEY, Tasks } from "../../src/definition/tasks";
import { attempt } from "../../src/worker-access/refusals";
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS, WorkflowPlatformClient } from "../../worker";
import { workOnce, WORKER_DEFAULTS, type WorkResult } from "../../worker/worker";
import { modules } from "../component/modules";
import { answerFetch } from "../fetch";
import { jsonNull } from "../nulls";
import { found } from "../present";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { workflowReferences } from "../worker-access/workflow-references";
import { PROVIDERS } from "./providers";

/*
 * Approvals of one plan claim its key, so the plan is carried out once: the platform's worker loop, the real worker
 * functions, the real workflow functions and the real component, a worker's calls reaching them over the Convex client
 * as they reach a deployment. Two approvals at once, a run whose report was lost, a holder that failed, and every call a
 * run may not make.
 */

const NAME = "approving";
const ORGANIZATION_URL = "https://organization.example";

/** The tasks whose every run fails after it claimed, and those whose first run does, as a run whose report was lost. */
const failing = new Set<string>();
const losingFirstTry = new Set<string>();
const tries = new Map<string, number>();

const approving = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: NAME,
  task: TaskSchema.make({ fields: Schema.Struct({ plan: Schema.String }) }),
  endStates: ["acknowledged", "alreadyApproved", "peeked", "failed"],
  budgets: { agents: 0, cpu: 4 },
  events: {
    approve: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    peek: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
  },
  steps: (step) => ({
    acknowledge: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["acknowledged", "alreadyApproved", "failed"],
      access: { ...Workflow.NO_ACCESS, tasks: { read: [], write: [NAME] } },
      maybeRetries: Option.some({ limit: 2, delayMs: 0, giveUp: "failed" } as const),
      run: function* (input) {
        const tasks = yield* Tasks;
        const attempt = Option.getOrElse(Option.fromUndefinedOr(tries.get(input.taskId)), () => 0) + 1;
        tries.set(input.taskId, attempt);
        const claimed = yield* tasks.claimKey({ key: `ack:${input.fields.plan}`, takeOverFrom: ["failed"] });
        if (failing.has(input.taskId)) return yield* Effect.fail(new Error("the work failed"));
        if (losingFirstTry.has(input.taskId) && attempt === 1) return yield* Effect.fail(new Error("the run's report was lost"));
        if (claimed.kind === "heldByOther") return pipe(Workflow.outcome("alreadyApproved"), Workflow.withNote(`taken up by ${claimed.taskId}`));
        return Workflow.outcome("acknowledged");
      },
    }),
    peek: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["peeked"],
      access: { ...Workflow.NO_ACCESS, tasks: { read: [NAME], write: [] } },
      run: function* () {
        const tasks = yield* Tasks;
        yield* tasks.claimKey({ key: "peek", takeOverFrom: [] });
        return Workflow.outcome("peeked");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "approve" }, to: { step: "acknowledge" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "acknowledge", endState: "acknowledged" }, to: { end: "acknowledged" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "acknowledge", endState: "alreadyApproved" }, to: { end: "alreadyApproved" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "acknowledge", endState: "failed" }, to: { end: "failed" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "peek" }, to: { step: "peek" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "peek", endState: "peeked" }, to: { end: "peeked" } },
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

const inventory: WorkflowConnectorInventory = {
  findAddress: () => Option.none(),
  findConnection: async () => Option.none(),
  connections: async () => [],
  providing: async () => [],
  findComputeConnection: async () => Option.none(),
  inferenceAvailable: async () => false,
  findModelCapacity: async () => Option.none(),
};

/** A call as the Convex client sends it, and what a ConvexError carries. */
const Call = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]) }));
const WithData = Schema.Struct({ data: Schema.Unknown });
const Taken = Schema.Struct({ run: Schema.String, task: Schema.Struct({ id: Schema.String }) });

/** The worker's own store, which no step here uses. */
const noFileStore: IFileStore = {
  *write(input) {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "no step here keeps files" }));
  },
  *read(file) {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "no step here keeps files" }));
  },
};

const organization = async (references = workflowReferences) => {
  failing.clear();
  losingFirstTry.clear();
  tries.clear();
  const access: WorkerAccessInput = {
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor(NAME)),
    maybeWorkerWorkflows: Option.some({ work: [NAME], intake: [] }),
    organization: identity.organization,
    module: "workers",
    requirePackageVersionFor: [],
    maybeWorkerScopedPool: Option.none(),
    workflows: references,
  };
  const workflows = workflowFunctions({
    ...WORKFLOW_FUNCTIONS_DEFAULTS,
    organization: identity.organization,
    workflowNames: [NAME],
    workflows: [approving],
    components: componentsGeneric(),
    workerModelResources: {},
    inventory,
    otherUses: [],
    boundCalls: PROVIDERS,
    authorizePerson: async () => ({ status: "refused" as const, reason: "no one" }),
    findResourceFunction: async () => ({ status: "refused" as const, reason: "no one" }),
  });
  const app = convexTest(defineSchema({ ...resourceTables, ...workerTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workerFunctions(access),
    "./convex/workflows.ts": async () => workflows,
  });
  const component = app.registerComponent<ComponentApi>(NAME, platformSchema, modules);
  await app.mutation(component.workflows.register, { graph: approving.graph });
  await app.finishAllScheduledFunctions(() => {});
  const sessionToken = sessionFor(identity);

  const call = (kind: string, path: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    if (kind === "query") return app.query(makeFunctionReference<"query">(path), args);
    if (kind === "action") return app.action(makeFunctionReference<"action">(path), args);
    return app.mutation(makeFunctionReference<"mutation">(path), args);
  };
  answerFetch(async (request) => {
    const { path, args } = Schema.decodeSync(Call)(await request.text());
    const done = await attempt(() => call(new URL(request.url).pathname.slice("/api/".length), path, args[0]));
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

  /** One turn of the platform's worker loop, on a client of the organization's worker functions. */
  const work = (): Promise<WorkResult> =>
    Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: identity.device, workflows: [approving], leaseMs: 600_000 })),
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
              maybeClaimKey: Option.some(makeFunctionReference<"mutation">("workers:claimKey")),
            },
            { sessionToken },
          ),
        ),
        Effect.provideService(FileStore, noFileStore),
      ),
    );
  /** An approval of `plan` arrives. */
  const approve = (plan: string) => app.mutation(component.tasks.create, { workflow: NAME, fields: { plan } });
  /** The end a task reached, or where it is while it has none. */
  const endOf = async (task: string) => {
    const status = await found(app.query(component.tasks.status, { task }));
    return status.state === "ended" ? status.endedAs : status.state;
  };
  /** What the last run of a task said, or why it failed. */
  const lastRunOf = async (task: string) => {
    const { stepRuns } = await found(app.query(component.tasks.get, { task }));
    return Option.getOrThrow(Option.fromUndefinedOr(stepRuns.at(-1)));
  };
  /** Why the last run of a task failed. */
  const lastErrorOf = async (task: string) => Option.getOrThrow(Option.fromUndefinedOr((await lastRunOf(task)).error));
  /** A run of Acknowledge that this machine takes by itself, as a worker's call. */
  const take = async () => {
    const taken = await app.mutation(makeFunctionReference<"mutation">("workers:take"), {
      sessionToken,
      worker: identity.device,
      steps: [{ workflow: NAME, step: "acknowledge" }],
      leaseMs: 600_000,
    });
    return Schema.decodeUnknownSync(Taken)(taken);
  };
  /** A claim of `key` as a worker's call for `run`, of the workflow it names. */
  const claim = (input: { readonly run: string; readonly key: string; readonly workflow: string }) =>
    app.mutation(makeFunctionReference<"mutation">("workers:claimKey"), { sessionToken, takeOverFrom: [], ...input });
  const complete = (run: string) =>
    app.mutation(makeFunctionReference<"mutation">("workers:complete"), { sessionToken, workflow: NAME, run, endState: "acknowledged" });
  return { app, component, work, approve, endOf, lastRunOf, lastErrorOf, take, claim, complete };
};

const refusal = (tag: string, message: string) => ({ data: { tag, message: expect.stringContaining(message) } });

describe("approvals of one plan", () => {
  test("that two workers run at once carry it out once: one acknowledges it, and the other is told that one took it up", async () => {
    const { work, approve, endOf, lastRunOf } = await organization();
    const first = await approve("p1");
    const second = await approve("p1");
    const results = await Promise.all([work(), work()]);
    expect(results.map((result) => (result._tag === "Ran" ? result.outcome : "idle"))).toEqual(["completed", "completed"]);
    const firstEnd = await endOf(first);
    expect([firstEnd, await endOf(second)].toSorted()).toEqual(["acknowledged", "alreadyApproved"]);
    const taker = firstEnd === "acknowledged" ? first : second;
    const other = taker === first ? second : first;
    expect(await lastRunOf(other)).toMatchObject({ endState: "alreadyApproved", note: `taken up by ${taker}` });
  }, 60_000);

  test("go on where a run's report was lost: its retried run still holds the plan, and another approval meanwhile waits for nothing", async () => {
    const { work, approve, endOf, lastRunOf } = await organization();
    const first = await approve("p2");
    losingFirstTry.add(first);
    expect(await work()).toMatchObject({ outcome: "failed" });
    const second = await approve("p2");
    const answers = [await work(), await work()];
    expect(answers.map((result) => (result._tag === "Ran" ? result.taken.task.id : "idle")).toSorted()).toEqual([first, second].toSorted());
    expect(await endOf(first)).toBe("acknowledged");
    expect(await endOf(second)).toBe("alreadyApproved");
    expect(await lastRunOf(second)).toMatchObject({ note: `taken up by ${first}` });
  }, 60_000);

  test("take the plan over from an approval that failed, and the next is told the new holder took it up", async () => {
    const { work, approve, endOf, lastRunOf } = await organization();
    const first = await approve("p3");
    failing.add(first);
    for (let turn = 0; turn < 4; turn += 1) if ((await endOf(first)) !== "failed") await work();
    expect(await endOf(first)).toBe("failed");
    const second = await approve("p3");
    await work();
    expect(await endOf(second)).toBe("acknowledged");
    const third = await approve("p3");
    await work();
    expect(await endOf(third)).toBe("alreadyApproved");
    expect(await lastRunOf(third)).toMatchObject({ note: `taken up by ${second}` });
  }, 60_000);
});

describe("a claim", () => {
  test("is refused to a step whose access doesn't list its own workflow to write, whose run fails saying so", async () => {
    const { app, component, work, lastErrorOf } = await organization();
    const task = await app.mutation(component.tasks.create, { workflow: NAME, fields: { plan: "p" }, event: "peek" });
    expect(await work()).toMatchObject({ outcome: "failed" });
    expect(await lastErrorOf(task)).toContain(`step peek of ${NAME} may not write tasks of ${NAME}: its access lists no workflow to write`);
  }, 60_000);

  test("is refused for a run of another workflow, for a run that ended, and for a key too long or empty", async () => {
    const { approve, take, claim, complete } = await organization();
    await approve("p4");
    const { run } = await take();
    await expect(claim({ run, key: "k", workflow: "elsewhere" })).rejects.toMatchObject(refusal("RunNotYours", "that run isn't of this workflow"));
    const tooLong = refusal("WorkerRefused", `a key is 1 to ${MAX_CLAIM_KEY} characters`);
    await expect(claim({ run, key: "x".repeat(MAX_CLAIM_KEY + 1), workflow: NAME })).rejects.toMatchObject(tooLong);
    await expect(claim({ run, key: "", workflow: NAME })).rejects.toMatchObject(tooLong);
    // Characters, not bytes: each of these is two bytes.
    expect(await claim({ run, key: "é".repeat(MAX_CLAIM_KEY), workflow: NAME })).toEqual({ kind: "held" });
    await complete(run);
    await expect(claim({ run, key: "k", workflow: NAME })).rejects.toMatchObject(refusal("StepRunNotRunning", `run ${run} of ${NAME} is ended, not running`));
  }, 60_000);

  test("is refused by an organization whose workflow functions offer none, and a step's claim fails saying so", async () => {
    const { approve, take, claim, work, lastErrorOf } = await organization({ ...workflowReferences, maybeClaimKey: Option.none() });
    await approve("p5");
    const { run } = await take();
    await expect(claim({ run, key: "k", workflow: NAME })).rejects.toMatchObject(refusal("WorkerRefused", "this organization offers no claim of a key"));
    const task = await approve("p5");
    expect(await work()).toMatchObject({ outcome: "failed" });
    expect(await lastErrorOf(task)).toContain("this organization offers no claim of a key");
  }, 60_000);
});
