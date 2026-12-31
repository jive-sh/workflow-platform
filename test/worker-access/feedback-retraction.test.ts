import { authorizeWorkerFor, sessionFor } from "../sessions";
import { expect, test } from "bun:test";
import {
  componentsGeneric,
  defineSchema,
  httpRouter,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  type FunctionReference,
  type MutationBuilder,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Predicate, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import type { DataModel } from "../../component/_generated/dataModel";
import { MOST_TASK_RUNS } from "../../component/tasks";
import platformSchema from "../../component/schema";
import { TaskSchema, WORKER_ACCESS_DEFAULTS, Workflow, workerFunctions, workerHttp, workerTables, type WorkerAccessInput } from "../../src";
import { modules } from "../component/modules";
import { workflowOf } from "../components";
import { workflowReferences } from "./workflow-references";

const done = <const EndState extends string>(endState: EndState) =>
  function* () {
    return Workflow.outcome(endState);
  };
const acting = (title: string) =>
  Option.some({
    title,
    description: title,
    effects: [{ op: "action" as const, resource: "synced skill", name: "write" }],
    maybeQuestion: Option.none(),
    kind: "code" as const,
    classifiers: [] as const,
  });

/** Retire writes outside the platform, Draft doesn't, and Install does: as skill refinement's steps do. */
const refining = (endStates: ReadonlyArray<string>) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "refine",
    task: TaskSchema.make({ fields: Schema.Struct({ item: Schema.String, machine: Schema.String, earlierTries: Schema.Boolean }) }),
    endStates: ["installed", ...endStates],
    budgets: { agents: 0, cpu: 10 },
    events: { task: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      retire: step.code({ ...Workflow.STEP_DEFAULTS, maybeActivity: acting("Retire cases"), endStates: ["retired"], run: done("retired") }),
      draft: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["drafted"], run: done("drafted") }),
      install: step.code({ ...Workflow.STEP_DEFAULTS, maybeActivity: acting("Install"), endStates: ["installed"], run: done("installed") }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "task" }, to: { step: "retire" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "retire", endState: "retired" }, to: { step: "draft" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "drafted" }, to: { step: "install" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "install", endState: "installed" }, to: { end: "installed" } },
    ],
  });

const RETRACTION = {
  endState: "retracted",
  keepWhenEndedAs: ["installed"],
  changesThatStay: { retire: "the A/B cases it retired stay retired", install: "the skill files it wrote before it stopped stay as written" },
};
const intake = {
  issuer: "https://api.jive.sh",
  subject: "account-1",
  organization: "acme",
  purpose: "intake",
  device: "d1",
  deviceName: "laptop",
  workflows: ["refine"],
};
const work = { ...intake, purpose: "work" };
const ITEM = "2026-12-26T20-38-46-verify-routing-against-visible-history";

const componentMutation: MutationBuilder<DataModel, "public"> = mutationGeneric;
/** Records ended runs of Draft for a task, as a task that went through it again and again has: a module the test adds to the component. */
const seedRuns = componentMutation({
  args: { task: v.string(), count: v.number() },
  handler: async (ctx, { task, count }) => {
    const id = Option.getOrThrow(Option.fromNullOr(ctx.db.normalizeId("tasks", task)));
    const flow = Option.getOrThrow(
      Option.fromNullOr(
        await ctx.db
          .query("flows")
          .withIndex("by_task_started_by", (q) => q.eq("task", id))
          .first(),
      ),
    );
    for (let n = 0; n < count; n += 1) {
      await ctx.db.insert("stepRuns", {
        workflow: "refine",
        task: id,
        flow: flow._id,
        step: "draft",
        budget: "cpu",
        status: "ended",
        startedAt: n,
        endedAt: n + 1,
        endState: "drafted",
        takenFrom: { place: flow.place, enteredAt: flow.enteredAt },
        version: "v",
        call: n + 1,
        spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 },
        used: { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 },
        files: [],
        transcripts: [],
      });
    }
  },
});
/** A reference to a component answers every name it is asked for, so there is nothing in it to check. */
const isSeeding = (value: object): value is { readonly seed: { readonly runs: FunctionReference<"mutation", "internal", { task: string; count: number }> } } =>
  Predicate.isNotNullish(value);

/** An organization's server with the real component behind its workflow functions, and the feedback routes mounted. */
const USUAL = { endStates: ["retracted"], withdraws: true };
async function organization(input: { readonly endStates: ReadonlyArray<string>; readonly withdraws: boolean } = USUAL) {
  const components: Record<string, object> = componentsGeneric();
  const workflow = refining(input.endStates);
  const access: WorkerAccessInput = {
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor("refine")),
    organization: "acme",
    module: "workers",
    requirePackageVersionFor: [],
    maybeWorkerScopedPool: Option.none(),
    maybeFeedback: Option.some({
      workflow: "refine",
      textFile: "item.md",
      earlierTriesFile: "earlier-tries.md",
      fieldsOf: (fields) => fields,
      maybeRetraction: Option.some(RETRACTION),
    }),
    workflows: {
      ...workflowReferences,
      maybeWithdrawTask: Option.filter(Option.some(makeFunctionReference<"mutation">("workflows:withdrawTask")), () => input.withdraws),
    },
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  router.route({ path: "/worker/feedback/retract", method: "POST", handler: routes.retractFeedback });
  const component = (_ctx: unknown) => workflowOf(components, "refine");
  const app = convexTest(defineSchema({ ...workerTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/http.ts": async () => ({ default: router }),
    "./convex/workers.ts": async () => functions,
    "./convex/workflows.ts": async () => ({
      register: internalMutationGeneric({ args: {}, handler: async (ctx) => ctx.runMutation(component(ctx).workflows.register, { graph: workflow.graph }) }),
      createTask: internalMutationGeneric({
        args: { workflow: v.string(), fields: v.any(), event: v.optional(v.string()), files: v.optional(v.any()) },
        handler: async (ctx, args) => ctx.runMutation(component(ctx).tasks.create, { workflow: args.workflow, fields: args.fields, files: args.files }),
      }),
      workflow: internalQueryGeneric({ args: { workflow: v.string() }, handler: async (ctx, args) => ctx.runQuery(component(ctx).workflows.get, args) }),
      task: internalQueryGeneric({
        args: { workflow: v.string(), task: v.string() },
        handler: async (ctx, args) => ctx.runQuery(component(ctx).tasks.get, { task: args.task }),
      }),
      withdrawTask: internalMutationGeneric({
        args: { workflow: v.string(), task: v.string(), endState: v.string(), note: v.string() },
        handler: async (ctx, { task, endState, note }) => ctx.runMutation(component(ctx).tasks.withdraw, { task, endState, note }),
      }),
    }),
  });
  const platform = app.registerComponent<ComponentApi>("refine", platformSchema, { ...modules, "./seed.ts": async () => ({ runs: seedRuns }) });
  const seeding = Option.getOrThrow(Option.liftPredicate(platform, isSeeding));
  await app.mutation(makeFunctionReference<"mutation">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});
  const post = async (identity: object, path: string, body: object) => {
    const response = await app.fetch(path, { headers: { "x-jive-session-token": sessionFor(identity) }, method: "POST", body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const add = async (item = ITEM) =>
    Schema.decodeUnknownSync(Schema.Struct({ task: Schema.String }))((await post(intake, "/worker/feedback", { item, text: "sent by mistake" })).body).task;
  const retract = (item = ITEM, identity: object = intake) => post(identity, "/worker/feedback/retract", { item });
  const take = (step: string) => app.mutation(platform.worker.take, { worker: "d1", steps: [{ workflow: "refine", step }], leaseMs: 60_000 });
  const taken = async (step: string) =>
    Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(Option.getOrThrow(Option.fromNullOr(await take(step)))).run;
  const complete = (run: string, endState: string, maybeNote: Option.Option<string> = Option.none()) =>
    app.mutation(platform.worker.complete, {
      workflow: "refine",
      run,
      endState,
      ...Option.match(maybeNote, { onNone: () => ({}), onSome: (note) => ({ note }) }),
    });
  const read = async (task: string) =>
    Schema.decodeUnknownSync(Schema.Struct({ endedAs: Schema.optionalKey(Schema.String) }))(
      Option.getOrThrow(Option.fromNullOr(await app.query(platform.tasks.get, { task }))),
    );
  const runsOf = (task: string, count: number) => app.mutation(seeding.seed.runs, { task, count });
  return { app, add, retract, take, taken, complete, read, runsOf };
}

test("an item queued before its first step is found by its id and the delivering machine alone, and ends retracted", async () => {
  const org = await organization();
  const task = await org.add();
  // Nothing of the machine's own outbox is sent: only the item's id, under its intake token.
  expect(await org.retract()).toEqual({ status: 200, body: { outcome: "retracted", task, changesThatStay: [] } });
  expect(await org.read(task)).toEqual({ endedAs: "retracted" });
  expect(Option.fromNullOr(await org.take("retire"))).toEqual(Option.none());
});

test("the same request sent twice says it was already retracted and changes nothing", async () => {
  const org = await organization();
  const task = await org.add();
  await org.retract();
  expect(await org.retract()).toEqual({ status: 200, body: { outcome: "alreadyRetracted", task, at: expect.any(Number) } });
  expect(await org.read(task)).toEqual({ endedAs: "retracted" });
});

test("a task in a step that changes nothing outside ends retracted when that step ends, and names the step that already did", async () => {
  const org = await organization();
  const task = await org.add();
  await org.complete(await org.taken("retire"), "retired", Option.some("2 of 5 cases retired"));
  const draft = await org.taken("draft");
  expect(await org.retract()).toEqual({
    status: 200,
    body: {
      outcome: "retractedWhenStepEnds",
      task,
      step: "draft",
      changesThatStay: [{ step: "retire", title: "Retire cases", stays: "the A/B cases it retired stay retired", note: "2 of 5 cases retired" }],
    },
  });
  await org.complete(draft, "drafted");
  expect(await org.read(task)).toEqual({ endedAs: "retracted" });
  expect(Option.fromNullOr(await org.take("install"))).toEqual(Option.none());
});

test("a task in a step that changes something outside is refused until it ends, and an installed task is refused with what it installed", async () => {
  const org = await organization();
  const task = await org.add();
  await org.complete(await org.taken("retire"), "retired");
  await org.complete(await org.taken("draft"), "drafted");
  const install = await org.taken("install");
  expect(await org.retract()).toEqual({ status: 409, body: { outcome: "inStep", task, step: "install" } });
  await org.complete(install, "installed");
  expect(await org.retract()).toEqual({
    status: 409,
    body: { outcome: "ended", task, endedAs: "installed", at: expect.any(Number), fields: { item: ITEM, machine: "laptop", earlierTries: false } },
  });
  expect(await org.read(task)).toEqual({ endedAs: "installed" });
});

test("an unknown item, and another machine's item, are not found, and the item stays as it was", async () => {
  const org = await organization();
  const task = await org.add();
  expect(await org.retract("never-added")).toEqual({ status: 404, body: { outcome: "notFound" } });
  expect(await org.retract(ITEM, { ...intake, device: "d2", deviceName: "desktop" })).toEqual({ status: 404, body: { outcome: "notFound" } });
  expect(await org.read(task)).toEqual({});
  expect(await org.retract(ITEM, work)).toEqual({ status: 403, body: { refused: true, reason: "This worker's token doesn't allow this." } });
});

test.each([{ item: "" }, { item: "../../x" }, { item: "a b" }, { item: "x".repeat(161) }])(
  "a retraction under a name no machine gives one is refused, as adding one is: $item",
  async ({ item }) => {
    const org = await organization();
    const task = await org.add();
    expect(await org.retract(item)).toEqual({ status: 403, body: { refused: true, reason: "This worker's token doesn't allow this." } });
    expect(await org.read(task)).toEqual({});
  },
);

test("a body that names no item is refused as 400, and one larger than an item's id could need as 413", async () => {
  const org = await organization();
  const send = async (body: string) => {
    const response = await org.app.fetch("/worker/feedback/retract", { headers: { "x-jive-session-token": sessionFor(intake) }, method: "POST", body });
    return { status: response.status, body: await response.json() };
  };
  expect(await send("not json")).toEqual({ status: 400, body: { refused: true, reason: "not a feedback item's id" } });
  expect(await send(JSON.stringify({ task: "t1" }))).toEqual({ status: 400, body: { refused: true, reason: "not a feedback item's id" } });
  expect(await send(JSON.stringify({ item: "x".repeat(700) }))).toEqual({ status: 413, body: { refused: true, reason: "the request is too large" } });
});

test("a retraction racing a worker taking the task never lets it reach Install, whichever comes first", async () => {
  const first = await organization();
  const beforeTake = await first.add();
  await first.retract();
  expect(Option.fromNullOr(await first.take("retire"))).toEqual(Option.none());
  expect(await first.read(beforeTake)).toEqual({ endedAs: "retracted" });

  const second = await organization();
  const afterTake = await second.add();
  const retire = await second.taken("retire");
  // Retire writes outside, so the retraction waits for it; once it ends, the task waits before Draft and is withdrawn there.
  expect((await second.retract()).body).toEqual({ outcome: "inStep", task: afterTake, step: "retire" });
  await second.complete(retire, "retired");
  expect((await second.retract()).body).toMatchObject({ outcome: "retracted", task: afterTake });
  expect(Option.fromNullOr(await second.take("draft"))).toEqual(Option.none());
  expect(Option.fromNullOr(await second.take("install"))).toEqual(Option.none());
});

test("a registered version with no retracted end, or an organization that can't withdraw, retracts nothing and says so", async () => {
  const older = await organization({ endStates: [], withdraws: true });
  const task = await older.add();
  expect(await older.retract()).toEqual({
    status: 409,
    body: { outcome: "notRetractableYet", task, reason: "the registered version of refine has no final retracted end yet" },
  });
  expect(await older.read(task)).toEqual({});
  const without = await organization({ endStates: ["retracted"], withdraws: false });
  await without.add();
  expect(await without.retract()).toEqual({ status: 404, body: { refused: true, reason: "this organization doesn't retract feedback" } });
});

test("a task with more runs than one read gives is left as it is and the refusal says why, since what of them stays can't be told", async () => {
  const org = await organization();
  const task = await org.add();
  await org.runsOf(task, MOST_TASK_RUNS + 1);
  expect(await org.retract()).toEqual({
    status: 409,
    body: { refused: true, reason: "this item's task has more step runs than one read gives, so what of them stays can't be told" },
  });
  expect(await org.read(task)).toEqual({});
});

test("a task with as many runs as one read gives is retracted, naming what stays", async () => {
  const org = await organization();
  const task = await org.add();
  await org.runsOf(task, MOST_TASK_RUNS);
  expect((await org.retract()).body).toMatchObject({ outcome: "retracted", task });
});
