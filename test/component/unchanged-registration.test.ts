import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Predicate, Record } from "effect";
import { lineIdOf, type ReviewSettings, type WorkflowGraph, type WorkflowPackage, type WorkforceHooks } from "../../src/graph";
import { api, internal } from "../../component/_generated/api";
import type { DatabaseWriter } from "../../component/_generated/server";
import * as Engine from "../../component/engine";
import { runEngine } from "../../component/runEngine";
import schema from "../../component/schema";
import type { WorkflowRow } from "../../component/store";
import { found } from "../present";
import { modules } from "./modules";

/**
 * A deploy registers every workflow again, and a row holds its workflow's whole graph. A registration that changes
 * nothing writes no row, and leaves the timers it started running; one that changes the graph, review, hooks or package
 * registers it as before. A timer whose next tick is gone (one that failed stops its line of ticks) starts again at the
 * next registration, as before.
 */
const START = Date.parse("2026-12-31T00:00:00Z");
const WORKFLOW = "repeated";
/** The database calls that write. */
const WRITES = ["insert", "patch", "replace", "delete"];

const lines = [
  { from: { event: "arrive" }, to: { step: "check" } },
  { from: { event: "tick" }, to: { step: "check" } },
  { from: { step: "check", endState: "ok" }, to: { end: "done" } },
  { from: { step: "check", endState: "bad" }, to: { end: "failed" } },
  { from: { step: "check", endState: "broken" }, to: { end: "failed" } },
] as const;
const again = { from: { step: "check", endState: "again" }, to: { step: "check" } } as const;
const graph: WorkflowGraph = {
  name: WORKFLOW,
  events: [
    { id: "arrive", kind: "task" },
    { id: "tick", kind: "timer", everyMs: 300_000, fields: {} },
  ],
  steps: [{ id: "check", kind: "code", endStates: ["ok", "bad", "again", "broken"] }],
  endStates: ["done", "failed"],
  lines: [...lines.map((line) => ({ ...line, id: lineIdOf(line) })), { ...again, id: lineIdOf(again), limit: { times: 1, giveUp: "broken" } }],
  budgets: { agents: 0, cpu: 2 },
};
/** The same workflow with its timer every ten minutes. */
const slower: WorkflowGraph = {
  ...graph,
  events: [
    { id: "arrive", kind: "task" },
    { id: "tick", kind: "timer", everyMs: 600_000, fields: {} },
  ],
};
const review: ReviewSettings = { step: "check", revision: "again", approval: "ok", rejection: "bad", failure: "broken" };
const hooks: WorkforceHooks = { startSubWorkflowTasks: "function://;workforce:start", subWorkflowTaskEnded: "function://;workforce:ended" };
const pkg: WorkflowPackage = { name: "repeats", version: "1.0.0" };

/** What a workforce registers a workflow with, as `Engine.register` takes it. */
type Registration = Parameters<typeof Engine.register>[0];
const registration: Registration = {
  graph,
  maybeReview: Option.some(review),
  maybeHooks: Option.some(hooks),
  maybePackage: Option.some(pkg),
  maybePaused: Option.some(false),
};
/** Registrations that change what `registration` registers. */
const changes: ReadonlyArray<{ readonly name: string; readonly changed: Registration }> = [
  { name: "a changed graph", changed: { ...registration, graph: slower } },
  { name: "a changed package", changed: { ...registration, maybePackage: Option.some({ ...pkg, version: "1.1.0" }) } },
  { name: "no package", changed: { ...registration, maybePackage: Option.none() } },
  { name: "changed hooks", changed: { ...registration, maybeHooks: Option.some({ ...hooks, timerTurnDue: "function://;workforce:due" }) } },
  { name: "no review", changed: { ...registration, maybeReview: Option.none() } },
];

afterEach(() => {
  setSystemTime();
});

const makeBackend = () => {
  setSystemTime(new Date(START));
  return convexTest(schema, modules);
};
type Backend = ReturnType<typeof makeBackend>;

/** Registers through `workflows.register`, as a workforce does. */
const register = async (backend: Backend, sent: Registration) => {
  await backend.mutation(api.workflows.register, {
    graph: sent.graph,
    ...Record.getSomes({ review: sent.maybeReview }),
    ...Record.getSomes({ hooks: sent.maybeHooks }),
    ...Record.getSomes({ package: sent.maybePackage }),
    ...Record.getSomes({ paused: sent.maybePaused }),
  });
};

/** A `db` that keeps each write it makes: an insert by its table, any other write by the id of what it wrote. */
const recordingWrites = (db: DatabaseWriter) => {
  const writes: Array<string> = [];
  const recording: DatabaseWriter = new Proxy(db, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !WRITES.includes(prop) || typeof value !== "function") return value;
      return (...args: ReadonlyArray<unknown>) => {
        writes.push(`${prop} ${Option.getOrElse(Option.filter(Arr.head(args), Predicate.isString), () => "(no table or id)")}`);
        const written: unknown = value.apply(target, args);
        return written;
      };
    },
  });
  return { recording, writes };
};

/** Registers as `workflows.register` does, and answers every write it made to the component's tables. */
const registerWatched = (backend: Backend, sent: Registration) =>
  backend.run(async (ctx) => {
    const { recording, writes } = recordingWrites(ctx.db);
    await runEngine({ ...ctx, db: recording }, Engine.register(sent));
    return writes;
  });

const rowOf = (backend: Backend) => backend.run(async ({ db }) => await found(db.query("workflows").withIndex("by_creation_time").first()));

/**
 * The registration as the component received it. Convex sends a function's arguments as JSON with every object's keys
 * sorted (`convexToJson`), and a graph's `version` hashes its JSON in the order of its keys (`versionOf`), so the graph
 * every deploy sends is the one the row holds, as Convex stores it.
 */
const asReceived = async (backend: Backend, sent: Registration): Promise<Registration> => {
  const row = await rowOf(backend);
  return { ...sent, graph: row.graph };
};

/** Every function the component scheduled, oldest first. */
const jobsOf = async (backend: Backend) => {
  const jobs = await backend.run(async ({ db }) => await db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256));
  return jobs.map((job) => ({ id: job._id, name: job.name, args: job.args, state: job.state.kind }));
};

/** The functions scheduled under a name that are still to run, or running now. */
const liveJobs = async (backend: Backend, name: string) => {
  const jobs = await jobsOf(backend);
  return jobs.filter((job) => job.name === name && (job.state === "pending" || job.state === "inProgress"));
};

/** The ticks of the workflow's timer still to fire, with the generation each carries. */
const liveTicks = async (backend: Backend) => {
  const ticks = await liveJobs(backend, "events:timerTick");
  return ticks.map(({ args }) => args);
};

/** The retention passes still to run. */
const livePasses = async (backend: Backend) => {
  const passes = await liveJobs(backend, "retention:scheduledPass");
  return passes.map(({ id }) => id);
};

const tickOf = (generation: number) => [{ workflow: WORKFLOW, event: "tick", generation }];

/** The workflow's next retention pass, as its row names it. */
const pruningOf = (row: WorkflowRow) => Option.getOrThrow(Option.fromUndefinedOr(row.pruning));

/** The first tick the workflow's timer scheduled. */
const firstTick = async (backend: Backend) => {
  const jobs = await jobsOf(backend);
  return Option.getOrThrow(Arr.findFirst(jobs, (job) => job.name === "events:timerTick"));
};

/** The writes of a registration to the workflow's row. */
const rowWrites = (writes: ReadonlyArray<string>, row: WorkflowRow) => writes.filter((write) => write.endsWith(row._id));

describe("registering a workflow again", () => {
  test("when nothing changed writes nothing, no row with its graph above all, and schedules nothing", async () => {
    const backend = makeBackend();
    await register(backend, registration);
    const row = await rowOf(backend);
    const jobs = await jobsOf(backend);
    expect(await registerWatched(backend, await asReceived(backend, registration))).toEqual([]);
    await register(backend, registration);
    expect(await rowOf(backend)).toEqual(row);
    expect(await jobsOf(backend)).toEqual(jobs);
    expect(await liveTicks(backend)).toEqual([tickOf(row.timerGeneration)]);
    expect(await livePasses(backend)).toEqual([pruningOf(row)]);
  });

  test.each(changes)("registers $name as before: the row is replaced, and its timers start again in a new generation", async ({ changed }) => {
    const backend = makeBackend();
    await register(backend, registration);
    const before = await rowOf(backend);
    const writes = await registerWatched(backend, changed);
    // Replaced with the registration, and patched with the timers' new generation; no longer replaced again for `paused`.
    expect(rowWrites(writes, before)).toEqual([`replace ${before._id}`, `patch ${before._id}`]);
    const after = await rowOf(backend);
    const registered = {
      graph: after.graph,
      maybeReview: Option.fromUndefinedOr(after.review),
      maybeHooks: Option.fromUndefinedOr(after.hooks),
      maybePackage: Option.fromUndefinedOr(after.package),
    };
    expect(registered).toEqual({
      graph: changed.graph,
      maybeReview: changed.maybeReview,
      maybeHooks: changed.maybeHooks,
      maybePackage: changed.maybePackage,
    });
    expect(after.timerGeneration).toBeGreaterThan(before.timerGeneration);
    // The tick of the last generation stops when it fires (`Engine.timerFired`), as it always has.
    expect(await liveTicks(backend)).toEqual([tickOf(before.timerGeneration), tickOf(after.timerGeneration)]);
    expect(await livePasses(backend)).toEqual([pruningOf(after)]);
    // The same registration once more changes nothing: the tick of the new generation runs on.
    expect(await registerWatched(backend, changed)).toEqual([]);
    expect(await rowOf(backend)).toEqual(after);
  });

  test("leaves the tasks in progress as they were", async () => {
    const backend = makeBackend();
    await register(backend, registration);
    const take = { worker: "laptop", steps: [{ workflow: WORKFLOW, step: "check" }], leaseMs: 60_000 };
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { name: "running" } });
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { name: "waiting" } });
    const running = await found(backend.mutation(api.worker.take, take));
    const tables = () =>
      backend.run(async ({ db }) => ({
        tasks: await db.query("tasks").withIndex("by_creation_time").take(256),
        flows: await db.query("flows").withIndex("by_creation_time").take(256),
        stepRuns: await db.query("stepRuns").withIndex("by_creation_time").take(256),
        leases: await db.query("leases").withIndex("by_creation_time").take(256),
        placeCounts: await db.query("placeCounts").withIndex("by_creation_time").take(256),
      }));
    const before = await tables();
    expect(await registerWatched(backend, await asReceived(backend, registration))).toEqual([]);
    expect(await tables()).toEqual(before);
    await backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: running.run, endState: "ok" });
    const next = await found(backend.mutation(api.worker.take, take));
    expect(next.task.fields).toEqual({ name: "waiting" });
  });

  test("keeps a paused workflow paused, and the budgets its owner set", async () => {
    const backend = makeBackend();
    const holding = { ...registration, maybePaused: Option.some(true) };
    await register(backend, holding);
    await backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 3, cpu: 4 } });
    const row = await rowOf(backend);
    expect(await registerWatched(backend, await asReceived(backend, holding))).toEqual([]);
    // A registration that says nothing of pausing leaves it as it is.
    const unsaid = { ...registration, maybePaused: Option.none() };
    expect(await registerWatched(backend, await asReceived(backend, unsaid))).toEqual([]);
    expect(await rowOf(backend)).toEqual(row);
    const maybeSummary = Option.fromNullOr(await backend.query(api.workflows.registrationSummary, { workflow: WORKFLOW }));
    const maybeHeld = Option.map(maybeSummary, ({ paused, budgets }) => ({ paused, budgets }));
    expect(maybeHeld).toEqual(Option.some({ paused: true, budgets: { agents: 3, cpu: 4 } }));
    // Letting it go writes the row once, and leaves its timers and budgets as they were.
    expect(rowWrites(await registerWatched(backend, await asReceived(backend, registration)), row)).toEqual([`replace ${row._id}`]);
    const resumed = await rowOf(backend);
    const kept = { maybePaused: Option.fromUndefinedOr(resumed.paused), budgets: resumed.budgets, timerGeneration: resumed.timerGeneration };
    expect(kept).toEqual({ maybePaused: Option.none(), budgets: { agents: 3, cpu: 4 }, timerGeneration: row.timerGeneration });
  });

  test("starts a timer whose next tick is gone again, in a new generation, with its next retention pass", async () => {
    const backend = makeBackend();
    await register(backend, registration);
    const before = await rowOf(backend);
    // As when a tick failed: nothing schedules the next one.
    const tick = await firstTick(backend);
    await backend.run(async (ctx) => {
      await ctx.scheduler.cancel(tick.id);
    });
    expect(rowWrites(await registerWatched(backend, await asReceived(backend, registration)), before)).toEqual([`patch ${before._id}`]);
    const after = await rowOf(backend);
    expect(after.timerGeneration).toBeGreaterThan(before.timerGeneration);
    expect(await liveTicks(backend)).toEqual([tickOf(after.timerGeneration)]);
    expect(await livePasses(backend)).toEqual([pruningOf(after)]);
  });

  test("starts the timers again when the next retention pass is gone", async () => {
    const backend = makeBackend();
    await register(backend, registration);
    const before = await rowOf(backend);
    const pruning = pruningOf(before);
    await backend.run(async (ctx) => {
      await ctx.scheduler.cancel(pruning);
    });
    expect(rowWrites(await registerWatched(backend, await asReceived(backend, registration)), before)).toEqual([`patch ${before._id}`]);
    const after = await rowOf(backend);
    expect(await liveTicks(backend)).toEqual([tickOf(before.timerGeneration), tickOf(after.timerGeneration)]);
    expect(await livePasses(backend)).toEqual([pruningOf(after)]);
  });

  test("twice in a row, and after a tick, leaves one line of ticks", async () => {
    const backend = makeBackend();
    await register(backend, registration);
    await register(backend, registration);
    await register(backend, registration);
    const { timerGeneration } = await rowOf(backend);
    expect(await liveTicks(backend)).toEqual([tickOf(timerGeneration)]);
    // The tick fires, as the scheduler runs it, and schedules the next one.
    const tick = await firstTick(backend);
    await backend.run(async (ctx) => {
      await ctx.scheduler.cancel(tick.id);
    });
    await backend.mutation(internal.events.timerTick, { workflow: WORKFLOW, event: "tick", generation: timerGeneration });
    await backend.finishAllScheduledFunctions(() => {});
    expect(await registerWatched(backend, await asReceived(backend, registration))).toEqual([]);
    expect(await liveTicks(backend)).toEqual([tickOf(timerGeneration)]);
  });
});
