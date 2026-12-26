/** What each check of a deletion, an import and an upgrade stops, where the calls an organization makes don't reach it. */
import { expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Struct } from "effect";
import { lineIdOf, noSpend, nothingUsed, type WorkflowGraph } from "../src/graph";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import schema from "./schema";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const workflow = "guarded";
const graph: WorkflowGraph = {
  name: workflow,
  events: [
    { id: "arrive", kind: "task" },
    { id: "tick", kind: "timer", everyMs: 60_000, fields: {} },
    { id: "items", kind: "list", key: "name", leftAs: "done" },
  ],
  steps: [
    { id: "check", kind: "code", endStates: ["ok"] },
    { id: "sync", kind: "code", endStates: ["synced"], syncs: "items" },
  ],
  endStates: ["done"],
  lines: [
    { from: { event: "arrive" }, to: { step: "check" } },
    { from: { event: "tick" }, to: { step: "sync" } },
    { from: { event: "items" }, to: { step: "check" } },
    { from: { step: "check", endState: "ok" }, to: { end: "done" } },
    { from: { step: "sync", endState: "synced" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};
const queue = lineIdOf({ from: { event: "arrive" }, to: { step: "check" } });
const place = `line:${queue}`;

const registered = async (paused: boolean) => {
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph, paused });
  return backend;
};

/** A task and its flow, as the component stores them. */
const arrived = async <const More extends object>(ctx: MutationCtx, startedBy: string, more: More) => {
  const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [], ...more });
  return { task, flow: await ctx.db.insert("flows", { workflow, task, startedBy, place, enteredAt: 0 }) };
};
const ranAt = <const More extends object>(ctx: MutationCtx, of: { readonly task: Id<"tasks">; readonly flow: Id<"flows"> }, more: More) =>
  ctx.db.insert("stepRuns", {
    ...of,
    workflow,
    step: "check",
    budget: "cpu",
    status: "failed",
    call: 1,
    version: "v",
    startedAt: 0,
    takenFrom: { place, enteredAt: 0 },
    spend: noSpend,
    used: nothingUsed,
    files: [],
    transcripts: [],
    ...more,
  });

test("retention deletes a run only when it is over, old enough and of a task that has ended", async () => {
  const backend = await registered(false);
  const deleteRuns = makeFunctionReference<"mutation", { runs: ReadonlyArray<Id<"stepRuns">>; before: number }, number>("retention:deleteRuns");
  const { gone, kept } = await backend.run(async (ctx) => {
    const ended = await arrived(ctx, "arrive", { endedAs: "done" });
    const waiting = await arrived(ctx, "arrive", {});
    return {
      gone: await ranAt(ctx, ended, { endedAt: 9 }),
      kept: [
        await ranAt(ctx, waiting, { endedAt: 9 }),
        await ranAt(ctx, ended, { endedAt: 10 }),
        await ranAt(ctx, ended, { status: "running" }),
        await ranAt(ctx, ended, { status: "running", endedAt: 9 }),
      ],
    };
  });
  expect(await backend.mutation(deleteRuns, { runs: [gone, ...kept], before: 10 })).toBe(1);
  expect((await backend.run((ctx) => ctx.db.query("stepRuns").collect())).map((run) => run._id)).toEqual(kept);
});

test("retention deletes a turn's task only once it has ended, and never a task no timer made", async () => {
  const backend = await registered(false);
  const deleteTurnTasks = makeFunctionReference<"mutation", { workflow: string; tasks: ReadonlyArray<Id<"tasks">> }, { tasks: number; runs: number }>(
    "retention:deleteTurnTasks",
  );
  const { gone, kept } = await backend.run(async (ctx) => {
    const ended = await arrived(ctx, "tick", { endedAs: "done" });
    const waiting = await arrived(ctx, "tick", {});
    await ranAt(ctx, ended, { endedAt: 9 });
    await ranAt(ctx, waiting, { endedAt: 9 });
    return { gone: ended.task, kept: [waiting.task, (await arrived(ctx, "arrive", { endedAs: "done" })).task] };
  });
  expect(await backend.mutation(deleteTurnTasks, { workflow, tasks: [gone, ...kept] })).toEqual({ tasks: 1, runs: 1 });
  expect((await backend.run((ctx) => ctx.db.query("tasks").collect())).map((task) => task._id)).toEqual(kept);
});

test("an upgrade is held while a task in the queue goes back into an interrupted step", async () => {
  const backend = await registered(false);
  const maybePending = async () => Option.fromNullOr(await backend.query(api.places.pendingForUpgrade, { workflow, lines: [queue] }));
  const { flow } = await backend.run((ctx) => arrived(ctx, "arrive", {}));
  expect(Option.map(await maybePending(), (tasks) => tasks.length)).toEqual(Option.some(1));
  await backend.run((ctx) => ctx.db.patch(flow, { resumeFrom: { step: "check", place } }));
  expect(await maybePending()).toEqual(Option.none());
});

const imports = async () => {
  const backend = await registered(true);
  const owner = await backend.query(api.tasks.migrationOwner, { workflow });
  const snapshot = { workflow, owner, sourceId: "a", fields: { name: "a" }, startedBy: "arrive", at: { end: "done" }, enteredAt: 5, notes: [] };
  return { backend, owner, snapshot };
};

test("an import is refused beside a lease, and from a registration of another version", async () => {
  const { backend, owner, snapshot } = await imports();
  const stale = { ...snapshot, owner: { ...owner, version: `${owner.version}, earlier` } };
  await expect(backend.mutation(api.tasks.importTask, stale)).rejects.toThrow("Invalid or stale migration owner");
  const lease = await backend.run(async (ctx) => {
    const run = await ranAt(ctx, await arrived(ctx, "arrive", {}), { endedAt: 9 });
    return await ctx.db.insert("leases", { run, expiresAt: 1, heartbeatAt: 0 });
  });
  await expect(backend.mutation(api.tasks.importTask, snapshot)).rejects.toThrow("Migration requires a lease-free component");
  await backend.run((ctx) => ctx.db.delete(lease));
  expect(await backend.mutation(api.tasks.importTask, snapshot)).toBeString();
});

test("an item that has a task on the list isn't imported as another", async () => {
  const { backend, snapshot } = await imports();
  const item = { ...snapshot, startedBy: "items" };
  const listed = await backend.run(async (ctx) => (await arrived(ctx, "items", { listedAs: { event: "items", key: "a" } })).task);
  await expect(backend.mutation(api.tasks.importTask, item)).rejects.toThrow("Existing list task");
  await backend.run((ctx) => ctx.db.delete(listed));
  expect(await backend.mutation(api.tasks.importTask, item)).toBeString();
});

test("the activity page gives no figures of runs while an imported task can't be read", async () => {
  const { backend, snapshot } = await imports();
  const task = await backend.mutation(api.tasks.importTask, snapshot);
  const completed = async () => {
    const { steps } = await backend.query(api.steps.activityRuntime, { workflow, asOf: 10 });
    return Struct.get(steps, "check").windows[168];
  };
  expect(await completed()).toMatchObject({ completed: 0 });
  await backend.run((ctx) => ctx.db.delete(task));
  expect(Option.fromNullOr((await completed()).completed)).toEqual(Option.none());
});
