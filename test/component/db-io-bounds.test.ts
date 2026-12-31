import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Effect, Option, pipe } from "effect";
import { convexTest } from "convex-test";
import { lineIdOf, type OutsideFailure, type WorkflowGraph } from "../../src/graph";
import { api, internal } from "../../component/_generated/api";
import type { DatabaseReader } from "../../component/_generated/server";
import * as Engine from "../../component/engine";
import { readWorkflowPlaceTotals } from "../../component/placeCounts";
import schema from "../../component/schema";
import { ConvexWorkflowStore, WorkflowStore } from "../../component/store";
import { findUnendedFirstSubWorkflowTaskOfNewestFlow, isWaitingToBeTaken } from "../../component/tasks";
import { modules } from "./modules";
import { found } from "../present";

const WORKFLOW = "bounded";
const START = Date.parse("2026-12-20T00:00:00Z");

const graph: WorkflowGraph = {
  name: WORKFLOW,
  events: [
    { id: "arrives", kind: "task" },
    { id: "tick", kind: "timer", everyMs: 60_000, fields: { kind: "tick" } },
    { id: "recheck", kind: "change", field: "version" },
    { id: "unpark", kind: "change", field: "ready", resumes: "parked" },
  ],
  steps: [
    { id: "first", kind: "code", endStates: ["next", "parked", "failed"], retries: { limit: 3, delayMs: 1_000, giveUp: "failed" } },
    { id: "second", kind: "code", endStates: ["done"] },
  ],
  endStates: ["done", "parked", "failed", "withdrawn"],
  lines: (
    [
      { from: { event: "arrives" }, to: { step: "first" } },
      { from: { event: "tick" }, to: { step: "first" } },
      { from: { event: "recheck" }, to: { step: "second" } },
      { from: { event: "unpark" }, to: { step: "first" } },
      { from: { step: "first", endState: "next" }, to: { step: "second" } },
      { from: { step: "first", endState: "parked" }, to: { end: "parked" } },
      { from: { step: "first", endState: "failed" }, to: { end: "failed" } },
      { from: { step: "second", endState: "done" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 10 },
  inProgress: { limit: 5 },
};

const limited: OutsideFailure = { service: "claude", reason: "rate limit" };

afterEach(() => {
  setSystemTime();
});

/** Wraps a Convex `db` reader/writer to count every document returned by `query(table)` and `get(id)`. */
const trackReads = <Db extends DatabaseReader>(db: Db) => {
  const byTable = new Map<string, number>();
  const readsOf = (table: string) => Option.getOrElse(Option.fromUndefinedOr(byTable.get(table)), () => 0);
  const bump = (table: string, count: number) => byTable.set(table, readsOf(table) + count);
  const wrapQuery = (table: string, target: object): unknown =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function") return value;
        if (prop === "collect" || prop === "take") {
          return async (...args: ReadonlyArray<unknown>) => {
            const rows: ReadonlyArray<unknown> = await value.apply(obj, args);
            bump(table, rows.length);
            return rows;
          };
        }
        if (prop === "first" || prop === "unique") {
          return async (...args: ReadonlyArray<unknown>) => {
            const row: unknown = await value.apply(obj, args);
            if (Option.isSome(Option.fromNullishOr(row))) bump(table, 1);
            return row;
          };
        }
        if (prop === Symbol.asyncIterator) {
          return () => {
            const iterator: AsyncIterator<unknown> = value.apply(obj, []);
            return {
              async next() {
                const step = await iterator.next();
                if (!Option.getOrElse(Option.fromUndefinedOr(step.done), () => false)) bump(table, 1);
                return step;
              },
            };
          };
        }
        return (...args: ReadonlyArray<unknown>) => {
          const next: unknown = value.apply(obj, args);
          return Option.match(Option.fromNullishOr(next), {
            onNone: () => next,
            onSome: (present) => (typeof present === "object" ? wrapQuery(table, present) : present),
          });
        };
      },
    });
  const proxy: Db = new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop === "query") {
        return (table: Parameters<Db["query"]>[0]) => {
          const query = obj.query(table);
          return typeof query === "object" ? wrapQuery(String(table), query) : query;
        };
      }
      if (prop === "get") {
        const getFn: unknown = Reflect.get(obj, prop, receiver);
        if (typeof getFn === "function") {
          return async (...args: ReadonlyArray<unknown>) => {
            const row: unknown = await getFn.apply(obj, args);
            if (Option.isSome(Option.fromNullishOr(row))) bump("get", 1);
            return row;
          };
        }
      }
      return Reflect.get(obj, prop, receiver);
    },
  });
  return { db: proxy, readsOf };
};

const makeBackend = () => convexTest(schema, modules);
type Backend = ReturnType<typeof makeBackend>;

/** Computes exact counts directly from `flows` (ground truth) to verify `workflows.counts` after every transition. */
const verifyCountsMatchFlows = async (backend: Backend, workflow: string) => {
  const reported = await backend.query(api.workflows.counts, { workflow });
  const groundTruth = await backend.run(async ({ db }) => {
    const flows = await db
      .query("flows")
      .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow))
      .take(2048);
    const tasksAt = (place: string) => flows.filter((flow) => flow.place === place).length;
    const progressPlaces = new Set(["step:first", "step:second", `line:${lineIdOf({ from: { step: "first", endState: "next" }, to: { step: "second" } })}`]);
    const arrivalEvents = new Set(["arrives", "tick"]);
    const inProgress = new Set(flows.filter((flow) => arrivalEvents.has(flow.startedBy) && progressPlaces.has(flow.place)).map((flow) => flow.task)).size;
    return {
      lines: graph.lines.map((line) => ({
        line: line.id,
        tasks: "end" in line.from ? tasksAt(`end:${line.from.end}`) : "end" in line.to ? 0 : tasksAt(`line:${line.id}`),
      })),
      steps: graph.steps.map((step) => ({ step: step.id, tasks: tasksAt(`step:${step.id}`) })),
      ends: graph.endStates.map((end) => ({ end, tasks: tasksAt(`end:${end}`) })),
      inProgress,
    };
  });
  expect(reported.lines).toEqual(groundTruth.lines);
  expect(reported.steps).toEqual(groundTruth.steps);
  expect(reported.ends).toEqual(groundTruth.ends);
  expect(reported.runLimit.inProgress).toBe(groundTruth.inProgress);
};

describe("maintained placeCounts accuracy and O(places) reads", () => {
  test("stays exact across create, take, fail, moveToFront, complete, requeue, change-event, resume, withdraw, import, retention and remove", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Create + take + fail + moveToFront + complete across steps
    const t1 = await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { version: 1, ready: false } });
    const t2 = await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { version: 1, ready: false } });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    await backend.mutation(api.tasks.moveToFront, { workflow: WORKFLOW, tasks: [t2], note: "priority" });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    const taken1 = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    expect(taken1.task.id).toBe(t2);
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Fail with outside failure -> back to arrival queue (inProgress drops back to 0)
    await backend.mutation(api.worker.fail, { run: taken1.run, error: "rate limit", outside: limited });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Advance past retry delay, re-take, complete to intermediate line -> inProgress stays 1
    now += 120_000;
    setSystemTime(new Date(now));
    const taken2 = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    await backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: taken2.run, endState: "next" });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Trigger non-arrival change event (recheck) -> adds flow on second's line without incrementing inProgress!
    await backend.mutation(api.tasks.setFields, { task: t2, fields: { version: 2, ready: false } });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Take and park t1, then resume via change event
    const taken3 = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    await backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: taken3.run, endState: "parked" });
    await verifyCountsMatchFlows(backend, WORKFLOW);
    await backend.mutation(api.tasks.setFields, { task: t1, fields: { version: 1, ready: true } });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Complete t2 (both its arrival flow and change-event flow) to done, then requeue
    for (let i = 0; i < 2; i++) {
      const s2 = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "second" }], leaseMs: 60_000 }));
      await backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: s2.run, endState: "done" });
      await verifyCountsMatchFlows(backend, WORKFLOW);
    }
    await backend.mutation(api.tasks.requeue, { task: t2, event: "arrives", note: "retry" });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Withdraw t1 while waiting, and t2 while running
    await backend.mutation(api.tasks.withdraw, { task: t1, endState: "withdrawn", note: "cancel" });
    await verifyCountsMatchFlows(backend, WORKFLOW);
    const taken4 = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    await backend.mutation(api.tasks.withdraw, { task: t2, endState: "withdrawn", note: "cancel running" });
    await backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: taken4.run, endState: "next" });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Pause and import a task -> counts include imported flow
    await backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true });
    const owner = await backend.query(api.tasks.migrationOwner, { workflow: WORKFLOW });
    await backend.mutation(api.tasks.importTask, {
      owner,
      workflow: WORKFLOW,
      sourceId: "imp-1",
      startedBy: "arrives",
      at: { line: lineIdOf({ from: { event: "arrives" }, to: { step: "first" } }) },
      fields: { version: 1, ready: false },
      enteredAt: now,
      notes: [],
    });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Delete turn task via retention -> counts decrement
    await backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: false });
    await backend.mutation(internal.events.timerTurn, { workflow: WORKFLOW, event: "tick", generation: owner.generation });
    const turnTake = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    await backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: turnTake.run, endState: "failed" });
    await verifyCountsMatchFlows(backend, WORKFLOW);
    const turnTaskId = turnTake.task.id;
    await backend.mutation(internal.retention.deleteTurnTasks, { workflow: WORKFLOW, tasks: [turnTaskId] });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Remove workflow -> cleans up all maintained tables
    await backend.mutation(api.workflows.remove, { workflow: WORKFLOW });
    const leftover = await backend.run(async ({ db }) => ({
      counts: await db.query("placeCounts").withIndex("by_creation_time").take(256),
      state: await db.query("placeCountState").withIndex("by_creation_time").take(256),
      streaks: await db.query("flowFailureStreaks").withIndex("by_creation_time").take(256),
    }));
    expect(leftover).toEqual({ counts: [], state: [], streaks: [] });
  });

  test("backfills pre-upgrade workflows on re-register and reads 0 flows docs in counts with 120 completed tasks", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });

    // Seed 120 completed flows + 3 waiting flows directly to simulate an existing production deployment
    await backend.run(async ({ db }) => {
      // Simulate pre-upgrade state: remove placeCountState & placeCounts
      for (const row of await db.query("placeCountState").withIndex("by_creation_time").take(256)) await db.delete(row._id);
      for (const row of await db.query("placeCounts").withIndex("by_creation_time").take(256)) await db.delete(row._id);
      const linePlace = `line:${lineIdOf({ from: { event: "arrives" }, to: { step: "first" } })}`;
      for (let i = 0; i < 120; i++) {
        const task = await db.insert("tasks", { workflow: WORKFLOW, fields: { i }, files: [], endedAs: "done" });
        await db.insert("flows", { workflow: WORKFLOW, task, startedBy: "arrives", place: "end:done", enteredAt: START + i });
      }
      for (let i = 0; i < 3; i++) {
        const task = await db.insert("tasks", { workflow: WORKFLOW, fields: { i: 120 + i }, files: [] });
        await db.insert("flows", { workflow: WORKFLOW, task, startedBy: "arrives", place: linePlace, enteredAt: START + 200 + i });
      }
    });

    // Even BEFORE re-registering, fallback still returns exact counts
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Re-registering atomically initializes placeCounts
    await backend.mutation(api.workflows.register, { graph });
    await verifyCountsMatchFlows(backend, WORKFLOW);

    // Measure exact DB reads through the exact workflows.counts helper: 0 `flows` docs read, only 2 `placeCounts` rows!
    const measured = await backend.run(async ({ db }) => {
      const tracker = trackReads(db);
      const { tasksAt, inProgress } = await readWorkflowPlaceTotals(tracker.db, { name: WORKFLOW, graph });
      return {
        done: tasksAt("end:done"),
        queued: tasksAt(`line:${lineIdOf({ from: { event: "arrives" }, to: { step: "first" } })}`),
        inProgress,
        flowsRead: tracker.readsOf("flows"),
        placeCountsRead: tracker.readsOf("placeCounts"),
      };
    });
    expect(measured).toEqual({ done: 120, queued: 3, inProgress: 0, flowsRead: 0, placeCountsRead: 2 });
  });
});

describe("bounded stepRuns reads in take, notesOfTask, and fail", () => {
  test("take and fail stay O(1) even after 60 failed stepRuns on the same task, while preserving notes and call numbers", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const taskId = await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "heavy" } });

    // Create 1 note-bearing historical run (including empty-string note) + 60 note-less failed outside runs
    const flowId = await backend.run(async ({ db }) => {
      const flow = Option.getOrThrow(
        Option.fromNullOr(
          await db
            .query("flows")
            .withIndex("by_task_started_by", (q) => q.eq("task", taskId))
            .first(),
        ),
      );
      const base = {
        workflow: WORKFLOW,
        task: taskId,
        flow: flow._id,
        step: "first",
        budget: "cpu" as const,
        takenFrom: { place: flow.place, enteredAt: flow.enteredAt },
        version: "v1",
        spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 },
        used: { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 },
        files: [],
        transcripts: [],
      };
      // Run 1: ended with a real note
      await db.insert("stepRuns", { ...base, status: "ended", startedAt: now, endedAt: now + 1, endState: "next", call: 1, note: "kept note" });
      // Run 2: ended with empty string note (proves undefined < "" in Convex index)
      await db.insert("stepRuns", { ...base, status: "ended", startedAt: now + 2, endedAt: now + 3, endState: "next", call: 2, note: "" });
      // Runs 3..62: 60 failed outside runs with NO note
      for (let i = 0; i < 60; i++) {
        await db.insert("stepRuns", {
          ...base,
          status: "failed",
          startedAt: now + 10 + i,
          endedAt: now + 11 + i,
          error: "rate limit",
          outside: limited,
          call: 3 + i,
        });
      }
      return flow._id;
    });

    // Advance clock past the synthetic historical runs' startedAt (now + 69) so the new run is strictly newest
    now += 100;
    setSystemTime(new Date(now));

    // Measure `Engine.take` reads directly through ConvexWorkflowStore with read tracking!
    const takeStats = await backend.run(async (ctx) => {
      const tracker = trackReads(ctx.db);
      const store = new ConvexWorkflowStore({ ...ctx, db: tracker.db });
      const maybeTaken = await Effect.runPromise(
        pipe(
          Effect.gen(() =>
            Engine.take({ worker: "w", steps: [{ workflow: WORKFLOW, step: "first", drainOnly: false, maybeModelChoice: Option.none() }], leaseMs: 60_000 }),
          ),
          Effect.provideService(WorkflowStore, store),
        ),
      );
      const taken = Option.getOrThrow(maybeTaken);
      const runRow = Option.getOrThrow(Option.fromNullOr(await ctx.db.get(taken.run)));
      return {
        run: taken.run,
        call: runRow.call,
        notes: taken.task.notes.map(({ note }) => note),
        stepRunsRead: tracker.readsOf("stepRuns"),
      };
    });
    // Call number is 63 (latest.call + 1), both notes preserved (including ""), and only 3 stepRuns docs read
    // (1 for by_task_step latest + 2 with notes) instead of 124 (2 x 62)!
    expect(takeStats.call).toBe(63);
    expect(takeStats.notes).toEqual(["kept note", ""]);
    expect(takeStats.stepRunsRead).toBeLessThanOrEqual(4);

    // First `Engine.fail` seeds flowFailureStreaks from bounded slice (<= 64 runs)
    await backend.mutation(api.worker.fail, { run: takeStats.run, error: "rate limit", outside: limited });

    // Advance past retry delay, take again, and measure SECOND `Engine.fail` -> MUST read 0 historical stepRuns!
    now += 31 * 60_000;
    setSystemTime(new Date(now));
    const takenNext = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    const failStats = await backend.run(async (ctx) => {
      const tracker = trackReads(ctx.db);
      const store = new ConvexWorkflowStore({ ...ctx, db: tracker.db });
      await Effect.runPromise(
        pipe(
          Effect.gen(() => Engine.fail({ run: takenNext.run, error: "rate limit", maybeMeasurements: Option.none(), maybeOutside: Option.some(limited) })),
          Effect.provideService(WorkflowStore, store),
        ),
      );
      const streak = Option.getOrThrow(
        Option.fromNullOr(
          await ctx.db
            .query("flowFailureStreaks")
            .withIndex("by_flow", (q) => q.eq("flow", flowId))
            .unique(),
        ),
      );
      return {
        streak: { step: streak.step, own: streak.own, outside: streak.outside },
        stepRunsQueryReads: tracker.readsOf("stepRuns"),
      };
    });
    // 0 stepRuns table queries! (get(runId) is tracked under "get", not "stepRuns" query scans)
    expect(failStats.stepRunsQueryReads).toBe(0);
    expect(failStats.streak).toEqual({ step: "first", own: 0, outside: 62 });
  });

  test("take skips stepRuns countRunning when budget is 0 and skips progressPlaces when arrival queue is empty", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph: { ...graph, budgets: { agents: 0, cpu: 0 } } });

    const zeroBudgetReads = await backend.run(async (ctx) => {
      const tracker = trackReads(ctx.db);
      const store = new ConvexWorkflowStore({ ...ctx, db: tracker.db });
      const maybeTaken = await Effect.runPromise(
        pipe(
          Effect.gen(() =>
            Engine.take({ worker: "w", steps: [{ workflow: WORKFLOW, step: "first", drainOnly: false, maybeModelChoice: Option.none() }], leaseMs: 60_000 }),
          ),
          Effect.provideService(WorkflowStore, store),
        ),
      );
      return { taken: Option.isSome(maybeTaken), stepRunsRead: tracker.readsOf("stepRuns"), flowsRead: tracker.readsOf("flows") };
    });
    expect(zeroBudgetReads).toEqual({ taken: false, stepRunsRead: 0, flowsRead: 0 });

    // Raise budget to 10 with 5 active tasks in step:second and 0 tasks on arrival queue:
    // take on `first` must NOT scan `step:second` flows!
    await backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 10 } });
    await backend.run(async ({ db }) => {
      for (let i = 0; i < 5; i++) {
        const task = await db.insert("tasks", { workflow: WORKFLOW, fields: { i }, files: [] });
        await db.insert("flows", { workflow: WORKFLOW, task, startedBy: "arrives", place: "step:second", enteredAt: START + i });
      }
    });
    const emptyArrivalReads = await backend.run(async (ctx) => {
      const tracker = trackReads(ctx.db);
      const store = new ConvexWorkflowStore({ ...ctx, db: tracker.db });
      const maybeTaken = await Effect.runPromise(
        pipe(
          Effect.gen(() =>
            Engine.take({ worker: "w", steps: [{ workflow: WORKFLOW, step: "first", drainOnly: false, maybeModelChoice: Option.none() }], leaseMs: 60_000 }),
          ),
          Effect.provideService(WorkflowStore, store),
        ),
      );
      return { taken: Option.isSome(maybeTaken), flowsRead: tracker.readsOf("flows") };
    });
    expect(emptyArrivalReads).toEqual({ taken: false, flowsRead: 0 });
  });
});

describe("what a timer's turn reads of earlier turns in its sub-workflow step", () => {
  const STUCK = 500;
  const newestOfTimer = { workflow: "hourly", step: "maintain", startedBy: "hour" };
  /** `STUCK` turns of an hourly timer waiting in its sub-workflow step, each on four tasks that no step took. */
  const withStuckTurns = async () => {
    const backend = makeBackend();
    for (let from = 0; from < STUCK; from += 100)
      await backend.run(async ({ db }) => {
        for (let n = from; n < from + 100; n += 1) {
          const task = await db.insert("tasks", { workflow: "hourly", fields: { projects: [0, 1, 2, 3] }, files: [] });
          const flow = await db.insert("flows", { workflow: "hourly", task, startedBy: "hour", place: "step:maintain", enteredAt: START + n });
          for (let entryIndex = 0; entryIndex < 4; entryIndex += 1)
            await db.insert("subWorkflowTasks", { flow, entryIndex, workflow: "project", task: `child.${n}.${entryIndex}` });
        }
      });
    return backend;
  };
  const firstOfNewest = (backend: Backend) =>
    backend.run(async ({ db }) => {
      const tracker = trackReads(db);
      const maybeFirst = await findUnendedFirstSubWorkflowTaskOfNewestFlow(tracker.db, newestOfTimer);
      return {
        first: Option.match(maybeFirst, { onNone: () => "none", onSome: ({ maybeTask }) => Option.getOrElse(maybeTask, () => "not made") }),
        flowsRead: tracker.readsOf("flows"),
        recordsRead: tracker.readsOf("subWorkflowTasks"),
      };
    });

  test(`finds the newest turn's first task behind ${STUCK} stuck turns in one flow and one record`, async () => {
    const backend = await withStuckTurns();
    expect(await firstOfNewest(backend)).toEqual({ first: `child.${STUCK - 1}.0`, flowsRead: 1, recordsRead: 1 });
  });

  test("finds none once that task has ended, nor when the newest task in the step came by another event", async () => {
    const backend = await withStuckTurns();
    await backend.run(async ({ db }) => {
      const flow = await found(
        db
          .query("flows")
          .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", "hourly").eq("place", "step:maintain"))
          .order("desc")
          .first(),
      );
      const first = await found(
        db
          .query("subWorkflowTasks")
          .withIndex("by_flow_entry", (q) => q.eq("flow", flow._id).eq("entryIndex", 0))
          .unique(),
      );
      await db.patch(first._id, { endedAs: "done" });
    });
    expect(await firstOfNewest(backend)).toEqual({ first: "none", flowsRead: 1, recordsRead: 1 });

    const other = await withStuckTurns();
    await other.run(async ({ db }) => {
      const task = await db.insert("tasks", { workflow: "hourly", fields: { projects: [] }, files: [] });
      await db.insert("flows", { workflow: "hourly", task, startedBy: "arrive", place: "step:maintain", enteredAt: START + STUCK });
    });
    expect(await firstOfNewest(other)).toEqual({ first: "none", flowsRead: 1, recordsRead: 0 });
  });

  test("says a sub-workflow task waits to be taken until a step takes it, reading the task and at most one of its runs", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });
    const task = await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { version: 1, ready: false } });
    const waits = () =>
      backend.run(async ({ db }) => {
        const tracker = trackReads(db);
        const answer = await isWaitingToBeTaken(tracker.db, task);
        return { answer, tasksRead: tracker.readsOf("get"), runsRead: tracker.readsOf("stepRuns") };
      });
    expect(await waits()).toEqual({ answer: true, tasksRead: 1, runsRead: 0 });
    await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "first" }], leaseMs: 60_000 }));
    expect(await waits()).toEqual({ answer: false, tasksRead: 1, runsRead: 1 });
  });
});
