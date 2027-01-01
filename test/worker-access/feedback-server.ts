import { authorizeWorkerFor, sessionFor } from "../sessions";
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
import type { DataModel, Id } from "../../component/_generated/dataModel";
import { type DatabaseReader, query } from "../../component/_generated/server";
import platformSchema from "../../component/schema";
import * as componentTasks from "../../component/tasks";
import { TaskSchema, WORKER_ACCESS_DEFAULTS, Workflow, workerFunctions, workerHttp, workerTables, type WorkerAccessInput } from "../../src";
import { taskFileValidator } from "../../src/graph";
import { modules } from "../component/modules";
import { workflowOf } from "../components";
import { type Read, recordReads } from "../reads";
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
export const intake = {
  issuer: "https://api.jive.sh",
  subject: "account-1",
  organization: "acme",
  purpose: "intake",
  device: "d1",
  deviceName: "laptop",
  workflows: ["refine"],
};
export const work = { ...intake, purpose: "work" };
/** The same account's other machine: an intake token of its own, for a device that added nothing. */
export const otherMachine = { ...intake, device: "d2", deviceName: "desktop" };
export const ITEM = "2026-12-26T20-38-46-verify-routing-against-visible-history";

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

/** A component's `db` reader that records each read, by table: its index reads (`recordReads`) and its reads of a task by id. */
const countedReader = (db: DatabaseReader, reads: Array<Read>): DatabaseReader => {
  const recorded = recordReads(db, reads);
  return new Proxy(recorded, {
    get(obj, prop, receiver) {
      if (prop !== "get") return Reflect.get(obj, prop, receiver);
      // The read itself is handed back as it is: only what it found is recorded.
      return async (id: Id<"tasks">) => {
        const reading = db.get(id);
        const rows = Option.toArray(Option.fromNullOr(await reading));
        reads.push({ table: "tasks", documents: rows.length, bytes: rows.reduce((sum, row) => sum + JSON.stringify(row).length, 0) });
        return reading;
      };
    },
  });
};

/** How an organization's server retracts feedback: the ends its workflow has, and whether it withdraws tasks. */
interface Retracting {
  readonly endStates: ReadonlyArray<string>;
  readonly withdraws: boolean;
}
export const RETRACTING: Retracting = { endStates: ["retracted"], withdraws: true };

/**
 * An organization's server with the real component behind its workflow functions, and the feedback routes mounted,
 * telling feedback status unless `tellsStatus` is false. The component's `tasks.status` records what it reads, and the
 * organization's `taskStatus` each task it is asked about.
 */
export async function organization(input: Retracting = RETRACTING, { tellsStatus }: { readonly tellsStatus: boolean } = { tellsStatus: true }) {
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
      maybeTaskStatus: Option.filter(Option.some(makeFunctionReference<"query">("workflows:taskStatus")), () => tellsStatus),
    },
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  router.route({ path: "/worker/feedback/retract", method: "POST", handler: routes.retractFeedback });
  router.route({ path: "/worker/feedback", method: "GET", handler: routes.feedbackStatus });
  const component = (_ctx: unknown) => workflowOf(components, "refine");
  const statusCalls: Array<string> = [];
  const reads: Array<Read> = [];
  const app = convexTest(defineSchema({ ...workerTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/http.ts": async () => ({ default: router }),
    "./convex/workers.ts": async () => functions,
    "./convex/workflows.ts": async () => ({
      register: internalMutationGeneric({ args: {}, handler: async (ctx) => ctx.runMutation(component(ctx).workflows.register, { graph: workflow.graph }) }),
      createTask: internalMutationGeneric({
        args: { workflow: v.string(), fields: v.any(), event: v.optional(v.string()), files: v.array(taskFileValidator) },
        handler: async (ctx, args) => {
          const fields: unknown = args.fields;
          return ctx.runMutation(component(ctx).tasks.create, { workflow: args.workflow, fields, files: args.files });
        },
      }),
      workflow: internalQueryGeneric({ args: { workflow: v.string() }, handler: async (ctx, args) => ctx.runQuery(component(ctx).workflows.get, args) }),
      task: internalQueryGeneric({
        args: { workflow: v.string(), task: v.string() },
        handler: async (ctx, args) => ctx.runQuery(component(ctx).tasks.get, { task: args.task }),
      }),
      taskStatus: internalQueryGeneric({
        args: { workflow: v.string(), task: v.string() },
        handler: async (ctx, args) => {
          statusCalls.push(args.task);
          return ctx.runQuery(component(ctx).tasks.status, { task: args.task });
        },
      }),
      withdrawTask: internalMutationGeneric({
        args: { workflow: v.string(), task: v.string(), endState: v.string(), note: v.string() },
        handler: async (ctx, { task, endState, note }) => ctx.runMutation(component(ctx).tasks.withdraw, { task, endState, note }),
      }),
    }),
  });
  const counted = {
    ...modules,
    "./seed.ts": async () => ({ runs: seedRuns }),
    "./tasks.ts": async () => ({
      ...componentTasks,
      status: query({
        args: { task: v.string() },
        handler: async (ctx, args) => {
          const maybeStatus = await componentTasks.readTaskStatus(countedReader(ctx.db, reads), args.task);
          if (Option.isNone(maybeStatus)) return;
          return maybeStatus.value;
        },
      }),
    }),
  };
  const platform = app.registerComponent<ComponentApi>("refine", platformSchema, counted);
  const seeding = Option.getOrThrow(Option.liftPredicate(platform, isSeeding));
  await app.mutation(makeFunctionReference<"mutation">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});
  const post = async (identity: object, path: string, body: object) => {
    const response = await app.fetch(path, { headers: { "x-jive-session-token": sessionFor(identity) }, method: "POST", body: JSON.stringify(body) });
    const answered: unknown = await response.json();
    return { status: response.status, body: answered };
  };
  const add = async (item = ITEM) =>
    Schema.decodeUnknownSync(Schema.Struct({ task: Schema.String }))((await post(intake, "/worker/feedback", { item, text: "sent by mistake" })).body).task;
  const retract = (item = ITEM, identity: object = intake) => post(identity, "/worker/feedback/retract", { item });
  /** `GET /worker/feedback?item=`, as the machine of `identity` asks it. */
  const status = async (item = ITEM, identity: object = intake) => {
    const response = await app.fetch(`/worker/feedback?item=${encodeURIComponent(item)}`, { headers: { "x-jive-session-token": sessionFor(identity) } });
    const body: unknown = await response.json();
    return { status: response.status, body };
  };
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
  /** What one call made the platform do: the tasks the organization's `taskStatus` was asked about, and what `tasks.status` read. */
  const measured = async <Answer>(call: () => Promise<Answer>) => {
    statusCalls.length = 0;
    reads.length = 0;
    const answer = await call();
    const documentsOf = (table: string) => reads.filter((one) => one.table === table).reduce((sum, one) => sum + one.documents, 0);
    const tables = [...new Set(reads.map((one) => one.table))].sort();
    return { answer, statusCalls: [...statusCalls], documents: Object.fromEntries(tables.map((table) => [table, documentsOf(table)])) };
  };
  return { app, add, retract, status, take, taken, complete, read, runsOf, measured };
}
