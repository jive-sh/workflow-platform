import { expect, test } from "bun:test";
import { Option } from "effect";
import { mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import { api, internal } from "../../component/_generated/api";
import schema from "../../component/schema";
import { found, nth } from "../present";
import { modules } from "./modules";

const workflow = "refine";
const lines = [
  { from: { event: "arrive" }, to: { step: "draft" } },
  { from: { event: "again" }, to: { step: "draft" } },
  { from: { step: "draft", endState: "drafted" }, to: { step: "install" } },
  { from: { step: "draft", endState: "failed" }, to: { end: "failed" } },
  { from: { step: "install", endState: "installed" }, to: { end: "installed" } },
] as const;
/** Draft only writes to the platform; Install acts on a resource outside it, as skill refinement's Install does. */
const graph: WorkflowGraph = {
  name: workflow,
  events: [
    { id: "arrive", kind: "task" },
    { id: "again", kind: "request" },
  ],
  steps: [
    { id: "draft", kind: "agent", endStates: ["drafted", "failed"], retries: { limit: 1, delayMs: 1000, giveUp: "failed" } },
    {
      id: "install",
      kind: "code",
      endStates: ["installed"],
      activity: { title: "Install", description: "Writes the change", effects: [{ op: "action", resource: "skills", name: "install" }] },
    },
  ],
  endStates: ["installed", "failed", "retracted"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 2, cpu: 2 },
};

const draftTake = { worker: "machine", steps: [{ workflow, step: "draft" }], leaseMs: 60_000 };
const installTake = { worker: "machine", steps: [{ workflow, step: "install" }], leaseMs: 60_000 };

const started = async (registered: WorkflowGraph = graph, more: Record<string, () => Promise<unknown>> = {}) => {
  const backend = convexTest(schema, { ...modules, ...more });
  await backend.mutation(api.workflows.register, { graph: registered });
  return backend;
};

/** Where each of a task's flows is, the end it was marked as having reached, and its withdrawal. */
const placeOf = async (backend: Awaited<ReturnType<typeof started>>, task: string) => {
  const read = await found(backend.query(api.tasks.get, { task }));
  return { places: read.places.map((p) => p.place), endedAs: Option.fromUndefinedOr(read.endedAs), withdrawn: Option.fromUndefinedOr(read.withdrawn) };
};

/** Where a task's flows are and the end it reached, without its withdrawal record. */
const endOf = async (backend: Awaited<ReturnType<typeof started>>, task: string) => {
  const { places, endedAs } = await placeOf(backend, task);
  return { places, endedAs };
};
const retracted = { places: ["end:retracted"], endedAs: Option.some("retracted") };

test("a task waiting in a queue is withdrawn at once, is never taken, and the record says why", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: { item: "mistake" } });
  const other = await backend.mutation(api.tasks.create, { workflow, fields: { item: "kept" } });
  expect(await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "retracted by machine-a: sent by mistake" })).toEqual({
    outcome: "withdrawn",
  });
  expect(await placeOf(backend, task)).toEqual({
    ...retracted,
    withdrawn: Option.some({ endState: "retracted", at: expect.any(Number), note: "retracted by machine-a: sent by mistake" }),
  });
  const notes = await backend.query(api.tasks.notes, { task });
  expect(notes.map((n) => n.note)).toEqual(["withdrawn: retracted by machine-a: sent by mistake"]);
  // The other task is untouched and is the only one a worker gets.
  expect((await found(backend.mutation(api.worker.take, draftTake))).task.id).toBe(other);
  expect(Option.fromNullOr(await backend.mutation(api.worker.take, draftTake))).toEqual(Option.none());
  expect((await placeOf(backend, other)).places).toEqual(["step:draft"]);
});

test("withdrawing twice says it was already withdrawn and changes nothing", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "first" });
  const first = await placeOf(backend, task);
  expect(await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "second" })).toEqual({
    outcome: "alreadyWithdrawn",
    at: Option.getOrThrow(first.withdrawn).at,
  });
  expect(await placeOf(backend, task)).toEqual(first);
  expect((await backend.query(api.tasks.notes, { task })).length).toBe(1);
});

test("a task in a step that acts on nothing outside goes to the withdrawn end when that step's run ends, never to the next step", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const run = await found(backend.mutation(api.worker.take, draftTake));
  expect(await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" })).toEqual({ outcome: "whenStepEnds", step: "draft" });
  expect(await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "again" })).toEqual({
    outcome: "alreadyWithdrawn",
    at: expect.any(Number),
    step: "draft",
  });
  await backend.mutation(api.worker.complete, { workflow, run: run.run, endState: "drafted" });
  expect(await endOf(backend, task)).toEqual(retracted);
  expect(Option.fromNullOr(await backend.mutation(api.worker.take, installTake))).toEqual(Option.none());
  const runs = (await found(backend.query(api.tasks.get, { task }))).stepRuns;
  expect(runs.map((r) => ({ step: r.step, endState: Option.fromUndefinedOr(r.endState) }))).toEqual([{ step: "draft", endState: Option.some("drafted") }]);
});

test("a withdrawn task whose running step fails, or whose worker stops reporting, ends withdrawn rather than waiting to be tried again", async () => {
  const backend = await started();
  const failing = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const failed = await found(backend.mutation(api.worker.take, draftTake));
  await backend.mutation(api.tasks.withdraw, { task: failing, endState: "retracted", note: "mistake" });
  await backend.mutation(api.worker.fail, { run: failed.run, error: "the writer stopped" });
  expect(await endOf(backend, failing)).toEqual(retracted);

  const silent = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const lost = await found(backend.mutation(api.worker.take, { ...draftTake, leaseMs: 1000 }));
  await backend.mutation(api.tasks.withdraw, { task: silent, endState: "retracted", note: "mistake" });
  await backend.run(async (ctx) => {
    for (const lease of await ctx.db.query("leases").withIndex("by_creation_time").take(256)) await ctx.db.patch(lease._id, { expiresAt: 0 });
  });
  await backend.mutation(internal.worker.expireLease, { run: lost.run });
  expect(await endOf(backend, silent)).toEqual(retracted);
});

/** Every failure streak the component keeps: a run that counts as a failure of its step writes one. */
const streaksOf = (backend: Awaited<ReturnType<typeof started>>) =>
  backend.run(async (ctx) => await ctx.db.query("flowFailureStreaks").withIndex("by_creation_time").take(256));

test("a heartbeat answers nothing until its task is withdrawn, then the end it was withdrawn to, and the worker that stops spends no try", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const run = await found(backend.mutation(api.worker.take, draftTake));
  const keptRun = await found(backend.mutation(api.worker.take, draftTake));
  const beat = async (one: typeof run.run) => Option.fromNullOr(await backend.mutation(api.worker.heartbeat, { run: one, leaseMs: 60_000 }));
  expect(await beat(run.run)).toEqual(Option.none());
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  expect(await beat(run.run)).toEqual(Option.some({ withdrawn: { endState: "retracted" } }));
  // Another task's run is told nothing.
  expect(await beat(keptRun.run)).toEqual(Option.none());
  // The worker stops the step and fails the run, as a 6.4.0 worker does: the task ends withdrawn, with no failure counted.
  await backend.mutation(api.worker.fail, { run: run.run, error: "its task was withdrawn to retracted while the step ran, so the worker stopped the step" });
  expect(await endOf(backend, task)).toEqual(retracted);
  expect(await streaksOf(backend)).toEqual([]);
  expect(Option.fromNullOr(await backend.mutation(api.worker.complete, { workflow, run: keptRun.run, endState: "drafted" }))).toEqual(Option.none());
});

test("complete answers the end a task was withdrawn to while its step ran, and keeps what the step reported", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: { item: "before" } });
  const run = await found(backend.mutation(api.worker.take, draftTake));
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  const maybeAnswer = Option.fromNullOr(
    await backend.mutation(api.worker.complete, { workflow, run: run.run, endState: "drafted", fields: { item: "after" } }),
  );
  expect(maybeAnswer).toEqual(Option.some({ withdrawn: { endState: "retracted" } }));
  expect(await endOf(backend, task)).toEqual(retracted);
  expect((await found(backend.query(api.tasks.get, { task }))).fields).toEqual({ item: "after" });
});

test("a withdrawn task whose step a newer version no longer has ends withdrawn when its run fails or its lease expires", async () => {
  const backend = await started();
  const failing = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const silent = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const failed = await found(backend.mutation(api.worker.take, draftTake));
  const lost = await found(backend.mutation(api.worker.take, { ...draftTake, leaseMs: 1000 }));
  await backend.mutation(api.tasks.withdraw, { task: failing, endState: "retracted", note: "mistake" });
  await backend.mutation(api.tasks.withdraw, { task: silent, endState: "retracted", note: "mistake" });
  // The registered graph loses Draft while its runs still hold both tasks.
  await backend.run(async (ctx) => {
    const row = await found(ctx.db.query("workflows").withIndex("by_creation_time").first());
    const uses = (line: (typeof row.graph.lines)[number]) => JSON.stringify([line.from, line.to]).includes('"step":"draft"');
    await ctx.db.patch(row._id, {
      graph: { ...row.graph, steps: row.graph.steps.filter((step) => step.id !== "draft"), lines: row.graph.lines.filter((line) => !uses(line)) },
    });
    for (const lease of await ctx.db.query("leases").withIndex("by_creation_time").take(256))
      if (lease.run === lost.run) await ctx.db.patch(lease._id, { expiresAt: 0 });
  });
  await backend.mutation(api.worker.fail, { run: failed.run, error: "the writer stopped" });
  expect(await endOf(backend, failing)).toEqual(retracted);
  await backend.mutation(internal.worker.expireLease, { run: lost.run });
  expect(await endOf(backend, silent)).toEqual(retracted);
  expect(await streaksOf(backend)).toEqual([]);
});

test("a task in a step that acts on something outside the platform is refused until that step ends", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const draft = await found(backend.mutation(api.worker.take, draftTake));
  await backend.mutation(api.worker.complete, { workflow, run: draft.run, endState: "drafted" });
  const install = await found(backend.mutation(api.worker.take, installTake));
  await expect(backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" })).rejects.toThrow(`task ${task} is in step install now`);
  expect((await placeOf(backend, task)).withdrawn).toEqual(Option.none());
  await backend.mutation(api.worker.complete, { workflow, run: install.run, endState: "installed" });
  expect((await placeOf(backend, task)).endedAs).toEqual(Option.some("installed"));
});

test("a task that already ended elsewhere is moved to the withdrawn end, and a withdrawn task is never sent back", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  // Draft gives up after one failure, so the task parks at "failed", where a request could send it back.
  const run = await found(backend.mutation(api.worker.take, draftTake));
  await backend.mutation(api.worker.fail, { run: run.run, error: "no" });
  expect((await placeOf(backend, task)).endedAs).toEqual(Option.some("failed"));
  expect(await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" })).toEqual({ outcome: "withdrawn" });
  expect(await endOf(backend, task)).toEqual(retracted);
  await expect(backend.mutation(api.tasks.requeue, { task, event: "again", note: "run it again" })).rejects.toThrow(`task ${task} was withdrawn`);
  expect((await placeOf(backend, task)).places).toEqual(["end:retracted"]);
});

test("a field change on a withdrawn task starts no work, and an end state a change event resumes is not final", async () => {
  const backend = convexTest(schema, modules);
  const watched = { from: { event: "inputsChange" }, to: { step: "draft" } } as const;
  await backend.mutation(api.workflows.register, {
    graph: {
      ...graph,
      events: [...graph.events, { id: "inputsChange", kind: "change", field: "inputs" }, { id: "resume", kind: "change", field: "other", resumes: "failed" }],
      lines: [
        ...graph.lines,
        { ...watched, id: lineIdOf(watched) },
        { from: { event: "resume" }, to: { step: "draft" }, id: lineIdOf({ from: { event: "resume" }, to: { step: "draft" } }) },
      ],
    },
  });
  const task = await backend.mutation(api.tasks.create, { workflow, fields: { inputs: "a" } });
  await expect(backend.mutation(api.tasks.withdraw, { task, endState: "failed", note: "x" })).rejects.toThrow("has no final end state failed");
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  await backend.mutation(api.tasks.setFields, { task, fields: { inputs: "b" } });
  expect(await endOf(backend, task)).toEqual(retracted);
  expect(Option.fromNullOr(await backend.mutation(api.worker.take, draftTake))).toEqual(Option.none());
});

test("a task that doesn't exist, or an end state a line or change event leaves, is refused with why", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await backend.run(async (ctx) => {
    await ctx.db.delete(task);
  });
  await expect(backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "x" })).rejects.toThrow(`task ${task} does not exist`);
  const kept = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await expect(backend.mutation(api.tasks.withdraw, { task: kept, endState: "unknown", note: "x" })).rejects.toThrow(
    "workflow refine has no final end state unknown",
  );
  expect((await placeOf(backend, kept)).withdrawn).toEqual(Option.none());
  // An end state a line leaves is a queue another step takes from, not an end a withdrawn task can stay at.
  const resumed = { from: { end: "failed" }, to: { step: "draft" } } as const;
  const leaving = await started({ ...graph, lines: [...graph.lines, { ...resumed, id: lineIdOf(resumed) }] });
  const queued = await leaving.mutation(api.tasks.create, { workflow, fields: {} });
  await expect(leaving.mutation(api.tasks.withdraw, { task: queued, endState: "failed", note: "x" })).rejects.toThrow("has no final end state failed");
});

/** Check, a step with no retries: a failed run puts its task back in the queue, through `fail` rather than `leaveStep`. */
const noRetries: WorkflowGraph = {
  ...graph,
  steps: graph.steps.map((step) => (step.id === "draft" ? { id: "draft", kind: "agent" as const, endStates: ["drafted", "failed"] } : step)),
};

test("a withdrawn task whose run fails in a step with no retries ends withdrawn, not back in the queue", async () => {
  const backend = await started(noRetries);
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  const run = await found(backend.mutation(api.worker.take, draftTake));
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  await backend.mutation(api.worker.fail, { run: run.run, error: "the writer stopped" });
  expect(await endOf(backend, task)).toEqual(retracted);
});

test("withdrawn answers first, whatever end it is asked for", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  expect(await backend.mutation(api.tasks.withdraw, { task, endState: "an end this version lacks", note: "again" })).toEqual({
    outcome: "alreadyWithdrawn",
    at: expect.any(Number),
  });
});

test("a task interrupted inside a step that acts outside is refused, and one interrupted elsewhere is withdrawn at once", async () => {
  const backend = await started();
  const interrupted = async (step: string) =>
    backend.run(async (ctx) => {
      const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
      const place = `line:${lineIdOf(step === "install" ? lines[2] : lines[0])}`;
      await ctx.db.insert("flows", { workflow, task, startedBy: "arrive", place: `step:${step}`, enteredAt: 1, resumeFrom: { step, place } });
      return task;
    });
  const installing = await interrupted("install");
  await expect(backend.mutation(api.tasks.withdraw, { task: installing, endState: "retracted", note: "x" })).rejects.toThrow(`is in step install now`);
  expect((await placeOf(backend, installing)).places).toEqual(["step:install"]);
  const drafting = await interrupted("draft");
  expect(await backend.mutation(api.tasks.withdraw, { task: drafting, endState: "retracted", note: "x" })).toEqual({ outcome: "withdrawn" });
  expect(await endOf(backend, drafting)).toEqual(retracted);
});

test("a task with several flows has each of them ended, and moving it to the front finds it not waiting", async () => {
  const watched = { from: { event: "inputsChange" }, to: { step: "draft" } } as const;
  const backend = await started({
    ...graph,
    events: [...graph.events, { id: "inputsChange", kind: "change", field: "inputs" }],
    lines: [...graph.lines, { ...watched, id: lineIdOf(watched) }],
  });
  const task = await backend.mutation(api.tasks.create, { workflow, fields: { inputs: "a" } });
  await backend.mutation(api.tasks.setFields, { task, fields: { inputs: "b" } });
  expect((await placeOf(backend, task)).places.length).toBe(2);
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  expect((await placeOf(backend, task)).places).toEqual(["end:retracted", "end:retracted"]);
  expect(await backend.mutation(api.tasks.moveToFront, { workflow, tasks: [task], note: "now" })).toEqual({ moved: [], notWaiting: [task] });
  expect(Option.fromNullOr(await backend.mutation(api.worker.take, draftTake))).toEqual(Option.none());
});

test("another task's run can't send a withdrawn task back", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  expect(
    Option.fromNullOr(
      await backend.mutation(api.tasks.writeOther, { task, note: "run it again", by: { workflow, step: "draft", task: "other" }, requeue: { event: "again" } }),
    ),
  ).toEqual(Option.some("it was withdrawn, so it is never sent back"));
  expect(await endOf(backend, task)).toEqual(retracted);
});

test("an item listed again neither sends its withdrawn task back nor stops the rest of its list sync", async () => {
  const listing: WorkflowGraph = {
    name: workflow,
    events: [
      { id: "turn", kind: "task" },
      { id: "items", kind: "list", key: "key", leftAs: "left" },
    ],
    steps: [
      { id: "sync", kind: "code", endStates: ["synced"], syncs: "items" },
      { id: "work", kind: "code", endStates: ["worked"] },
    ],
    endStates: ["done", "left", "retracted"],
    lines: [
      { from: { event: "turn" }, to: { step: "sync" } },
      { from: { event: "items" }, to: { step: "work" } },
      { from: { step: "sync", endState: "synced" }, to: { end: "done" } },
      { from: { step: "work", endState: "worked" }, to: { end: "done" } },
    ].map((line) => ({ ...line, id: lineIdOf(line) })),
    budgets: { agents: 0, cpu: 4 },
  };
  const backend = await started(listing);
  const sync = async (listed: ReadonlyArray<object>) => {
    await backend.mutation(api.tasks.create, { workflow, fields: {} });
    const run = await found(backend.mutation(api.worker.take, { worker: "machine", steps: [{ workflow, step: "sync" }], leaseMs: 60_000 }));
    await backend.mutation(api.worker.complete, { workflow, run: run.run, endState: "synced", listed: [...listed] });
    await backend.finishAllScheduledFunctions(() => {});
  };
  const taskOf = async (key: string) => nth(await backend.query(api.tasks.find, { workflow, where: { key }, limit: 1 }), 0).taskId;
  await sync([{ key: "a" }, { key: "c" }]);
  const task = await taskOf("a");
  const other = await taskOf("c");
  await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "mistake" });
  await sync([{ key: "c" }]);
  // Back on the list, a is skipped rather than refused, so the same batch still ends c, which left the list.
  await sync([{ key: "a" }]);
  expect(await endOf(backend, task)).toEqual(retracted);
  expect((await placeOf(backend, other)).endedAs).toEqual(Option.some("left"));
});

/** A parent workflow whose step hands each task to a sub-workflow, and that sub-workflow, with hooks that record what they are told. */
const delegating: WorkflowGraph = {
  ...graph,
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "delegate", kind: "workflow", endStates: ["done"], workflow: { name: "child" } }],
  endStates: ["done", "retracted"],
  lines: [
    { from: { event: "arrive" }, to: { step: "delegate" } },
    { from: { step: "delegate", endState: "done" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) })),
};
const told: Array<unknown> = [];
const workforce = {
  "./workforce.ts": async () => ({
    hook: mutationGeneric({
      args: v.any(),
      handler: (_ctx, args: unknown) => {
        told.push(args);
      },
    }),
  }),
};

test("a task in a sub-workflow step is refused, and a withdrawn child task tells its parent it ended withdrawn", async () => {
  const backend = await started(delegating, workforce);
  await backend.mutation(api.workflows.register, {
    graph: delegating,
    hooks: { startSubWorkflowTasks: "workforce:hook", subWorkflowTaskEnded: "workforce:hook" },
  });
  const parent = await backend.mutation(api.tasks.create, { workflow, fields: {} });
  await expect(backend.mutation(api.tasks.withdraw, { task: parent, endState: "retracted", note: "x" })).rejects.toThrow("is in step delegate now");
  const childGraph: WorkflowGraph = { ...graph, name: "child" };
  await backend.mutation(api.workflows.register, {
    graph: childGraph,
    hooks: { startSubWorkflowTasks: "workforce:hook", subWorkflowTaskEnded: "workforce:hook" },
  });
  const parentRef = { workflow, step: "delegate", task: parent, flow: "f", entryIndex: 0 };
  const child = await backend.mutation(api.tasks.create, { workflow: "child", fields: {}, parent: parentRef });
  told.length = 0;
  await backend.mutation(api.tasks.withdraw, { task: child, endState: "retracted", note: "mistake" });
  await backend.finishAllScheduledFunctions(() => {});
  expect(told).toContainEqual(expect.objectContaining({ parent: parentRef, task: child, workflow: "child", endState: "retracted" }));
});
