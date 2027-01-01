import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { readActivityFinished, readActivityNow } from "../../component/activity";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import { fieldOf, noReads, recordRangeReads, type Reads, touches } from "../read-ranges";
import { found } from "../present";
import { modules } from "./modules";

/**
 * What a workflow page's two reads cost (`steps.activityNow`, `steps.activityFinished`), as Convex bills them: the
 * documents one run reads, and which writes touch a range it read, so that a followed query would run again. A page
 * follows `activityNow`, so it must read the same however much history there is; it reads `activityFinished` once per
 * five minutes, and it must read only what finished.
 */

afterEach(() => {
  setSystemTime();
});

const workflow = "page";
const START = Date.parse("2026-12-20T00:00:00Z");
/** More rows than any table here holds, so a snapshot sees all of them. */
const SNAPSHOT_ROWS = 1_000;

/** Work ends a task, or parks it in front of Idle, which no worker takes, so it waits there for as long as a test needs. */
const lines = [
  { from: { event: "arrive" }, to: { step: "work" } },
  { from: { step: "work", endState: "done" }, to: { end: "done" } },
  { from: { step: "work", endState: "parked" }, to: { step: "idle" } },
  { from: { step: "idle", endState: "released" }, to: { end: "done" } },
] as const;
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [
    { id: "work", kind: "code", endStates: ["done", "parked"] },
    { id: "idle", kind: "code", endStates: ["released"] },
  ],
  endStates: ["done"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 4 },
};

const started = async () => {
  setSystemTime(new Date(START));
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph });
  return backend;
};
type Backend = Awaited<ReturnType<typeof started>>;

const minutesLater = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));
const create = (backend: Backend, item: string) => backend.mutation(api.tasks.create, { workflow, fields: { item } });
const TAKE_WORK = { worker: "laptop", steps: [{ workflow, step: "work" }], leaseMs: 600_000 };
const takeWork = async (backend: Backend) => found(backend.mutation(api.worker.take, TAKE_WORK));
const complete = (backend: Backend, run: Id<"stepRuns">, endState: string) => backend.mutation(api.worker.complete, { run, workflow, endState });

/** Three tasks parked in front of Idle and one running in Work: the live queues every read below sees. */
const withLiveTasks = async (backend: Backend) => {
  for (const item of ["a", "b", "c"]) {
    await create(backend, item);
    await complete(backend, (await takeWork(backend)).run, "parked");
    minutesLater(1);
  }
  await create(backend, "running");
  return takeWork(backend);
};

/** `count` tasks taken through Work to `done`, a few minutes apart. */
const finishTasks = async (backend: Backend, count: number) => {
  for (let index = 0; index < count; index++) {
    await create(backend, `finished ${index}`);
    await complete(backend, (await takeWork(backend)).run, "done");
    minutesLater(7);
  }
};

const readNow = async (backend: Backend) => {
  const reads = noReads();
  await backend.run(({ db }) => readActivityNow(recordRangeReads(db, reads), { workflow }));
  return reads;
};
const readFinished = async (backend: Backend, asOf: number) => {
  const reads = noReads();
  await backend.run(({ db }) => readActivityFinished(recordRangeReads(db, reads), { workflow, asOf }));
  return reads;
};

/** How many ranges a run read in each table, and how many documents they returned. */
const costOf = (reads: Reads) =>
  Object.fromEntries(
    [...new Set(reads.ranges.map((range) => range.table))].sort().map((table) => {
      const inTable = reads.ranges.filter((range) => range.table === table);
      return [table, { ranges: inTable.length, documents: inTable.reduce((sum, range) => sum + range.documents.length, 0) }];
    }),
  );
const documentsIn = (reads: Reads, table: string) => reads.ranges.filter((range) => range.table === table).flatMap((range) => range.documents);

test("the live read costs the same with a week of finished tasks as with none", async () => {
  const backend = await started();
  await withLiveTasks(backend);
  const before = costOf(await readNow(backend));
  await finishTasks(backend, 40);
  const after = await readNow(backend);
  expect(costOf(after)).toEqual(before);
  // Three waiting flows and the running one, and the running one's run: nothing of the forty.
  expect(documentsIn(after, "flows")).toHaveLength(4);
  expect(documentsIn(after, "stepRuns")).toHaveLength(1);
  // The history read, by contrast, grows with it: forty flows and their forty runs.
  const finished = await readFinished(backend, Date.now());
  expect(documentsIn(finished, "flows")).toHaveLength(40);
  expect(documentsIn(finished, "stepRuns")).toHaveLength(40);
});

test("the history read reads no unfinished flow, nor any run of one", async () => {
  const backend = await started();
  await finishTasks(backend, 5);
  await withLiveTasks(backend);
  const reads = await readFinished(backend, Date.now());
  const flows = documentsIn(reads, "flows");
  expect(flows).toHaveLength(5);
  expect(flows.map((flow) => fieldOf(flow, "place"))).toEqual(Array.from({ length: 5 }, () => Option.some("end:done")));
  const finishedFlows = new Set(flows.flatMap((flow) => Option.toArray(fieldOf(flow, "_id"))));
  const runs = documentsIn(reads, "stepRuns");
  expect(runs).toHaveLength(5);
  expect(runs.every((run) => Option.exists(fieldOf(run, "flow"), (flow) => finishedFlows.has(flow)))).toBe(true);
  expect(reads.ids).toEqual([]);
});

/** Every row of the tables the history read reads, by table. */
const snapshot = (backend: Backend) =>
  backend.run(async ({ db }) => {
    const rows = [
      ...(await db.query("workflows").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "workflows", row })),
      ...(await db.query("flows").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "flows", row })),
      ...(await db.query("stepRuns").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "stepRuns", row })),
      ...(await db.query("importSources").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "importSources", row })),
      ...(await db.query("tasks").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "tasks", row })),
    ];
    return rows.map(({ table, row }) => ({ table, id: String(row._id), row: { ...row }, json: JSON.stringify(row) }));
  });
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/** Each version of each row a write inserted, deleted or changed: the version before it and the one after. */
const changedVersions = (before: Snapshot, after: Snapshot) => {
  const versionsOf = (rows: Snapshot, others: Snapshot) =>
    rows.filter((row) => !others.some((other) => other.id === row.id && other.json === row.json)).map(({ table, row }) => ({ table, row }));
  return [...versionsOf(before, after), ...versionsOf(after, before)];
};

/** Whether `write` changes a row the history read read, as of the end of the current five-minute step. */
const touchesHistory = async (backend: Backend, write: () => Promise<unknown>) => {
  const reads = await readFinished(backend, Date.now() + 300_000);
  const before = await snapshot(backend);
  await write();
  return touches(reads, changedVersions(before, await snapshot(backend)));
};

test("a task finishing touches what the history read read; a take, a queue move or a new task doesn't", async () => {
  const backend = await started();
  await finishTasks(backend, 3);
  await withLiveTasks(backend);
  // A new task arriving.
  expect(await touchesHistory(backend, () => create(backend, "next"))).toBe(false);
  // A take: the flow moves from its line into Work, and its run starts.
  expect(await touchesHistory(backend, () => takeWork(backend))).toBe(false);
  // A run that ends into another queue: the flow moves from Work onto the line in front of Idle.
  await create(backend, "to park");
  const parking = await takeWork(backend);
  expect(await touchesHistory(backend, () => complete(backend, parking.run, "parked"))).toBe(false);
  // A task moved by hand from one queue to another: from in front of Idle back in front of Work.
  const idleLine = `line:${lineIdOf(lines[2])}`;
  const parked = await found(
    backend.run(({ db }) =>
      db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow).eq("place", idleLine))
        .first(),
    ),
  );
  expect(await touchesHistory(backend, () => backend.mutation(api.tasks.moveTo, { workflow, task: parked.task, step: "work" }))).toBe(false);
  // A task finishing: its flow reaches the end, inside the week the read covered.
  const finishing = await takeWork(backend);
  expect(await touchesHistory(backend, () => complete(backend, finishing.run, "done"))).toBe(true);
});
