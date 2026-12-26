import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Effect, Option, pipe } from "effect";
import { lineIdOf, type WorkflowGraph } from "../src/graph";
import { api, internal } from "./_generated/api";
import { timerFired, timerTurn } from "./engine";
import schema from "./schema";
import { type IWorkflowStore, WorkflowStore } from "./store";
import { kept, storeOfAnswers } from "../test/store";

/** A workflow row with one 15-minute timer, in timer generation 7. */
const workflow = {
  name: "convertForBrowser",
  timerGeneration: 7,
  graph: { events: [{ id: "timer.15.minute", kind: "timer", everyMs: 900_000, fields: {} }] },
};

/**
 * A store that records the calls a tick makes. Any other call fails the test: a tick that inserts a task, starts a flow
 * or advances the workflow does its turn's work inside the tick, where a turn over its time limit takes the next tick
 * down with it (2026-11-29).
 */
const recordingStore = () => {
  const calls: Array<string> = [];
  const store = storeOfAnswers({
    refusal: "a timer tick called",
    answers: {
      getWorkflow: () => Effect.succeed(Option.some(workflow)),
      rescheduleTimer: kept(() => calls.push("rescheduleTimer")),
      scheduleTimerTurn: kept(() => calls.push("scheduleTimerTurn")),
    },
  });
  return { calls, store };
};

const fire = (store: IWorkflowStore, generation: number) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => timerFired({ workflow: workflow.name, event: "timer.15.minute", maybeGeneration: Option.some(generation) })),
      Effect.provideService(WorkflowStore, store),
    ),
  );

test("a tick schedules its next tick and its turn, and does none of the turn's work itself", async () => {
  const { calls, store } = recordingStore();
  await fire(store, 7);
  expect(calls).toEqual(["rescheduleTimer", "scheduleTimerTurn"]);
});

test("a tick of a replaced registration schedules nothing", async () => {
  const { calls, store } = recordingStore();
  await fire(store, 6);
  expect(calls).toEqual([]);
});

/** A workflow whose 15-minute timer starts its `check` code step, registered by a workforce that is asked before each turn. */
const checking = ({ cpu, kind }: { readonly cpu: number; readonly kind: "code" | "agent" | "workflow" }) => ({
  name: "recheck",
  timerGeneration: 7,
  budgets: { agents: 1, cpu },
  hooks: { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "ended", timerTurnDue: "due" },
  graph: {
    events: [{ id: "timer.15.minute", kind: "timer", everyMs: 900_000, fields: {} }],
    steps: [{ id: "check", kind }],
    lines: [{ id: "in", from: { event: "timer.15.minute" }, to: { step: "check" } }],
  },
});

/**
 * A store for a turn: `running` steps of the workflow hold its budget now, and an earlier turn waits on the timer's line
 * when `earlierTurnWaits`; every other call it records, and fails on any it doesn't expect.
 */
const turnStore = (input: { readonly workflow: ReturnType<typeof checking>; readonly running: number; readonly earlierTurnWaits: boolean }) => {
  const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
  const store = storeOfAnswers({
    refusal: "a timer turn called",
    answers: {
      getWorkflow: () => Effect.succeed(Option.some(input.workflow)),
      countRunning: (args: { upTo: number }) => Effect.succeed(Math.min(input.running, args.upTo)),
      isWaitingStartedBy: (args: { place: string; startedBy: string }) =>
        Effect.succeed(input.earlierTurnWaits && args.place === "line:in" && args.startedBy === "timer.15.minute"),
      scheduleHook: kept((args: unknown) => calls.push({ name: "scheduleHook", args })),
      recordSkippedTimerTurn: kept((args: unknown) => calls.push({ name: "recordSkippedTimerTurn", args })),
    },
  });
  return { calls, store };
};

const turn = (store: IWorkflowStore) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => timerTurn({ workflow: "recheck", event: "timer.15.minute", maybeGeneration: Option.some(7) })),
      Effect.provideService(WorkflowStore, store),
    ),
  );

test("a turn its step's budget can take asks the workforce whether to start it", async () => {
  const { calls, store } = turnStore({ workflow: checking({ cpu: 2, kind: "code" }), running: 1, earlierTurnWaits: false });
  await turn(store);
  expect(calls).toEqual([{ name: "scheduleHook", args: { hook: "due", args: { workflow: "recheck", event: "timer.15.minute", generation: 7 } } }]);
});

test.each([
  { name: "at its budget's limit", cpu: 1, running: 1, reason: "check uses 1 of its cpu budget of 1" },
  { name: "with a budget of 0", cpu: 0, running: 0, reason: "check uses 0 of its cpu budget of 0" },
])("a turn whose step is $name starts no task, asks nobody, and is kept as skipped with why", async ({ cpu, running, reason }) => {
  const { calls, store } = turnStore({ workflow: checking({ cpu, kind: "code" }), running, earlierTurnWaits: false });
  await turn(store);
  expect(calls).toEqual([{ name: "recordSkippedTimerTurn", args: { workflow: "recheck", event: "timer.15.minute", reason } }]);
});

test("a turn behind an earlier turn of its timer that no worker has taken starts no task, asks nobody, and is kept as skipped with why", async () => {
  const { calls, store } = turnStore({ workflow: checking({ cpu: 1, kind: "code" }), running: 0, earlierTurnWaits: true });
  await turn(store);
  expect(calls).toEqual([
    { name: "recordSkippedTimerTurn", args: { workflow: "recheck", event: "timer.15.minute", reason: "an earlier turn still waits to be taken by check" } },
  ]);
});

test("a turn that starts a sub-workflow step takes no budget of its own, so it goes to the workforce", async () => {
  const { calls, store } = turnStore({ workflow: checking({ cpu: 0, kind: "workflow" }), running: 0, earlierTurnWaits: false });
  await turn(store);
  expect(calls.map((call) => call.name)).toEqual(["scheduleHook"]);
});

test("a turn of a replaced registration does nothing", async () => {
  const { calls, store } = turnStore({ workflow: { ...checking({ cpu: 1, kind: "code" }), timerGeneration: 8 }, running: 0, earlierTurnWaits: false });
  await turn(store);
  expect(calls).toEqual([]);
});

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);

test("a normal timer turn creates a takeable task, and a second turn skips when that task holds the budget", async () => {
  const t = convexTest(schema, modules);
  const event = "tick";
  const step = "check";
  const fields = { name: "timer input" };
  const arrival = { from: { event }, to: { step } };
  const exit = { from: { step, endState: "done" }, to: { end: "done" } };
  const graph: WorkflowGraph = {
    name: "recheck",
    events: [{ id: event, kind: "timer", everyMs: 900_000, fields }],
    steps: [{ id: step, kind: "code", endStates: ["done"] }],
    endStates: ["done"],
    lines: [arrival, exit].map((line) => ({ ...line, id: lineIdOf(line) })),
    budgets: { agents: 0, cpu: 1 },
  };
  await t.mutation(api.workflows.register, { graph });
  const { timerGeneration: generation } = await t.run(async (ctx) => Option.getOrThrow(Option.fromNullOr(await ctx.db.query("workflows").first())));
  const tick = { workflow: graph.name, event, generation };
  const take = { worker: "worker", steps: [{ workflow: graph.name, step }], leaseMs: 60_000 };

  await t.mutation(internal.events.timerTurn, tick);
  const taken = Option.getOrThrow(Option.fromNullOr(await t.mutation(api.worker.take, take)));
  expect(taken.task.fields).toEqual(fields);
  expect(await t.query(api.events.skippedTimerTurns, { workflow: graph.name })).toEqual([]);

  await t.mutation(internal.events.timerTurn, tick);
  expect(await t.query(api.events.skippedTimerTurns, { workflow: graph.name })).toEqual([
    { event, reason: "check uses 1 of its cpu budget of 1", skipped: 1, at: expect.any(Number) },
  ]);
  expect(await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(1);

  await t.mutation(api.worker.complete, { workflow: graph.name, run: taken.run, endState: "done" });
  await t.mutation(internal.events.timerTurn, tick);
  expect(await t.query(api.events.skippedTimerTurns, { workflow: graph.name })).toEqual([]);
  expect(Option.getOrThrow(Option.fromNullOr(await t.mutation(api.worker.take, take))).task.fields).toEqual(fields);
});

test("with no worker taking turns, turns of a timer never pile up: one waits, and each later one is kept as skipped", async () => {
  const t = convexTest(schema, modules);
  const event = "tick";
  const step = "check";
  const arrival = { from: { event }, to: { step } };
  const exit = { from: { step, endState: "done" }, to: { end: "done" } };
  const graph: WorkflowGraph = {
    name: "requeue",
    events: [{ id: event, kind: "timer", everyMs: 300_000, fields: {} }],
    steps: [{ id: step, kind: "code", endStates: ["done"] }],
    endStates: ["done"],
    lines: [arrival, exit].map((line) => ({ ...line, id: lineIdOf(line) })),
    budgets: { agents: 0, cpu: 1 },
  };
  await t.mutation(api.workflows.register, { graph });
  const { timerGeneration: generation } = await t.run(async (ctx) => Option.getOrThrow(Option.fromNullOr(await ctx.db.query("workflows").first())));
  const tick = { workflow: graph.name, event, generation };

  await t.mutation(internal.events.timerTurn, tick);
  await t.mutation(internal.events.timerTurn, tick);
  await t.mutation(internal.events.timerTurn, tick);
  expect(await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(1);
  expect(await t.query(api.events.skippedTimerTurns, { workflow: graph.name })).toEqual([
    { event, reason: "an earlier turn still waits to be taken by check", skipped: 2, at: expect.any(Number) },
  ]);

  const taken = Option.getOrThrow(
    Option.fromNullOr(await t.mutation(api.worker.take, { worker: "worker", steps: [{ workflow: graph.name, step }], leaseMs: 60_000 })),
  );
  await t.mutation(api.worker.complete, { workflow: graph.name, run: taken.run, endState: "done" });
  await t.mutation(internal.events.timerTurn, tick);
  expect(await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(2);
  expect(await t.query(api.events.skippedTimerTurns, { workflow: graph.name })).toEqual([]);
});
