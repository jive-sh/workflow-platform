import { expect, test } from "bun:test";
import { mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api, internal } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import type { MutationCtx } from "../../component/_generated/server";
import { type DeletedRun, RELEASED_FILES_PER_TRANSACTION, releaseTranscripts } from "../../component/releasedFiles";
import schema from "../../component/schema";
import { lineIdOf, noSpend, nothingUsed, type TaskFile, type WorkflowGraph, type WorkforceHooks } from "../../src/graph";
import { type Read, recordReads } from "../reads";
import { optionalField } from "../../src/optional-field";
import { nth } from "../present";
import { modules } from "./modules";

/*
 * The transcripts of the runs retention or `remove` deletes go to the organization's `releaseFiles` hook, queued in the
 * component with the workflow, task and id of their run. Nothing is queued without the hook, and a deletion that releases
 * nothing reads nothing and schedules nothing.
 */

const workflow = "kept";
const graph: WorkflowGraph = {
  name: workflow,
  events: [
    { id: "arrive", kind: "task" },
    { id: "tick", kind: "timer", everyMs: 60_000, fields: {} },
  ],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: [
    { from: { event: "arrive" }, to: { step: "check" } },
    { from: { event: "tick" }, to: { step: "check" } },
    { from: { step: "check", endState: "ok" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};
const place = `line:${lineIdOf({ from: { event: "arrive" }, to: { step: "check" } })}`;

const RELEASE = "workforce:releaseFiles";
const WITHOUT_RELEASE: WorkforceHooks = { startSubWorkflowTasks: "workforce:start", subWorkflowTaskEnded: "workforce:ended" };
const WITH_RELEASE: WorkforceHooks = { ...WITHOUT_RELEASE, releaseFiles: RELEASE };

/** The organization's hook, which these tests only see scheduled: the organization's own tests run it. */
const releaseFiles = mutationGeneric({ args: { workflow: v.string() }, handler: async () => {} });

const transcriptsOf = (...refs: ReadonlyArray<string>): Array<TaskFile> => refs.map((ref) => ({ name: `${ref}.jsonl`, ref }));

const registered = async (hooks: WorkforceHooks) => {
  const backend = convexTest(schema, { ...modules, "./workforce.ts": async () => ({ releaseFiles }) });
  await backend.mutation(api.workflows.register, { graph, hooks });
  return backend;
};
type Backend = Awaited<ReturnType<typeof registered>>;

/** A task that ended, started by `startedBy`, with its flow at its end. */
const endedTask = async (ctx: MutationCtx, startedBy: string, files: ReadonlyArray<TaskFile> = []) => {
  const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [...files], endedAs: "done" });
  return { task, flow: await ctx.db.insert("flows", { workflow, task, startedBy, place: "end:done", enteredAt: 0 }) };
};
/** A run of that task that ended at 9, with these transcripts. */
const ranWith = (ctx: MutationCtx, of: { readonly task: Id<"tasks">; readonly flow: Id<"flows"> }, transcripts: Array<TaskFile>) =>
  ctx.db.insert("stepRuns", {
    ...of,
    workflow,
    step: "check",
    budget: "cpu",
    status: "ended",
    call: 1,
    version: "v",
    startedAt: 0,
    endedAt: 9,
    takenFrom: { place, enteredAt: 0 },
    spend: noSpend,
    used: nothingUsed,
    files: [],
    transcripts,
  });

/** What the component has queued for the organization, oldest first. */
const queued = (backend: Backend) =>
  backend.run(async ({ db }) => {
    const rows = await db.query("releasedFiles").withIndex("by_creation_time").take(256);
    return rows.map((row) => ({ workflow: row.workflow, task: row.task, ref: row.ref, ...optionalField("run", Option.fromUndefinedOr(row.run)) }));
  });
/** Every `releaseFiles` hook scheduled, run or not, with what it was scheduled with. */
const releasesScheduled = (backend: Backend) =>
  backend.run(async ({ db }) => {
    const jobs = await db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256);
    return jobs.filter(({ name }) => name === RELEASE).map(({ args }) => args[0]);
  });

test("retention queues a deleted run's transcripts with its workflow, task and id, and schedules the hook only while the queue was empty", async () => {
  const backend = await registered(WITH_RELEASE);
  const { task, runs } = await backend.run(async (ctx) => {
    const ended = await endedTask(ctx, "arrive");
    return { task: ended.task, runs: [await ranWith(ctx, ended, transcriptsOf("a", "b")), await ranWith(ctx, ended, transcriptsOf("c"))] };
  });
  expect(await backend.mutation(internal.retention.deleteRuns, { runs: runs.slice(0, 1), before: 10 })).toBe(1);
  expect(await queued(backend)).toEqual([
    { workflow, task, ref: "a", run: nth(runs, 0) },
    { workflow, task, ref: "b", run: nth(runs, 0) },
  ]);
  expect(await releasesScheduled(backend)).toEqual([{ workflow }]);
  expect(await backend.mutation(internal.retention.deleteRuns, { runs: runs.slice(1), before: 10 })).toBe(1);
  expect(await queued(backend)).toHaveLength(3);
  expect(await releasesScheduled(backend)).toEqual([{ workflow }]);
});

test("a workflow registered without the hook queues nothing and schedules nothing: its transcripts stay", async () => {
  const backend = await registered(WITHOUT_RELEASE);
  const run = await backend.run(async (ctx) => ranWith(ctx, await endedTask(ctx, "arrive"), transcriptsOf("a")));
  expect(await backend.mutation(internal.retention.deleteRuns, { runs: [run], before: 10 })).toBe(1);
  expect(await queued(backend)).toEqual([]);
  expect(await releasesScheduled(backend)).toEqual([]);
});

test("retention queues the transcripts of a turn task's runs when it deletes the task", async () => {
  const backend = await registered(WITH_RELEASE);
  const { task, run } = await backend.run(async (ctx) => {
    const ended = await endedTask(ctx, "tick");
    return { task: ended.task, run: await ranWith(ctx, ended, transcriptsOf("a")) };
  });
  expect(await backend.mutation(internal.retention.deleteTurnTasks, { workflow, tasks: [task] })).toEqual({ tasks: 1, runs: 1 });
  expect(await queued(backend)).toEqual([{ workflow, task, ref: "a", run }]);
  expect(await releasesScheduled(backend)).toEqual([{ workflow }]);
});

test("removing a workflow queues the transcripts of every run it deletes", async () => {
  const backend = await registered(WITH_RELEASE);
  const { task, runs } = await backend.run(async (ctx) => {
    const ended = await endedTask(ctx, "arrive");
    return { task: ended.task, runs: [await ranWith(ctx, ended, transcriptsOf("a")), await ranWith(ctx, ended, transcriptsOf("b"))] };
  });
  await backend.mutation(api.workflows.remove, { workflow });
  expect(await queued(backend)).toEqual([
    { workflow, task, ref: "a", run: nth(runs, 0) },
    { workflow, task, ref: "b", run: nth(runs, 1) },
  ]);
  expect(await releasesScheduled(backend)).toEqual([{ workflow }]);
});

test("the organization takes the oldest files a batch at a time, and hears when more are queued", async () => {
  const backend = await registered(WITH_RELEASE);
  const count = RELEASED_FILES_PER_TRANSACTION + 1;
  await backend.run(async ({ db }) => {
    for (let index = 0; index < count; index += 1) await db.insert("releasedFiles", { workflow, task: "gone", ref: `ref-${index}`, run: "r1" });
  });
  const first = await backend.mutation(api.retention.takeReleasedFiles, {});
  expect(first.more).toBe(true);
  expect(first.files.map(({ ref }) => ref)).toEqual(Array.from({ length: RELEASED_FILES_PER_TRANSACTION }, (_, index) => `ref-${index}`));
  expect(await backend.mutation(api.retention.takeReleasedFiles, {})).toEqual({
    files: [{ workflow, task: "gone", ref: `ref-${RELEASED_FILES_PER_TRANSACTION}`, run: "r1", taskGone: true }],
    more: false,
  });
  expect(await queued(backend)).toEqual([]);
});

test("a file its task still names is dropped from the queue and never handed over, whatever its run reported it as", async () => {
  const backend = await registered(WITH_RELEASE);
  const task = await backend.run(async (ctx) => {
    const ended = await endedTask(ctx, "arrive", [{ name: "report.md", ref: "shared" }]);
    return ended.task;
  });
  await backend.run(async ({ db }) => {
    await db.insert("releasedFiles", { workflow, task, ref: "shared", run: "r1" });
    await db.insert("releasedFiles", { workflow, task, ref: "own", run: "r1" });
  });
  expect(await backend.mutation(api.retention.takeReleasedFiles, {})).toEqual({
    files: [{ workflow, task, ref: "own", run: "r1", taskGone: false }],
    more: false,
  });
  expect(await queued(backend)).toEqual([]);
});

test("a file is handed over with whether its task is gone, with all its runs, and one 8.6.0 queued without a run", async () => {
  const backend = await registered(WITH_RELEASE);
  const task = await backend.run(async (ctx) => (await endedTask(ctx, "arrive")).task);
  const gone = await backend.run(async (ctx) => {
    const ended = await endedTask(ctx, "tick");
    await ctx.db.delete(ended.task);
    return ended.task;
  });
  await backend.run(async ({ db }) => {
    await db.insert("releasedFiles", { workflow, task, ref: "a", run: "r1" });
    await db.insert("releasedFiles", { workflow, task: gone, ref: "b", run: "r2" });
    await db.insert("releasedFiles", { workflow, task, ref: "c" });
    await db.insert("releasedFiles", { workflow, task: "not an id", ref: "d" });
  });
  expect(await backend.mutation(api.retention.takeReleasedFiles, {})).toEqual({
    files: [
      { workflow, task, ref: "a", run: "r1", taskGone: false },
      { workflow, task: gone, ref: "b", run: "r2", taskGone: true },
      { workflow, task, ref: "c", taskGone: false },
      { workflow, task: "not an id", ref: "d", taskGone: true },
    ],
    more: false,
  });
});

test("registering again starts the hook where files wait with none scheduled, and only then", async () => {
  const backend = await registered(WITH_RELEASE);
  await backend.mutation(api.workflows.register, { graph, hooks: WITH_RELEASE });
  expect(await releasesScheduled(backend)).toEqual([]);
  await backend.run(({ db }) => db.insert("releasedFiles", { workflow, task: "gone", ref: "a" }));
  await backend.mutation(api.workflows.register, { graph, hooks: WITHOUT_RELEASE });
  expect(await releasesScheduled(backend)).toEqual([]);
  await backend.mutation(api.workflows.register, { graph, hooks: WITH_RELEASE });
  expect(await releasesScheduled(backend)).toEqual([{ workflow }]);
});

test("a retention pass that deletes runs with no transcripts queues nothing and schedules nothing", async () => {
  const backend = await registered(WITH_RELEASE);
  const runs = await backend.run(async (ctx) => {
    const ended = await endedTask(ctx, "arrive");
    return [await ranWith(ctx, ended, []), await ranWith(ctx, ended, [])];
  });
  expect(await backend.mutation(internal.retention.deleteRuns, { runs, before: 10 })).toBe(2);
  expect(await queued(backend)).toEqual([]);
  expect(await releasesScheduled(backend)).toEqual([]);
});

test.each([
  { name: "no runs", runs: [], hooks: WITH_RELEASE, asksHook: 0, reads: [] },
  { name: "runs with no transcripts", runs: [{ run: "r1", task: "t1", transcripts: [] }], hooks: WITH_RELEASE, asksHook: 0, reads: [] },
  {
    name: "transcripts of a workflow without the hook",
    runs: [{ run: "r1", task: "t1", transcripts: transcriptsOf("a") }],
    hooks: WITHOUT_RELEASE,
    asksHook: 1,
    reads: [],
  },
  {
    name: "transcripts with the hook",
    runs: [{ run: "r1", task: "t1", transcripts: transcriptsOf("a") }],
    hooks: WITH_RELEASE,
    asksHook: 1,
    reads: [{ table: "releasedFiles", documents: 0, bytes: 0 }],
  },
])("releasing $name reads only what it must", async ({ runs, hooks, asksHook, reads: expected }) => {
  const backend = await registered(hooks);
  const reads: Array<Read> = [];
  let asked = 0;
  await backend.run(async (ctx) => {
    const released: ReadonlyArray<DeletedRun> = runs;
    await releaseTranscripts(
      { db: recordReads(ctx.db, reads), scheduler: ctx.scheduler },
      {
        workflow,
        runs: released,
        findHook: () => {
          asked += 1;
          return Promise.resolve(Option.fromUndefinedOr(hooks.releaseFiles));
        },
      },
    );
  });
  expect({ asked, reads }).toEqual({ asked: asksHook, reads: [...expected] });
});
