import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { api, internal } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import { TaskSchema, Workflow } from "../../src";
import { nulls } from "../nulls";
import { found, nth } from "../present";
import { modules } from "./modules";

/**
 * An operator's move of a task to a step (`Engine.moveTaskTo`, `tasks.moveTo`): where it waits, what reads and takes see
 * it, what it refuses, and the task list and note pages the CLI reads beside it (`tasks.list`, `tasks.notesPage`).
 */

afterEach(() => {
  setSystemTime();
});

const workflow = "refine";
const lines = [
  { from: { event: "arrive" }, to: { step: "draft" } },
  { from: { event: "again" }, to: { step: "draft" } },
  { from: { step: "draft", endState: "drafted" }, to: { step: "review" } },
  { from: { step: "draft", endState: "failed" }, to: { end: "failed" } },
  { from: { step: "review", endState: "approved" }, to: { end: "done" } },
] as const;
/** Draft has two lines into it, so a task moved there waits in its manual-entry queue; Review has one. */
const graph: WorkflowGraph = {
  name: workflow,
  events: [
    { id: "arrive", kind: "task" },
    { id: "again", kind: "request" },
  ],
  steps: [
    { id: "draft", kind: "code", endStates: ["drafted", "failed"], retries: { limit: 5, delayMs: 60_000, giveUp: "failed" } },
    { id: "review", kind: "code", endStates: ["approved"] },
  ],
  endStates: ["done", "failed", "retracted"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 2 },
};
const other: WorkflowGraph = { ...graph, name: "other" };
const reviewLine = `line:${lineIdOf(nth(lines, 2))}`;

const started = async () => {
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph });
  return backend;
};
type Backend = Awaited<ReturnType<typeof started>>;

const create = (backend: Backend, item: string) => backend.mutation(api.tasks.create, { workflow, fields: { item } });
const take = (backend: Backend, step: string) => backend.mutation(api.worker.take, { worker: "laptop", steps: [{ workflow, step }], leaseMs: 60_000 });
const move = (backend: Backend, task: string, step: string) => backend.mutation(api.tasks.moveTo, { workflow, task, step });
const placesOf = async (backend: Backend, task: string) => (await found(backend.query(api.tasks.get, { task }))).places.map(({ place }) => place);

/** Takes the task through Draft and Review, so it ends at `done`. */
const finish = async (backend: Backend, note: string) => {
  const drafted = await found(take(backend, "draft"));
  await backend.mutation(api.worker.complete, { run: drafted.run, workflow, endState: "drafted", note });
  const reviewed = await found(take(backend, "review"));
  await backend.mutation(api.worker.complete, { run: reviewed.run, workflow, endState: "approved" });
  return drafted.task.id;
};

/** Every row the component keeps, so a test can say that a call changed none of them. */
const everyRow = (backend: Backend) =>
  backend.run(async ({ db }) => ({
    tasks: await db.query("tasks").collect(),
    flows: await db.query("flows").collect(),
    stepRuns: await db.query("stepRuns").collect(),
    leases: await db.query("leases").collect(),
    taskNotes: await db.query("taskNotes").collect(),
    placeCounts: await db.query("placeCounts").collect(),
    streaks: await db.query("flowFailureStreaks").collect(),
    scheduled: (await db.system.query("_scheduled_functions").collect()).length,
  }));

test("a task moved to a step with several lines into it waits in its manual-entry queue, where every reader sees it and the step takes it", async () => {
  const backend = await started();
  await create(backend, "first");
  const task = await finish(backend, "drafted once");
  expect(await found(backend.query(api.tasks.get, { task }))).toMatchObject({ endedAs: "done" });

  expect(await move(backend, task, "draft")).toEqual({ status: "moved", step: "draft" });
  const read = await found(backend.query(api.tasks.get, { task }));
  expect(read.places.map(({ place }) => place)).toEqual(["manual:draft"]);
  expect(Option.fromUndefinedOr(read.endedAs)).toEqual(Option.none());
  // What a machine reads of where its task is (`tasks.status`) says it is queued for Draft.
  expect(await found(backend.query(api.tasks.status, { task }))).toEqual({ state: "queued", step: "draft" });

  const counts = await backend.query(api.workflows.counts, { workflow });
  expect(Option.fromUndefinedOr(counts.manual)).toEqual(Option.some([{ step: "draft", tasks: 1 }]));
  expect(counts.ends).toContainEqual({ end: "done", tasks: 0 });
  const inFront = await backend.query(api.places.tasksAt, { workflow, place: { inFrontOf: "draft" }, paginationOpts: { numItems: 10, ...nulls("cursor") } });
  expect(inFront.page.map((one) => one.task)).toEqual([task]);
  const listed = await backend.query(api.tasks.list, { workflow, paginationOpts: { numItems: 10, ...nulls("cursor") } });
  expect(listed.page.map(({ id, at }) => ({ id, at }))).toEqual([{ id: task, at: { manual: "draft" } }]);
  const foundTasks = await backend.query(api.tasks.find, { workflow, at: { inFrontOf: "draft" }, limit: 10 });
  expect(foundTasks.map(({ taskId, at }) => ({ taskId, at }))).toEqual([{ taskId: task, at: { manual: "draft" } }]);
  // A laptop's live wait, and the launcher's wake, see a task to take.
  expect((await found(backend.query(api.worker.waiting, { workflow, step: "draft" }))).heads).toHaveLength(1);
  expect(await backend.query(api.worker.hasMachineWork, { workflow, steps: [{ step: "draft", places: [`line:${lineIdOf(nth(lines, 0))}`] }] })).toBe(true);
  // The activity page's data shows it waiting in front of Draft.
  const runtime = await backend.query(api.steps.activityRuntime, { workflow, asOf: Date.now() });
  expect(Option.getOrThrow(Option.fromUndefinedOr(runtime.steps["draft"]))).toMatchObject({ queued: [expect.objectContaining({ id: task })] });

  const taken = await found(take(backend, "draft"));
  expect(taken.task.id).toBe(task);
  const runs = await backend.run(({ db }) => db.query("stepRuns").collect());
  expect(runs.filter((run) => run.status === "running").map((run) => run.takenFrom.place)).toEqual(["manual:draft"]);
  expect(await placesOf(backend, task)).toEqual(["step:draft"]);
  expect(Option.fromUndefinedOr((await backend.query(api.workflows.counts, { workflow })).manual)).toEqual(Option.none());
});

test("a task moved to a step with one line into it waits on that line, at the back, and its place in a loop starts over", async () => {
  const backend = await started();
  await create(backend, "first");
  const first = await found(take(backend, "draft"));
  await backend.mutation(api.worker.fail, { run: first.run, error: "broke" });
  const failed = nth(await backend.run(({ db }) => db.query("flows").collect()), 0);
  expect(Option.isSome(Option.fromUndefinedOr(failed.notBefore))).toBe(true);
  expect(await backend.run(({ db }) => db.query("flowFailureStreaks").collect())).toHaveLength(1);

  expect(await move(backend, first.task.id, "review")).toEqual({ status: "moved", step: "review" });
  const moved = nth(await backend.run(({ db }) => db.query("flows").collect()), 0);
  expect(moved).toMatchObject({ place: reviewLine, travelled: [] });
  // The retry delay it waited out and its failures in a row are gone: an operator asked for it now.
  expect(Option.fromUndefinedOr(moved.notBefore)).toEqual(Option.none());
  expect(Option.fromUndefinedOr(moved.resumeFrom)).toEqual(Option.none());
  expect(await backend.run(({ db }) => db.query("flowFailureStreaks").collect())).toEqual([]);
  expect((await found(take(backend, "review"))).task.id).toBe(first.task.id);
  const notes = await backend.query(api.tasks.notes, { task: first.task.id });
  expect(notes.map((one) => one.note)).toContain(`moved by hand to step review, from line:${lineIdOf(nth(lines, 0))}`);
});

test("a running task is refused with the step it is in, and every row stays exactly as it was", async () => {
  const backend = await started();
  const task = await create(backend, "busy");
  await found(take(backend, "draft"));
  const before = await everyRow(backend);
  expect(await move(backend, task, "review")).toEqual({ status: "running", step: "draft" });
  expect(await everyRow(backend)).toEqual(before);
});

test("a move and a take at the same moment: one sees the other's result, never half of it", async () => {
  // The task waits in front of Draft; one call moves it to Review while a worker takes from Draft.
  for (const order of ["move first", "take first"] as const) {
    const backend = await started();
    const task = await create(backend, "raced");
    const raced = async () => {
      if (order === "move first") {
        const [moved, maybeTaken] = await Promise.all([move(backend, task, "review"), take(backend, "draft").then(Option.fromNullOr)]);
        return { moved, maybeTaken };
      }
      const [maybeTaken, moved] = await Promise.all([take(backend, "draft").then(Option.fromNullOr), move(backend, task, "review")]);
      return { moved, maybeTaken };
    };
    const { moved, maybeTaken } = await raced();
    const places = await placesOf(backend, task);
    const runs = await backend.run(({ db }) => db.query("stepRuns").collect());
    // Either the move committed first, and Draft had nothing to give, or the take did, and the move was refused with no change.
    const outcome = moved.status === "moved" ? "moved" : "taken";
    const expected = {
      moved: { outcome, moved: { status: "moved" as const, step: "review" }, taken: Option.none(), places: [reviewLine], runs: 0 },
      taken: { outcome, moved: { status: "running" as const, step: "draft" }, taken: Option.some(task), places: ["step:draft"], runs: 1 },
    };
    expect({ outcome, moved, taken: Option.map(maybeTaken, ({ task: { id } }) => id), places, runs: runs.length }).toEqual(expected[outcome]);
  }
  // A take after the move takes it; a move after a take is refused with the step, as the running test shows.
  const backend = await started();
  const task = await create(backend, "sequenced");
  await finish(backend, "once");
  expect(await move(backend, task, "draft")).toEqual({ status: "moved", step: "draft" });
  expect((await found(take(backend, "draft"))).task.id).toBe(task);
  expect(await move(backend, task, "review")).toEqual({ status: "running", step: "draft" });
});

test("a failed run taken from the manual-entry queue waits there for its retry, and is taken from there again", async () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const backend = await started();
  await create(backend, "flaky");
  const task = await finish(backend, "once");
  await move(backend, task, "draft");
  const run = await found(take(backend, "draft"));
  await backend.mutation(api.worker.fail, { run: run.run, error: "broke" });
  const flow = nth(await backend.run(({ db }) => db.query("flows").collect()), 0);
  expect(flow).toMatchObject({ place: "manual:draft", resumeFrom: { step: "draft", place: "manual:draft" } });
  expect(Option.fromNullOr(await take(backend, "draft"))).toEqual(Option.none());
  setSystemTime(new Date("2027-01-01T00:02:00Z"));
  expect((await found(take(backend, "draft"))).task.id).toBe(task);
});

test("a task in a manual-entry queue counts toward the in-progress limit, which never holds it back", async () => {
  const backend = await started();
  await create(backend, "first");
  const task = await finish(backend, "once");
  await backend.mutation(api.workflows.setRunLimit, { workflow, limit: 1 });
  await move(backend, task, "draft");
  const held = await create(backend, "held");
  expect((await backend.query(api.workflows.counts, { workflow })).runLimit.inProgress).toBe(1);
  expect((await found(take(backend, "draft"))).task.id).toBe(task);
  expect(Option.fromNullOr(await take(backend, "draft"))).toEqual(Option.none());
  expect(await placesOf(backend, held)).toEqual([`line:${lineIdOf(nth(lines, 0))}`]);
});

test("what can't be moved safely is refused with its own reason, and a task of another workflow is no task", async () => {
  const backend = await started();
  await backend.mutation(api.workflows.register, { graph: other });
  const elsewhere = await backend.mutation(api.tasks.create, { workflow: "other", fields: { item: "theirs" } });
  expect(await move(backend, elsewhere, "draft")).toEqual({ status: "notFound" });
  expect(await move(backend, "no such task", "draft")).toEqual({ status: "notFound" });

  const withdrawn = await create(backend, "withdrawn");
  await backend.mutation(api.tasks.withdraw, { task: withdrawn, endState: "retracted", note: "not wanted" });
  expect(await move(backend, withdrawn, "draft")).toEqual({
    status: "refused",
    reason: "it was withdrawn to retracted, and no step starts for a withdrawn task again",
  });

  const parent = { workflow: "parent", step: "fan", task: "parent-task", flow: "parent-flow", entryIndex: 0 };
  const child = await backend.mutation(api.tasks.create, { workflow, fields: { item: "child" }, parent });
  // Its parent was told it ended: what a workforce's hook does once the child reaches its end.
  await backend.run(async ({ db }) => {
    const id = Option.getOrThrow(Option.fromNullOr(db.normalizeId("tasks", child)));
    await db.patch(id, { endedAs: "done" });
    for (const flow of await db.query("flows").collect()) if (flow.task === id) await db.patch(flow._id, { place: "end:done" });
  });
  const before = await everyRow(backend);
  expect(await move(backend, child, "draft")).toEqual({
    status: "refused",
    reason: "it is a task of step fan of parent, which was told it ended done, so no step waits for what it would do now",
  });
  expect(await everyRow(backend)).toEqual(before);

  await expect(move(backend, child, "publish")).rejects.toThrow("workflow refine has no step publish; its steps are draft, review");
  // A task already waiting in front of the step stays where it is.
  const waiting = await create(backend, "waiting");
  const unmoved = await everyRow(backend);
  expect(await move(backend, waiting, "draft")).toEqual({ status: "moved", step: "draft" });
  expect(await everyRow(backend)).toEqual(unmoved);
});

test("retention never deletes the runs of a task a move took out of its end", async () => {
  const backend = await started();
  await create(backend, "kept");
  const task = await finish(backend, "once");
  await move(backend, task, "draft");
  const runs = await backend.run(({ db }) => db.query("stepRuns").collect());
  expect(await backend.mutation(internal.retention.deleteRuns, { runs: runs.map(({ _id }) => _id), before: Date.now() + 365 * 86_400_000 })).toBe(0);
});

test("an organization that never moves a task reads counts with no manual entry", async () => {
  const backend = await started();
  await create(backend, "plain");
  expect("manual" in (await backend.query(api.workflows.counts, { workflow }))).toBe(false);
});

test("the task list pages newest first, keeps its place while tasks are added, and never gives more than 100 a page", async () => {
  const backend = await started();
  const made: Array<Id<"tasks">> = [];
  for (const item of ["a", "b", "c", "d", "e"]) made.push(await create(backend, item));
  const first = await backend.query(api.tasks.list, { workflow, paginationOpts: { numItems: 2, ...nulls("cursor") } });
  expect(first.page.map(({ id }) => id)).toEqual([nth(made, 4), nth(made, 3)]);
  expect(nth(first.page, 0)).toMatchObject({ fields: { item: "e" }, at: { line: lineIdOf(nth(lines, 0)) } });
  await create(backend, "f");
  await create(backend, "g");
  const second = await backend.query(api.tasks.list, { workflow, paginationOpts: { numItems: 2, cursor: first.continueCursor } });
  expect(second.page.map(({ id }) => id)).toEqual([nth(made, 2), nth(made, 1)]);

  for (let made = 0; made < 100; made += 1) await create(backend, `bulk-${made}`);
  const big = await backend.query(api.tasks.list, { workflow, paginationOpts: { numItems: 10_000, ...nulls("cursor") } });
  expect(big.page).toHaveLength(100);
  expect(big.isDone).toBe(false);
});

test("a task's notes page oldest first, bounded, with every note and those added while a reader pages", async () => {
  setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const backend = await started();
  const task = await create(backend, "talked about");
  let minute = 0;
  const later = () => {
    minute += 1;
    setSystemTime(new Date(Date.UTC(2027, 0, 1, 0, minute)));
  };
  for (const note of ["one", "two", "three"]) {
    later();
    const run = await found(take(backend, "draft"));
    later();
    await backend.mutation(api.worker.complete, { run: run.run, workflow, endState: "drafted", note });
    later();
    const reviewed = await found(take(backend, "review"));
    await backend.mutation(api.worker.complete, { run: reviewed.run, workflow, endState: "approved" });
    later();
    await move(backend, task, "draft");
  }
  const every = (await backend.query(api.tasks.notes, { task })).map(({ note }) => note);
  expect(every).toHaveLength(6);

  const read = async (maybeCursor: Option.Option<string>, numItems: number) => {
    const paginationOpts = Option.match(maybeCursor, { onNone: () => ({ numItems, ...nulls("cursor") }), onSome: (cursor) => ({ numItems, cursor }) });
    return found(backend.query(api.tasks.notesPage, { workflow, task, paginationOpts }));
  };
  const first = await read(Option.none(), 2);
  expect(first.page.map(({ note }) => note)).toEqual(every.slice(0, 2));
  later();
  const added = await found(take(backend, "draft"));
  later();
  await backend.mutation(api.worker.complete, { run: added.run, workflow, endState: "drafted", note: "four" });
  const paged = [...first.page.map(({ note }) => note)];
  let cursor = first.continueCursor;
  for (let pages = 0; pages < 20; pages += 1) {
    const page = await read(Option.some(cursor), 2);
    expect(page.page.length).toBeLessThanOrEqual(2);
    paged.push(...page.page.map(({ note }) => note));
    cursor = page.continueCursor;
    if (page.isDone) break;
  }
  expect(paged).toEqual([...every, "four"]);

  await backend.mutation(api.workflows.register, { graph: other });
  const elsewhere = await backend.mutation(api.tasks.create, { workflow: "other", fields: { item: "theirs" } });
  const firstPage = { numItems: 2, ...nulls("cursor") };
  for (const asked of [elsewhere, "nothing"]) {
    const maybePage = Option.fromNullOr(await backend.query(api.tasks.notesPage, { workflow, task: asked, paginationOpts: firstPage }));
    expect(maybePage).toEqual(Option.none());
  }
});

const machine = {
  image: "fixture/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [],
} as const;

test("a task moved to a machine step's manual-entry queue starts a machine for it", async () => {
  const reports = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "reports",
    task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
    endStates: ["done"],
    budgets: { cpu: 1, agents: 0 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" }, send: { ...Workflow.EVENT_DEFAULTS, kind: "request" } },
    steps: (step) => ({
      render: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: Option.some(machine),
        access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "render" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "send" }, to: { step: "render" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "render", endState: "done" }, to: { end: "done" } },
    ],
  }).graph;
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph: reports });
  const task: Id<"tasks"> = await backend.mutation(api.tasks.create, { workflow: "reports", fields: { group: "a" } });
  // It ended, as a task whose machine ran and finished does, and an operator sends it back to Render.
  await backend.run(async ({ db }) => {
    await db.patch(task, { endedAs: "done" });
    for (const flow of await db.query("flows").collect()) await db.patch(flow._id, { place: "end:done" });
  });
  const demand = () => backend.mutation(api.worker.machineDemand, { workflow: "reports", live: [], available: [{ resource: "machines", steps: ["render"] }] });
  expect((await demand()).start).toEqual([]);
  expect(await backend.mutation(api.tasks.moveTo, { workflow: "reports", task, step: "render" })).toEqual({ status: "moved", step: "render" });
  expect((await demand()).start).toEqual(["render"]);
});
