import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";
import { api, internal } from "../../component/_generated/api";
import type { Doc, Id } from "../../component/_generated/dataModel";
import type { DatabaseWriter } from "../../component/_generated/server";
import schema from "../../component/schema";
import { type GraphLine, lineIdOf, type WorkflowGraph } from "../../src/graph";
import { found, nth } from "../present";
import { modules } from "./modules";

/*
 * What the component does where a table holds more rows than one of its reads usually takes: it goes on past them, or
 * refuses, and never acts as if the rows it left out were not there. Every backend here enforces Convex's own limits on
 * a transaction, so a read too large for one fails its test too.
 */

const START = Date.parse("2026-12-28T00:00:00Z");
const MINUTE = 60_000;
const LONG = 600_000;

afterEach(() => {
  setSystemTime();
});

const line = (ends: Pick<GraphLine, "from" | "to">): GraphLine => ({ ...ends, id: lineIdOf(ends) });
const plain: WorkflowGraph = {
  name: "plain",
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: [line({ from: { event: "arrive" }, to: { step: "check" } }), line({ from: { step: "check", endState: "ok" }, to: { end: "done" } })],
  budgets: { agents: 0, cpu: 10 },
};
const queueOf = (event: string, step: string) => `line:${lineIdOf({ from: { event }, to: { step } })}`;

const makeBackend = (more: Readonly<Record<string, () => Promise<unknown>>> = {}) =>
  convexTest({ schema, modules: { ...modules, ...more }, transactionLimits: true });
type Backend = ReturnType<typeof makeBackend>;

/** Writes `count` entries a thousand at a time, each thousand a transaction of its own. */
const seed = async (backend: Backend, count: number, write: (db: DatabaseWriter, n: number) => Promise<unknown>) => {
  for (let from = 0; from < count; from += 1000)
    await backend.run(async ({ db }) => {
      for (let n = from; n < Math.min(count, from + 1000); n += 1) await write(db, n);
    });
};

/** A task at an end state, as one that arrived there is stored. */
const endedTask = async (db: DatabaseWriter, n: number, workflow = "plain") => {
  const task = await db.insert("tasks", { workflow, fields: { n }, files: [], endedAs: "done" });
  return await db.insert("flows", { workflow, task, startedBy: "arrive", place: "end:done", enteredAt: START + n });
};

const flowOf = (backend: Backend, task: Id<"tasks">, startedBy: string) =>
  found(
    backend.run(({ db }) =>
      db
        .query("flows")
        .withIndex("by_task_started_by", (q) => q.eq("task", task).eq("startedBy", startedBy))
        .first(),
    ),
  );

const runOf = (flow: Doc<"flows">, n: number) => ({
  workflow: flow.workflow,
  task: flow.task,
  flow: flow._id,
  budget: "cpu" as const,
  startedAt: START + n,
  endedAt: START + n + 1,
  takenFrom: { place: flow.place, enteredAt: flow.enteredAt },
  version: "v",
  call: n + 1,
  spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 1, costUsd: 1, compiles: 0 },
  used: { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 },
  files: [],
  transcripts: [],
});

describe("a task that starts a sub-workflow task for each item of a list", () => {
  const parent: WorkflowGraph = {
    ...plain,
    name: "parent",
    steps: [{ id: "delegate", kind: "workflow", endStates: ["ended"], workflow: { name: "child", each: "items" } }],
    lines: [line({ from: { event: "arrive" }, to: { step: "delegate" } }), line({ from: { step: "delegate", endState: "ended" }, to: { end: "done" } })],
  };
  const hooks = { startSubWorkflowTasks: "workforce:start", subWorkflowTaskEnded: "workforce:ended" };

  /** A backend whose organization makes a child for each entry its hook is given that has none, and counts what it made. */
  const withChildren = async (size: number) => {
    const made: Array<number> = [];
    const start = mutationGeneric({
      args: {
        parent: v.object({ workflow: v.string(), step: v.string(), task: v.string(), flow: v.id("flows") }),
        workflow: v.string(),
        entries: v.array(v.any()),
      },
      handler: async (ctx, args) => {
        for (const { entryIndex } of args.entries) {
          const maybeRecorded = Option.fromNullOr(await ctx.runQuery(api.tasks.subWorkflowTaskOf, { flow: args.parent.flow, entryIndex }));
          if (!Option.exists(maybeRecorded, (recorded) => !("task" in recorded))) continue;
          made.push(entryIndex);
          await ctx.runMutation(api.tasks.recordSubWorkflowTask, { flow: args.parent.flow, entryIndex, task: `child${entryIndex}` });
        }
      },
    });
    const backend = makeBackend({ "./workforce.ts": async () => ({ start }) });
    const settle = async (until: number) => {
      for (let round = 0; round < 20 && made.length < until; round += 1) await backend.finishAllScheduledFunctions(() => {});
    };
    await backend.mutation(api.workflows.register, { graph: parent, hooks });
    const task = await backend.mutation(api.tasks.create, { workflow: "parent", fields: { items: Array.from({ length: size }, (_, n) => ({ n })) } });
    await settle(size);
    const flow = (await flowOf(backend, task, "arrive"))._id;
    const end = (entryIndex: number) =>
      backend.mutation(api.tasks.subWorkflowTaskEnded, { flow, entryIndex, endState: "done", fields: {}, task: `child${entryIndex}`, workflow: "child" });
    const records = () =>
      backend.run(({ db }) =>
        db
          .query("subWorkflowTasks")
          .withIndex("by_flow_entry", (q) => q.eq("flow", flow))
          .take(8192),
      );
    /** The children's ends that change nothing in the parent but their own record, written as such. */
    const endAtOnce = async (before: number) => {
      const rows = (await records()).filter((row) => row.entryIndex < before);
      await seed(backend, rows.length, (db, n) => db.patch(nth(rows, n)._id, { endedAs: "done" }));
    };
    const parentEndedAs = async () => Option.fromUndefinedOr((await found(backend.query(api.tasks.get, { task }))).endedAs);
    const sweep = () => backend.mutation(api.tasks.sweepSubWorkflowSteps, { workflow: "parent", olderThanMs: -MINUTE, upTo: 100 });
    return { backend, made, settle, end, endAtOnce, records, parentEndedAs, sweep };
  };
  const upTo = (size: number) => Array.from({ length: size }, (_, n) => n);

  test(
    "goes on once each of 1,100 children has ended, in any order, and not before",
    async () => {
      const { made, end, parentEndedAs } = await withChildren(1100);
      expect(made).toEqual(upTo(1100));
      // Child 1,050 is past the first 1,024 records and child 0 is the last one a read from the end comes to.
      const held = [1050, 0];
      for (const entryIndex of made.filter((one) => !held.includes(one))) await end(entryIndex);
      expect(await parentEndedAs()).toEqual(Option.none());
      await end(1050);
      expect(await parentEndedAs()).toEqual(Option.none());
      await end(0);
      expect(await parentEndedAs()).toEqual(Option.some("done"));
    },
    LONG,
  );

  // The most a list field holds is 8,192 items, which Convex allows in one array.
  test.each([2779, 8192])(
    "starts and records each of %d children once, whatever the sweeper does, and goes on when all have ended",
    async (size) => {
      const { made, end, endAtOnce, records, parentEndedAs, settle, sweep } = await withChildren(size);
      expect(made).toEqual(upTo(size));
      for (let pass = 0; pass < 3; pass += 1) expect(await sweep()).toEqual({ restarted: 0, continued: 0 });
      await settle(size + 1);
      expect((await records()).map((row) => row.entryIndex)).toEqual(upTo(size));
      expect(made).toHaveLength(size);

      await endAtOnce(size - 3);
      await end(size - 1);
      await end(size - 3);
      expect(await parentEndedAs()).toEqual(Option.none());
      expect(await sweep()).toEqual({ restarted: 0, continued: 0 });
      await end(size - 2);
      expect(await parentEndedAs()).toEqual(Option.some("done"));
    },
    LONG,
  );

  test(
    "the sweeper starts what a lost batch left out of 2,779 children, each once",
    async () => {
      const { backend, made, records, settle, sweep } = await withChildren(2779);
      const lost = (await records()).filter((row) => row.entryIndex >= 1500);
      await seed(backend, lost.length, (db, n) => db.delete(nth(lost, n)._id));
      made.length = 1500;
      expect(await sweep()).toEqual({ restarted: 0, continued: 1 });
      await settle(2779);
      expect(made).toEqual(upTo(2779));
      expect((await records()).map((row) => row.entryIndex)).toEqual(upTo(2779));
    },
    LONG,
  );

  test(
    "what a step's sub-workflow tasks spent counts every one of 1,100",
    async () => {
      const backend = makeBackend();
      await seed(backend, 1100, async (db, n) => {
        const flow = await found(db.get(await endedTask(db, n)));
        await db.patch(flow.task, { parent: { workflow: "parent", step: "delegate", task: `parent${n % 2}`, flow: "f", entryIndex: n } });
        await db.insert("stepRuns", { ...runOf(flow, n), step: "check", status: "ended" });
      });
      const spent = await backend.query(api.steps.subWorkflowSpend, { parent: { workflow: "parent", step: "delegate" }, since: 0 });
      expect({ costUsd: spent.spend.costUsd, parentTasks: spent.parentTasks }).toEqual({ costUsd: 1100, parentTasks: 2 });
    },
    LONG,
  );
});

describe("tasks.find", () => {
  const at = { end: "done" };
  const fieldsOf = (tasks: ReadonlyArray<{ readonly fields: unknown }>) => tasks.map(({ fields }) => fields);

  test(
    "finds the oldest and the newest of 2,100 tasks, at a place and in the whole workflow",
    async () => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph: plain });
      await seed(backend, 2100, (db, n) => endedTask(db, n));
      for (const n of [5, 2099]) {
        expect(fieldsOf(await backend.query(api.tasks.find, { workflow: "plain", where: { n }, at, limit: 10 }))).toEqual([{ n }]);
        expect(fieldsOf(await backend.query(api.tasks.find, { workflow: "plain", where: { n }, limit: 10 }))).toEqual([{ n }]);
      }
      expect(await backend.query(api.tasks.find, { workflow: "plain", where: { n: 2100 }, at, limit: 10 })).toEqual([]);
      expect(await backend.query(api.tasks.find, { workflow: "plain", where: { n: 2100 }, limit: 10 })).toEqual([]);
      expect(fieldsOf(await backend.query(api.tasks.find, { workflow: "plain", at, limit: 3 }))).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    },
    LONG,
  );

  test(
    "says it couldn't look at every one of 12,100 tasks, unless what it looked at is enough",
    async () => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph: plain });
      await seed(backend, 12_100, (db, n) => endedTask(db, n));
      for (const place of [{}, { at }]) {
        const find = (n: number, limit: number) => backend.query(api.tasks.find, { workflow: "plain", where: { n }, limit, ...place });
        expect(fieldsOf(await find(5, 1))).toEqual([{ n: 5 }]);
        await expect(find(12_099, 1)).rejects.toThrow("TooManyRows");
        // One match of the ten asked for: there may be more past what one transaction reads.
        await expect(find(5, 10)).rejects.toThrow("TooManyRows");
      }
      expect(fieldsOf(await backend.query(api.tasks.find, { workflow: "plain", where: { n: 11_999 }, limit: 1 }))).toEqual([{ n: 11_999 }]);
    },
    LONG,
  );

  test("finds a task behind the flows that changes to it started", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph: plain });
    const task = await backend.mutation(api.tasks.create, { workflow: "plain", fields: { n: 1 } });
    // Their event sorts before the one that brought the task in.
    await seed(backend, 70, (db, n) => db.insert("flows", { workflow: "plain", task, startedBy: "a change", place: "end:done", enteredAt: START + n }));
    expect(fieldsOf(await backend.query(api.tasks.find, { workflow: "plain", where: { n: 1 }, limit: 1 }))).toEqual([{ n: 1 }]);
  });
});

describe("stepStats", () => {
  test.each([
    { runs: 5000, covered: 5000 },
    { runs: 10_500, covered: 10_000 },
  ])(
    "of $runs runs, the last 904 failed, covers the newest $covered",
    async ({ runs, covered }) => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph: plain });
      const flow = await flowOf(backend, await backend.mutation(api.tasks.create, { workflow: "plain", fields: {} }), "arrive");
      await seed(backend, runs, (db, n) => db.insert("stepRuns", { ...runOf(flow, n), step: "check", status: n < runs - 904 ? "ended" : "failed" }));
      const stats = await backend.query(api.steps.stepStats, { workflow: "plain", step: "check", since: 0 });
      expect({ calls: stats.calls, failed: stats.failed, costUsd: stats.spend.costUsd }).toEqual({ calls: covered, failed: 904, costUsd: covered });
      // The runs before them, by a narrower range.
      const older = await backend.query(api.steps.stepStats, { workflow: "plain", step: "check", since: 0, until: START + runs - covered });
      expect({ calls: older.calls, failed: older.failed }).toEqual({ calls: runs - covered, failed: 0 });
    },
    LONG,
  );
});

describe("work behind a long queue", () => {
  const timed: WorkflowGraph = {
    ...plain,
    name: "timed",
    events: [
      { id: "arrive", kind: "task" },
      { id: "tick", kind: "timer", everyMs: MINUTE, fields: { n: -1 } },
    ],
    lines: [...plain.lines, line({ from: { event: "tick" }, to: { step: "check" } })],
  };
  const waiting = async (db: DatabaseWriter, input: { readonly place: string; readonly startedBy: string; readonly n: number }) => {
    const task = await db.insert("tasks", { workflow: "timed", fields: { n: input.n }, files: [] });
    await db.insert("flows", { workflow: "timed", task, startedBy: input.startedBy, place: input.place, enteredAt: START + input.n });
  };

  test(
    "an event with work behind 600 other tasks can't be taken out of the graph",
    async () => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph: timed });
      // A task sent back through another event keeps the one that brought it in.
      await seed(backend, 601, (db, n) => waiting(db, { place: queueOf("arrive", "check"), startedBy: n === 600 ? "tick" : "arrive", n }));
      await expect(backend.mutation(api.workflows.register, { graph: { ...plain, name: "timed" } })).rejects.toThrow("event tick still owns work");
    },
    LONG,
  );

  test(
    "a timer whose earlier turn waits behind 600 other tasks starts no second one",
    async () => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph: timed });
      await seed(backend, 601, (db, n) => waiting(db, { place: queueOf("tick", "check"), startedBy: n === 600 ? "tick" : "arrive", n }));
      const { generation } = await backend.query(api.tasks.migrationOwner, { workflow: "timed" });
      await backend.mutation(internal.events.timerTurn, { workflow: "timed", event: "tick", generation });
      const skipped = await backend.query(api.events.skippedTimerTurns, { workflow: "timed" });
      expect(skipped.map(({ reason }) => reason)).toEqual(["an earlier turn still waits to be taken by check"]);
    },
    LONG,
  );

  test(
    "a value with a task in progress behind 2,100 others is not started a second time",
    async () => {
      const backend = makeBackend();
      const graph: WorkflowGraph = {
        ...plain,
        name: "timed",
        steps: [
          { id: "check", kind: "code", endStates: ["ok"] },
          { id: "finish", kind: "code", endStates: ["ok"] },
        ],
        lines: [
          line({ from: { event: "arrive" }, to: { step: "check" } }),
          line({ from: { step: "check", endState: "ok" }, to: { step: "finish" } }),
          line({ from: { step: "finish", endState: "ok" }, to: { end: "done" } }),
        ],
        inProgress: { limit: 1, per: "n" },
      };
      await backend.mutation(api.workflows.register, { graph });
      const between = `line:${lineIdOf({ from: { step: "check", endState: "ok" }, to: { step: "finish" } })}`;
      await seed(backend, 2101, (db, n) => waiting(db, { place: between, startedBy: "arrive", n }));
      const take = () => backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: "timed", step: "check" }], leaseMs: MINUTE });
      await backend.mutation(api.tasks.create, { workflow: "timed", fields: { n: 2100 } });
      expect(Option.fromNullOr(await take())).toEqual(Option.none());
      await backend.mutation(api.tasks.create, { workflow: "timed", fields: { n: 5000 } });
      expect((await found(take())).task.fields).toEqual({ n: 5000 });
    },
    LONG,
  );
});

describe("a task with 300 flows that changes to it started", () => {
  const watched: WorkflowGraph = {
    ...plain,
    name: "watched",
    events: [
      { id: "arrive", kind: "task" },
      { id: "a change", kind: "change", field: "version" },
      { id: "supplied", kind: "change", field: "supply", resumes: "parked" },
      { id: "tick", kind: "timer", everyMs: MINUTE, fields: {} },
    ],
    steps: [{ id: "check", kind: "code", endStates: ["ok", "short"] }],
    endStates: ["done", "parked", "withdrawn"],
    lines: [
      ...plain.lines,
      line({ from: { event: "a change" }, to: { step: "check" } }),
      line({ from: { event: "supplied" }, to: { step: "check" } }),
      line({ from: { event: "tick" }, to: { step: "check" } }),
      line({ from: { step: "check", endState: "short" }, to: { end: "parked" } }),
    ],
  };
  /** A task whose arrival, by `startedBy`, is at `place`, with 300 flows a change started, which sort before it, at the end. */
  const changedOften = async (input: { readonly startedBy: string; readonly place: string }) => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph: watched });
    const task = await backend.run(async ({ db }) => {
      const id = await db.insert("tasks", { workflow: "watched", fields: { version: 1, supply: 1 }, files: [], endedAs: "done" });
      await db.insert("flows", { workflow: "watched", task: id, enteredAt: START, ...input });
      return id;
    });
    const change = (place: string, n: number) => (db: DatabaseWriter) =>
      db.insert("flows", { workflow: "watched", task, startedBy: "a change", place, enteredAt: START + n });
    await seed(backend, 300, (db, n) => change("end:done", n)(db));
    const flows = () =>
      backend.run(({ db }) =>
        db
          .query("flows")
          .withIndex("by_task_started_by", (q) => q.eq("task", task))
          .take(1000),
      );
    return { backend, task, change, flows };
  };

  test("is sent back through its event", async () => {
    const { backend, task } = await changedOften({ startedBy: "arrive", place: "end:done" });
    await backend.mutation(api.tasks.requeue, { task, event: "arrive", note: "again" });
    expect((await flowOf(backend, task, "arrive")).place).toBe(queueOf("arrive", "check"));
  });

  test("is resumed by the change it is parked for", async () => {
    const { backend, task } = await changedOften({ startedBy: "arrive", place: "end:parked" });
    await backend.mutation(api.tasks.setFields, { task, fields: { version: 1, supply: 2 } });
    expect((await flowOf(backend, task, "arrive")).place).toBe(queueOf("supplied", "check"));
  });

  test("is not started again by a change while the last one's flow still waits", async () => {
    const { backend, task, change, flows } = await changedOften({ startedBy: "arrive", place: "end:done" });
    await backend.run(({ db }) => change(queueOf("a change", "check"), 300)(db));
    await backend.mutation(api.tasks.setFields, { task, fields: { version: 2, supply: 1 } });
    expect(await flows()).toHaveLength(302);
  });

  test("goes whole when retention deletes it", async () => {
    const { backend, task, flows } = await changedOften({ startedBy: "tick", place: "end:done" });
    expect(await backend.mutation(internal.retention.deleteTurnTasks, { workflow: "watched", tasks: [task] })).toEqual({ tasks: 1, runs: 0 });
    expect(await flows()).toEqual([]);
  });
});

test("an inputs gate that found nothing changed 300 times still knows what its last settled turn read", async () => {
  setSystemTime(new Date(START + 1000 * MINUTE));
  const gated: WorkflowGraph = {
    ...plain,
    name: "gated",
    steps: [
      { id: "gate", kind: "code", endStates: ["changed", "unchanged"], inputsSettledBy: ["done"] },
      { id: "check", kind: "code", endStates: ["ok"] },
    ],
    endStates: ["done", "same"],
    lines: [
      line({ from: { event: "arrive" }, to: { step: "gate" } }),
      line({ from: { step: "gate", endState: "changed" }, to: { step: "check" } }),
      line({ from: { step: "gate", endState: "unchanged" }, to: { end: "same" } }),
      line({ from: { step: "check", endState: "ok" }, to: { end: "done" } }),
    ],
  };
  const backend = makeBackend();
  await backend.mutation(api.workflows.register, { graph: gated });
  const turn = async (db: DatabaseWriter, input: { readonly n: number; readonly end: string; readonly fingerprint: string }) => {
    const task = await db.insert("tasks", { workflow: "gated", fields: {}, files: [], endedAs: input.end });
    const flow = await db.insert("flows", { workflow: "gated", task, startedBy: "arrive", place: `end:${input.end}`, enteredAt: START + input.n });
    await db.insert("stepRuns", { ...runOf(await found(db.get(flow)), input.n), step: "gate", status: "ended", fingerprint: input.fingerprint });
  };
  // Two settled turns: the one that started last ended first.
  await backend.run(async ({ db }) => {
    await turn(db, { n: 1, end: "done", fingerprint: "newest inputs" });
    await turn(db, { n: 0, end: "done", fingerprint: "older inputs" });
    const settled = db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", "gated").eq("place", "end:done"));
    await db.patch((await found(settled.first()))._id, { enteredAt: START + 5 });
  });
  await seed(backend, 300, (db, n) => turn(db, { n: 10 + n, end: "same", fingerprint: "newest inputs" }));
  await backend.mutation(api.tasks.create, { workflow: "gated", fields: {} });
  const taken = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: "gated", step: "gate" }], leaseMs: MINUTE }));
  expect(Option.fromUndefinedOr(taken.lastFingerprint)).toEqual(Option.some("newest inputs"));
});
