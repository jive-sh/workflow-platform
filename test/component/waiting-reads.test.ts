import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import { graphHashOf } from "../../src/registration-summary";
import { couldHandOut, findWaitedStep } from "../../src/workflows/waiting";
import { api, internal } from "../../component/_generated/api";
import type { DatabaseReader } from "../../component/_generated/server";
import schema from "../../component/schema";
import { findTakeableSteps } from "../../component/worker";
import { modules } from "./modules";
import { found } from "../present";

/**
 * What a signed-in person's machine watches between takes (`worker.takeableSteps`, behind the organization's
 * `workers:waiting`), measured as Convex bills it: the documents one run reads, and which writes of an idle server touch a
 * range it read, so that Convex runs it again. The workflow is shaped like skill refinement, which a laptop serves: a
 * task line through two steps, and a 5-minute timer whose turns the laptop takes, all on one budget.
 */
const WORKFLOW = "refinement";
const START = Date.parse("2026-12-31T00:00:00Z");
const TURN_EVERY_MS = 300_000;
const TURNS_A_DAY = 86_400_000 / TURN_EVERY_MS;
const LAPTOP = "laptop";
const STEPS = ["classify", "draft", "requeueDue"];
/** More rows than any table here holds, so a snapshot sees all of them. */
const SNAPSHOT_ROWS = 1_000;

const lines = [
  { from: { event: "feedback" }, to: { step: "classify" } },
  { from: { step: "classify", endState: "classified" }, to: { step: "draft" } },
  { from: { step: "draft", endState: "drafted" }, to: { end: "installed" } },
  { from: { event: "requeue" }, to: { step: "requeueDue" } },
  { from: { step: "requeueDue", endState: "checked" }, to: { end: "checked" } },
] as const;
const graph: WorkflowGraph = {
  name: WORKFLOW,
  events: [
    { id: "feedback", kind: "task" },
    { id: "requeue", kind: "timer", everyMs: TURN_EVERY_MS, fields: {} },
  ],
  steps: [
    { id: "classify", kind: "code", endStates: ["classified"] },
    { id: "draft", kind: "code", endStates: ["drafted"] },
    { id: "requeueDue", kind: "code", endStates: ["checked"] },
  ],
  endStates: ["installed", "checked"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};

afterEach(() => {
  setSystemTime();
});

const makeBackend = () => convexTest(schema, modules);
type Backend = ReturnType<typeof makeBackend>;

/** An index field bound to one value by a read: `notBefore` is bound to no value for a flow that waits for no retry. */
interface Bound {
  readonly field: string;
  readonly value: unknown;
}
/** One index range a run read, by the values its index fields were bound to, and how many documents it returned. */
interface RangeRead {
  readonly table: string;
  readonly bounds: ReadonlyArray<Bound>;
  readonly documents: number;
}

/**
 * Wraps a Convex `db` reader to record each index range a query reads. Only equality bounds are recorded; a read that
 * bounds a range any other way fails the test, since this file couldn't say which writes touch it.
 */
const recordRanges = <Db extends DatabaseReader>(db: Db, ranges: Array<RangeRead>): Db => {
  const ends = new Set<string | symbol>(["first", "unique", "take", "collect"]);
  const documentsIn = (answer: unknown): number => (Array.isArray(answer) ? answer.length : Option.isSome(Option.fromNullishOr(answer)) ? 1 : 0);
  const wrapRange = (table: string, bounds: ReadonlyArray<Bound>, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function" || !ends.has(prop)) return value;
        return async (...args: ReadonlyArray<unknown>) => {
          const answer: unknown = await value.apply(obj, args);
          ranges.push({ table, bounds, documents: documentsIn(answer) });
          return answer;
        };
      },
    });
  const wrapQuery = (table: string, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (prop !== "withIndex" || typeof value !== "function") return value;
        return (index: unknown, range: (q: object) => unknown) => {
          const bounds: Array<Bound> = [];
          const recorder = {
            eq: (field: string, bound: unknown) => {
              bounds.push({ field, value: bound });
              return recorder;
            },
          };
          range(recorder);
          const ranged: unknown = value.apply(obj, [index, range]);
          return Option.match(Option.fromNullishOr(ranged), {
            onNone: () => ranged,
            onSome: (present) => (typeof present === "object" ? wrapRange(table, bounds, present) : present),
          });
        };
      },
    });
  return new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop !== "query") return Reflect.get(obj, prop, receiver);
      return (table: Parameters<Db["query"]>[0]) => wrapQuery(String(table), obj.query(table));
    },
  });
};

/**
 * What the app says of the served steps from the graph it installs (`readTakeableSteps`): the graph's hash, and each
 * step's budget and queues. `another` stands for an app running another graph than the one registered.
 */
const installedOf = (input: { readonly another: boolean }) => ({
  graphHash: input.another ? "another graph" : graphHashOf(graph),
  steps: STEPS.flatMap((step) => Option.toArray(Option.map(findWaitedStep(graph, step), ({ budget, places }) => ({ step, budget, places: [...places] })))),
});
type Installed = ReturnType<typeof installedOf>;

/**
 * One run of what the machine watches: its answer, and the ranges it read, kept here rather than passed out of the run.
 * With `maybeInstalled`, as the organization's `waiting` asks it; without, as a caller that says nothing of its graph.
 */
const watch = async (backend: Backend, maybeInstalled: Option.Option<Installed> = Option.none()) => {
  const ranges: Array<RangeRead> = [];
  const asked = { workflow: WORKFLOW, steps: STEPS, ...Option.match(maybeInstalled, { onNone: () => ({}), onSome: (installed) => ({ installed }) }) };
  const answer = await backend.run(async ({ db }) => Option.getOrElse(await findTakeableSteps(recordRanges(db, ranges), asked), () => []));
  return { answer, ranges };
};

/** How many ranges, and how many documents, a run read in each table. */
const readsOf = (ranges: ReadonlyArray<RangeRead>) =>
  Object.fromEntries(
    ["workflows", "registrationSummaries", "flows", "stepRuns"].map((table) => {
      const inTable = ranges.filter((range) => range.table === table);
      return [table, { ranges: inTable.length, documents: inTable.reduce((sum, range) => sum + range.documents, 0) }];
    }),
  );

/** Every row of the tables the query reads, by id, with its table and contents. */
const snapshot = (backend: Backend) =>
  backend.run(async ({ db }) => {
    const rows = [
      ...(await db.query("workflows").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "workflows", row })),
      ...(await db.query("registrationSummaries").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "registrationSummaries", row })),
      ...(await db.query("flows").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "flows", row })),
      ...(await db.query("stepRuns").withIndex("by_creation_time").take(SNAPSHOT_ROWS)).map((row) => ({ table: "stepRuns", row })),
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

/** A field of a stored row by its dotted path (`resumeFrom.step`), or none where the row has none. */
const fieldOf = (row: object, path: string): Option.Option<unknown> => {
  let maybeAt: Option.Option<unknown> = Option.some(row);
  for (const key of path.split(".")) {
    const maybeObject = Option.filter(Option.flatMap(maybeAt, Option.fromNullishOr), (at): at is object => typeof at === "object");
    maybeAt = Option.flatMap(maybeObject, (at) => Option.fromUndefinedOr(Reflect.get(at, key)));
  }
  return maybeAt;
};

/** Whether a row's field holds the value a read bound it to, none matching only a row without that field. */
const holds = (row: object, { field, value }: Bound): boolean => {
  const maybeBound = Option.fromUndefinedOr(value);
  const maybeField = fieldOf(row, field);
  if (Option.isNone(maybeBound)) return Option.isNone(maybeField);
  return Option.isSome(maybeField) && maybeField.value === maybeBound.value;
};

/**
 * Whether a version of a row lies in a range the run read. A range is taken as covering every row its bounds match, even
 * past the last document a `first` or `take` returned: that can only count more runs than Convex makes, never fewer.
 */
const lies = (range: RangeRead, version: { readonly table: string; readonly row: object }): boolean => {
  if (range.table !== version.table) return false;
  return range.bounds.every((bound) => holds(version.row, bound));
};

/** Whether Convex runs the watched query again after `write`: whether it changes a row in a range the last run read. */
const runsAgainAfter = async (backend: Backend, write: () => Promise<unknown>, maybeInstalled: Option.Option<Installed> = Option.none()): Promise<boolean> => {
  const { ranges } = await watch(backend, maybeInstalled);
  const before = await snapshot(backend);
  await write();
  const after = await snapshot(backend);
  return changedVersions(before, after).some((version) => ranges.some((range) => lies(range, version)));
};

/** What the warm machines' per-step query says of the same steps, put through `couldHandOut` one by one. */
const askedOneByOne = async (backend: Backend) => {
  const takeable: Array<{ readonly step: string; readonly heads: Array<string> }> = [];
  for (const step of STEPS) {
    const maybeState = Option.fromNullOr(await backend.query(api.worker.waiting, { workflow: WORKFLOW, step }));
    if (Option.isSome(maybeState) && couldHandOut(maybeState.value)) takeable.push({ step, heads: [...maybeState.value.heads] });
  }
  return takeable;
};
const askedTogether = async (backend: Backend, maybeInstalled: Option.Option<Installed> = Option.none()) => {
  const asked = { workflow: WORKFLOW, steps: STEPS, ...Option.match(maybeInstalled, { onNone: () => ({}), onSome: (installed) => ({ installed }) }) };
  return Option.getOrElse(Option.fromNullOr(await backend.query(api.worker.takeableSteps, asked)), () => []);
};

const stepsOf = (answer: ReadonlyArray<{ readonly step: string }>) => answer.map(({ step }) => step);

const registered = async () => {
  setSystemTime(new Date(START));
  const backend = makeBackend();
  await backend.mutation(api.workflows.register, { graph });
  const generation = await backend.run(async ({ db }) => (await found(db.query("workflows").withIndex("by_creation_time").first())).timerGeneration);
  return { backend, generation };
};
const takeOf = (step: string) => ({ worker: LAPTOP, steps: [{ workflow: WORKFLOW, step }], leaseMs: 60_000 });

/** The one run that is running now. */
const runningRun = (backend: Backend) =>
  backend.run(async ({ db }) => {
    const run = await found(
      db
        .query("stepRuns")
        .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", WORKFLOW).eq("budget", "cpu").eq("status", "running"))
        .first(),
    );
    return { run: run._id };
  });

/** A change that should wake a machine at once, from a state where no step it serves shows `shows`. */
interface Wake {
  readonly name: string;
  readonly prepare: (backend: Backend) => Promise<unknown>;
  readonly write: (backend: Backend) => Promise<unknown>;
  readonly shows: string;
}
const wakes: ReadonlyArray<Wake> = [
  {
    name: "a task arrives",
    prepare: () => Promise.resolve(),
    write: (backend) => backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } }),
    shows: "classify",
  },
  {
    name: "a run ends and frees the budget a task waits on",
    prepare: async (backend) => {
      await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } });
      await backend.mutation(api.worker.take, takeOf("classify"));
      await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "b" } });
    },
    write: async (backend) => backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: (await runningRun(backend)).run, endState: "classified" }),
    shows: "classify",
  },
  {
    name: "its workflow is resumed",
    prepare: async (backend) => {
      await backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true });
      await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } });
    },
    write: (backend) => backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: false }),
    shows: "classify",
  },
  {
    name: "its budget is raised from 0",
    prepare: async (backend) => {
      await backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 0 } });
      await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } });
    },
    write: (backend) => backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 1 } }),
    shows: "classify",
  },
];

describe("what a signed-in person's machine watches between takes", () => {
  test("answers what the steps' own states say one by one, through arrivals, takes, a full budget, a pause and completions", async () => {
    const { backend, generation } = await registered();
    const maybeInstalled = Option.some(installedOf({ another: false }));
    const ask = async () => ({
      together: await askedTogether(backend),
      fromSummary: await askedTogether(backend, maybeInstalled),
      oneByOne: await askedOneByOne(backend),
    });
    const states: Array<() => Promise<unknown>> = [
      () => backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } }),
      () => backend.mutation(internal.events.timerTurn, { workflow: WORKFLOW, event: "requeue", generation }),
      () => backend.mutation(api.worker.take, takeOf("classify")),
      () => backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "b" } }),
      () => backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true }),
      () => backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: false }),
      () => backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 0 } }),
      () => backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 2 } }),
      () => backend.mutation(api.worker.take, takeOf("requeueDue")),
    ];
    const answers = [await ask()];
    for (const change of states) {
      await change();
      answers.push(await ask());
    }
    for (const { together, fromSummary, oneByOne } of answers) expect({ together, fromSummary }).toEqual({ together: oneByOne, fromSummary: oneByOne });
    const shown = answers.map(({ together }) => stepsOf(together).join(" "));
    expect(shown).toEqual(["", "classify", "classify requeueDue", "", "", "", "", "", "classify requeueDue", ""]);
  });

  test("is none for a workflow not registered, and leaves out a step the workflow doesn't have", async () => {
    const { backend } = await registered();
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } });
    expect(Option.fromNullOr(await backend.query(api.worker.takeableSteps, { workflow: "elsewhere", steps: STEPS }))).toEqual(Option.none());
    const maybeAnswer = Option.fromNullOr(await backend.query(api.worker.takeableSteps, { workflow: WORKFLOW, steps: ["publish", "classify", "classify"] }));
    expect(Option.map(maybeAnswer, stepsOf)).toEqual(Option.some(["classify"]));
  });

  test("reads the workflow's row once per run, and no queue while it is paused or its budget is 0", async () => {
    const { backend } = await registered();
    // Each step has one line into it and may have an interrupted task: two empty ranges, and no running runs read.
    expect(readsOf((await watch(backend)).ranges)).toEqual({
      workflows: { ranges: 1, documents: 1 },
      registrationSummaries: { ranges: 0, documents: 0 },
      flows: { ranges: 6, documents: 0 },
      stepRuns: { ranges: 0, documents: 0 },
    });
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } });
    expect(readsOf((await watch(backend)).ranges)).toEqual({
      workflows: { ranges: 1, documents: 1 },
      registrationSummaries: { ranges: 0, documents: 0 },
      flows: { ranges: 6, documents: 1 },
      stepRuns: { ranges: 1, documents: 0 },
    });
    await backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true });
    expect(readsOf((await watch(backend)).ranges)).toEqual({
      workflows: { ranges: 1, documents: 1 },
      registrationSummaries: { ranges: 0, documents: 0 },
      flows: { ranges: 0, documents: 0 },
      stepRuns: { ranges: 0, documents: 0 },
    });
    await backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: false });
    await backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 0 } });
    expect(readsOf((await watch(backend)).ranges)).toEqual({
      workflows: { ranges: 1, documents: 1 },
      registrationSummaries: { ranges: 0, documents: 0 },
      flows: { ranges: 0, documents: 0 },
      stepRuns: { ranges: 0, documents: 0 },
    });
  });

  test(`runs again ${2 * TURNS_A_DAY} times a day on an idle server: each timer turn's arrival and take, and nothing else`, async () => {
    const { backend, generation } = await registered();
    const writes: ReadonlyArray<{ readonly name: string; readonly write: () => Promise<unknown> }> = [
      { name: "a timer turn arrives", write: () => backend.mutation(internal.events.timerTurn, { workflow: WORKFLOW, event: "requeue", generation }) },
      { name: "the laptop takes it", write: () => backend.mutation(api.worker.take, takeOf("requeueDue")) },
      {
        name: "its lease is renewed",
        write: async () => backend.mutation(api.worker.heartbeat, { run: (await runningRun(backend)).run, leaseMs: 60_000 }),
      },
      {
        name: "its run completes",
        write: async () => backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: (await runningRun(backend)).run, endState: "checked" }),
      },
      {
        name: "a later turn is skipped",
        write: () => backend.mutation(api.events.refuseTimerTurn, { workflow: WORKFLOW, event: "requeue", generation, reason: "nobody took the last" }),
      },
    ];
    const reruns: Array<{ readonly turn: number; readonly name: string; readonly again: boolean }> = [];
    for (const turn of [1, 2, 3]) {
      setSystemTime(new Date(START + turn * TURN_EVERY_MS));
      for (const { name, write } of writes) reruns.push({ turn, name, again: await runsAgainAfter(backend, write) });
    }
    expect(reruns.filter(({ again }) => again).map(({ turn, name }) => `${turn}: ${name}`)).toEqual(
      [1, 2, 3].flatMap((turn) => [`${turn}: a timer turn arrives`, `${turn}: the laptop takes it`]),
    );
    expect(await askedTogether(backend)).toEqual([]);
  });

  test.each(wakes)("wakes a waiting machine at once when $name", async ({ prepare, write, shows }) => {
    const { backend } = await registered();
    await prepare(backend);
    expect(stepsOf(await askedTogether(backend))).not.toContain(shows);
    expect(await runsAgainAfter(backend, () => write(backend))).toBe(true);
    expect(stepsOf(await askedTogether(backend))).toContain(shows);
  });

  test.each(wakes)("wakes a machine that asks from the installed graph at once when $name", async ({ prepare, write, shows }) => {
    const { backend } = await registered();
    const maybeInstalled = Option.some(installedOf({ another: false }));
    await prepare(backend);
    expect(stepsOf(await askedTogether(backend, maybeInstalled))).not.toContain(shows);
    expect(await runsAgainAfter(backend, () => write(backend), maybeInstalled)).toBe(true);
    expect(stepsOf(await askedTogether(backend, maybeInstalled))).toContain(shows);
  });

  test("reads the registration summary, not the row, while the app runs the graph registered, and the row when it runs another", async () => {
    const { backend } = await registered();
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { item: "a" } });
    const fromSummary = await watch(backend, Option.some(installedOf({ another: false })));
    expect(readsOf(fromSummary.ranges)).toEqual({
      workflows: { ranges: 0, documents: 0 },
      registrationSummaries: { ranges: 1, documents: 1 },
      flows: { ranges: 6, documents: 1 },
      stepRuns: { ranges: 1, documents: 0 },
    });
    const ofAnother = await watch(backend, Option.some(installedOf({ another: true })));
    expect(readsOf(ofAnother.ranges)).toEqual({
      workflows: { ranges: 1, documents: 1 },
      registrationSummaries: { ranges: 1, documents: 1 },
      flows: { ranges: 6, documents: 1 },
      stepRuns: { ranges: 1, documents: 0 },
    });
    const fromRow = await watch(backend);
    expect({ fromSummary: fromSummary.answer, ofAnother: ofAnother.answer }).toEqual({ fromSummary: fromRow.answer, ofAnother: fromRow.answer });
    expect(stepsOf(fromRow.answer)).toEqual(["classify"]);
  });

  test(`asked from the installed graph, runs again ${2 * TURNS_A_DAY} times an idle day, never for a write to the row alone, reading under 1 MB`, async () => {
    const { backend, generation } = await registered();
    const maybeInstalled = Option.some(installedOf({ another: false }));
    // Each pass records a new time, so each one changes the row.
    let passes = 0;
    const retentionPass = () => {
      passes += 1;
      return backend.mutation(internal.retention.recordPass, { workflow: WORKFLOW, at: START + passes, runs: 0, turnTasks: 0, scheduleNext: false });
    };
    const writes: ReadonlyArray<{ readonly name: string; readonly write: () => Promise<unknown> }> = [
      { name: "a timer turn arrives", write: () => backend.mutation(internal.events.timerTurn, { workflow: WORKFLOW, event: "requeue", generation }) },
      { name: "the laptop takes it", write: () => backend.mutation(api.worker.take, takeOf("requeueDue")) },
      {
        name: "its lease is renewed",
        write: async () => backend.mutation(api.worker.heartbeat, { run: (await runningRun(backend)).run, leaseMs: 60_000 }),
      },
      {
        name: "its run completes",
        write: async () => backend.mutation(api.worker.complete, { workflow: WORKFLOW, run: (await runningRun(backend)).run, endState: "checked" }),
      },
      { name: "a retention pass is recorded on the row", write: retentionPass },
    ];
    const reruns: Array<string> = [];
    for (const turn of [1, 2, 3]) {
      setSystemTime(new Date(START + turn * TURN_EVERY_MS));
      for (const { name, write } of writes) if (await runsAgainAfter(backend, write, maybeInstalled)) reruns.push(`${turn}: ${name}`);
    }
    expect(reruns).toEqual([1, 2, 3].flatMap((turn) => [`${turn}: a timer turn arrives`, `${turn}: the laptop takes it`]));
    // The same write to the row runs a watcher that reads the row again: what reading the summary saves.
    expect(await runsAgainAfter(backend, retentionPass)).toBe(true);
    // Each run reads the summary and, at most, the one flow at the head of the timer's queue; every other range is empty.
    const { summaryBytes, flowBytes } = await backend.run(async ({ db }) => ({
      summaryBytes: JSON.stringify(await found(db.query("registrationSummaries").withIndex("by_creation_time").first())).length,
      flowBytes: JSON.stringify(await found(db.query("flows").withIndex("by_creation_time").first())).length,
    }));
    expect(2 * TURNS_A_DAY * (summaryBytes + flowBytes)).toBeLessThan(1_000_000);
  });
});
