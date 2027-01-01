import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Predicate, Struct } from "effect";
import { lineIdOf, versionOf, type WorkflowGraph } from "../../src/graph";
import { graphHashOf } from "../../src/registration-summary";
import { api, internal } from "../../component/_generated/api";
import * as Engine from "../../component/engine";
import { runEngine } from "../../component/runEngine";
import schema from "../../component/schema";
import { registrationTimersOf, type WorkflowRow } from "../../component/store";
import { found } from "../present";
import { type Read, recordReads } from "../reads";
import { modules } from "./modules";

/**
 * A timer's tick reads the copy of its registration's timers (`registrationTimers`), never the workflow's row
 * with its graph; a turn that can't progress reads no graph either. These tests hold the tick to what it
 * did when it read the row: a tick of a removed workflow or of a replaced registration ends its line, a changed interval
 * takes effect at the next registration with one line of ticks, the tick and the turn stay two mutations, and data an
 * older release (7.0.2) wrote, or a copy it left behind after a rollback, still ticks as the row says.
 */
const START = Date.parse("2026-12-31T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const WORKFLOW = "ticking";

const lines = [
  { from: { event: "tick" }, to: { step: "check" } },
  { from: { step: "check", endState: "ok" }, to: { end: "done" } },
] as const;
const graph: WorkflowGraph = {
  name: WORKFLOW,
  events: [{ id: "tick", kind: "timer", everyMs: 300_000, fields: {} }],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};
/** The same workflow with its timer every ten minutes. */
const slower: WorkflowGraph = { ...graph, events: [{ id: "tick", kind: "timer", everyMs: 600_000, fields: {} }] };

afterEach(() => {
  setSystemTime();
});

const makeBackend = () => {
  setSystemTime(new Date(START));
  return convexTest(schema, modules);
};
type Backend = ReturnType<typeof makeBackend>;

const rowOf = (backend: Backend) => backend.run(async ({ db }) => await found(db.query("workflows").withIndex("by_creation_time").first()));

/** The workflow's copy of its timers, as `writeWorkflowRow` left it. */
const copyOf = (backend: Backend) =>
  backend.run(async ({ db }) =>
    Option.map(Option.fromNullOr(await db.query("registrationTimers").withIndex("by_creation_time").first()), (copy) =>
      Struct.omit(copy, ["_id", "_creationTime", "name"]),
    ),
  );

/** The functions scheduled under a name that are still to run, oldest first. */
const pending = async (backend: Backend, name: string) => {
  const jobs = await backend.run(async ({ db }) => await db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
  return jobs.filter((job) => job.name === name && job.state.kind === "pending");
};

/**
 * How many seconds after it was scheduled a job runs. The clock moves on by a millisecond or so within a test, so a job is
 * measured from when it was scheduled, in whole seconds, and never before it: a job due at once can carry a creation time
 * a fraction of a millisecond past its scheduled time.
 */
const delaySeconds = (job: { readonly scheduledTime: number; readonly _creationTime: number }) =>
  Math.max(0, Math.round((job.scheduledTime - job._creationTime) / 1000));

/** The ticks still to fire: the generation each carries, and how long after it was scheduled it fires. */
const liveTicks = async (backend: Backend) => (await pending(backend, "events:timerTick")).map((job) => ({ args: job.args, inSeconds: delaySeconds(job) }));

const tickArgs = (generation: number) => [{ workflow: WORKFLOW, event: "tick", generation }];

/** Fires the pending tick of a generation, as the scheduler would: it is no longer pending, and the tick runs. */
const fireTick = async (backend: Backend, generation: number) => {
  const jobs = await pending(backend, "events:timerTick");
  const maybeJob = Arr.findFirst(jobs, (job) => Predicate.isObject(job.args[0]) && "generation" in job.args[0] && job.args[0]["generation"] === generation);
  const job = Option.getOrThrow(maybeJob);
  await backend.run(async (ctx) => {
    await ctx.scheduler.cancel(job._id);
  });
  await backend.mutation(internal.events.timerTick, { workflow: WORKFLOW, event: "tick", generation });
};

/**
 * Runs a tick or a turn, and answers every read of it: each table it read through an index, as `recordReads` has them,
 * and each document it read by id.
 */
const readsOf = (backend: Backend, run: typeof Engine.timerFired, generation: number) =>
  backend.run(async (ctx) => {
    const reads: Array<Read> = [];
    const gets: Array<string> = [];
    const recorded = recordReads(ctx.db, reads);
    const db = new Proxy(recorded, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (prop !== "get" || typeof value !== "function") return value;
        return (...args: ReadonlyArray<unknown>) => {
          gets.push(String(args[0]));
          return value.apply(ctx.db, args);
        };
      },
    });
    await runEngine({ ...ctx, db }, run({ workflow: WORKFLOW, event: "tick", maybeGeneration: Option.some(generation) }));
    return { tables: reads.map(({ table }) => table), reads, gets };
  });

/** As 7.0.2 wrote the data, which knew no copy of the timers: the rows are there, the copies are not. */
const deleteTimerCopies = (backend: Backend) =>
  backend.run(async ({ db }) => {
    for (const copy of await db.query("registrationTimers").withIndex("by_creation_time").take(64)) await db.delete(copy._id);
  });

/**
 * As 7.0.2 registers a changed graph, which knows no copy of the timers: it replaces the row, with its summary and
 * overview, and starts the timers again in a new generation, cancelling the row's retention pass. The copy stays as it was.
 */
const registerAsOlderRelease = (backend: Backend, changed: WorkflowGraph) =>
  backend.run(async (ctx) => {
    const row = await found(ctx.db.query("workflows").withIndex("by_creation_time").first());
    const timerGeneration = row.timerGeneration + 1;
    for (const event of changed.events) {
      if (event.kind === "timer")
        await ctx.scheduler.runAfter(event.everyMs, internal.events.timerTick, { workflow: WORKFLOW, event: event.id, generation: timerGeneration });
    }
    await ctx.scheduler.cancel(Option.getOrThrow(Option.fromUndefinedOr(row.pruning)));
    const pruning = await ctx.scheduler.runAfter(DAY, internal.retention.scheduledPass, { workflow: WORKFLOW });
    await ctx.db.patch(row._id, { graph: changed, version: versionOf(changed), timerGeneration, pruning });
    const summary = await found(ctx.db.query("registrationSummaries").withIndex("by_creation_time").first());
    await ctx.db.patch(summary._id, { graphHash: graphHashOf(changed) });
    const overview = await found(ctx.db.query("registrationOverviews").withIndex("by_creation_time").first());
    await ctx.db.patch(overview._id, { graphHash: graphHashOf(changed), version: versionOf(changed) });
  });

/** The copy a registration leaves: what the row says of its timers. */
const expectCopyToBeTheRows = async (backend: Backend) => {
  const row: WorkflowRow = await rowOf(backend);
  expect(await copyOf(backend)).toEqual(Option.some(registrationTimersOf(row)));
};

describe("a timer's tick", () => {
  test("reads the copy of the registration's timers, never the workflows row, and schedules its next tick and its turn", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const row = await rowOf(backend);
    await expectCopyToBeTheRows(backend);
    const { tables, reads, gets } = await readsOf(backend, Engine.timerFired, row.timerGeneration);
    expect({ tables, workflowRowReadById: gets.includes(row._id) }).toEqual({ tables: ["registrationTimers"], workflowRowReadById: false });
    expect(await liveTicks(backend)).toEqual([
      { args: tickArgs(row.timerGeneration), inSeconds: 300 },
      { args: tickArgs(row.timerGeneration), inSeconds: 300 },
    ]);
    // The same recording sees the row where a tick reads it: one of a workflow with no copy yet, and the row is the larger read.
    await deleteTimerCopies(backend);
    const fromRow = await readsOf(backend, Engine.timerFired, row.timerGeneration);
    expect(fromRow.tables).toEqual(["registrationTimers", "workflows"]);
    const bytesOf = (table: string, recorded: ReadonlyArray<Read>) =>
      recorded.filter((read) => read.table === table).reduce((sum, read) => sum + read.bytes, 0);
    expect(bytesOf("registrationTimers", reads)).toBeLessThan(bytesOf("workflows", fromRow.reads));
  });

  test("and its turn are two mutations: the tick schedules the turn and starts no task itself", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const { timerGeneration } = await rowOf(backend);
    await fireTick(backend, timerGeneration);
    const tasks = () => backend.run(async ({ db }) => (await db.query("tasks").withIndex("by_creation_time").take(256)).length);
    expect(await tasks()).toBe(0);
    const turns = await pending(backend, "events:timerTurn");
    expect(turns.map((job) => ({ args: job.args, inSeconds: delaySeconds(job) }))).toEqual([{ args: tickArgs(timerGeneration), inSeconds: 0 }]);
    await backend.mutation(internal.events.timerTurn, { workflow: WORKFLOW, event: "tick", generation: timerGeneration });
    expect(await tasks()).toBe(1);
  });

  test("of a removed workflow ends its line of ticks", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const { timerGeneration } = await rowOf(backend);
    await backend.mutation(api.workflows.remove, { workflow: WORKFLOW });
    expect(await copyOf(backend)).toEqual(Option.none());
    await fireTick(backend, timerGeneration);
    expect(await liveTicks(backend)).toEqual([]);
    expect(await pending(backend, "events:timerTurn")).toEqual([]);
  });

  test("of a replaced registration ends its line, and a changed interval takes effect with one line of ticks", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const before = await rowOf(backend);
    await backend.mutation(api.workflows.register, { graph: slower });
    const after = await rowOf(backend);
    await expectCopyToBeTheRows(backend);
    expect(after.timerGeneration).toBeGreaterThan(before.timerGeneration);
    await fireTick(backend, before.timerGeneration);
    await fireTick(backend, after.timerGeneration);
    expect(await liveTicks(backend)).toEqual([{ args: tickArgs(after.timerGeneration), inSeconds: 600 }]);
    // The replaced line's tick scheduled no turn; the current one's did.
    expect((await pending(backend, "events:timerTurn")).map((job) => job.args)).toEqual([tickArgs(after.timerGeneration)]);
  });
});

describe("a timer's turn", () => {
  test("that can't progress reads no workflows row, and is kept as skipped with why", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const row = await rowOf(backend);
    const turn = { workflow: WORKFLOW, event: "tick", generation: row.timerGeneration };
    // The first turn's task waits to be taken; the next turn would only repeat its work.
    await backend.mutation(internal.events.timerTurn, turn);
    const waiting = await readsOf(backend, Engine.timerTurn, row.timerGeneration);
    expect({ readsRow: waiting.tables.includes("workflows"), workflowRowReadById: waiting.gets.includes(row._id) }).toEqual({
      readsRow: false,
      workflowRowReadById: false,
    });
    await backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true });
    const paused = await readsOf(backend, Engine.timerTurn, row.timerGeneration);
    expect(paused.tables).toEqual(["registrationTimers", "registrationSummaries", "skippedTimerTurns"]);
    expect(await backend.query(api.events.skippedTimerTurns, { workflow: WORKFLOW })).toEqual([
      { event: "tick", reason: "new work is stopped by the organization", skipped: 2, at: expect.any(Number) },
    ]);
  });

  test("that can progress reads the row and starts its task", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const row = await rowOf(backend);
    const { tables } = await readsOf(backend, Engine.timerTurn, row.timerGeneration);
    expect(tables.includes("workflows")).toBe(true);
    expect(await backend.run(async ({ db }) => (await db.query("tasks").withIndex("by_creation_time").take(256)).length)).toBe(1);
  });
});

describe("after an upgrade from 7.0.2", () => {
  test("a workflow with no copy of its timers ticks from its row, and its next registration writes the copy alone", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    await deleteTimerCopies(backend);
    const row = await rowOf(backend);
    await fireTick(backend, row.timerGeneration);
    expect(await liveTicks(backend)).toEqual([{ args: tickArgs(row.timerGeneration), inSeconds: 300 }]);
    // The deploy registers every workflow again: the row is unchanged and stays unwritten, the copy is written.
    await backend.mutation(api.workflows.register, { graph });
    expect(await rowOf(backend)).toEqual(row);
    await expectCopyToBeTheRows(backend);
    expect((await readsOf(backend, Engine.timerFired, row.timerGeneration)).tables).toEqual(["registrationTimers"]);
  });

  test("a copy 7.0.2 left behind when it registered a changed interval ends the old line and ticks the new one from the row", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const before = await rowOf(backend);
    const maybeStale = await copyOf(backend);
    // Rolled back to 7.0.2, which registers the slower timer on the row alone; then upgraded again.
    await registerAsOlderRelease(backend, slower);
    const after = await rowOf(backend);
    expect(await copyOf(backend)).toEqual(maybeStale);
    await fireTick(backend, before.timerGeneration);
    await fireTick(backend, after.timerGeneration);
    expect(await liveTicks(backend)).toEqual([{ args: tickArgs(after.timerGeneration), inSeconds: 600 }]);
    // The next registration repairs the copy, and the tick reads no row again.
    await backend.mutation(api.workflows.register, { graph: slower });
    const repaired = await rowOf(backend);
    await expectCopyToBeTheRows(backend);
    expect((await readsOf(backend, Engine.timerFired, repaired.timerGeneration)).tables).toEqual(["registrationTimers"]);
  });

  test("a copy 7.0.2 left behind when it removed the workflow ends the line, and a new registration replaces it", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const row = await rowOf(backend);
    // Rolled back to 7.0.2, which removes the row, its summary and its overview, cancelling its retention pass.
    await backend.run(async (ctx) => {
      await ctx.scheduler.cancel(Option.getOrThrow(Option.fromUndefinedOr(row.pruning)));
      await ctx.db.delete(row._id);
      await ctx.db.delete((await found(ctx.db.query("registrationSummaries").withIndex("by_creation_time").first()))._id);
      await ctx.db.delete((await found(ctx.db.query("registrationOverviews").withIndex("by_creation_time").first()))._id);
    });
    await fireTick(backend, row.timerGeneration);
    expect(await liveTicks(backend)).toEqual([]);
    await backend.mutation(api.workflows.register, { graph });
    await expectCopyToBeTheRows(backend);
    expect(await backend.run(async ({ db }) => (await db.query("registrationTimers").withIndex("by_creation_time").take(64)).length)).toBe(1);
  });

  test("a pause 7.0.2 lifted reaches the turn through the summary it keeps, though the copy of the timers is stale", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph, paused: true });
    const row = await rowOf(backend);
    // Rolled back to 7.0.2, which lets the workflow go on the row and its summary; the copy of the timers stays as it was.
    await backend.run(async (ctx) => {
      await ctx.db.replace(row._id, Struct.omit(row, ["_id", "_creationTime", "paused"]));
      const summary = await found(ctx.db.query("registrationSummaries").withIndex("by_creation_time").first());
      await ctx.db.patch(summary._id, { paused: false });
    });
    await backend.mutation(internal.events.timerTurn, { workflow: WORKFLOW, event: "tick", generation: row.timerGeneration });
    expect(await backend.query(api.events.skippedTimerTurns, { workflow: WORKFLOW })).toEqual([]);
    expect(await backend.run(async ({ db }) => (await db.query("tasks").withIndex("by_creation_time").take(256)).length)).toBe(1);
  });
});
