import { afterEach, expect, jest, setSystemTime, test } from "bun:test";
import { mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record } from "effect";
import { findEntryStep, lineIdOf, type WorkflowGraph } from "../src/graph";
import { judgeSpending, spendingHoldReason } from "../src/spending-limit";
import { api } from "./_generated/api";
import schema from "./schema";
import { itemOf } from "../src/testing/present";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const START = Date.UTC(2026, 0, 5);
const EVERY_MS = 60_000;
/** Two timers a minute: one's turn starts an agent, through the end state its tasks wait at, and the other's a code step. */
const lines = [
  { from: { event: "draft" }, to: { end: "asked" } },
  { from: { end: "asked" }, to: { step: "write" } },
  { from: { event: "sweep" }, to: { step: "clean" } },
  { from: { step: "write", endState: "done" }, to: { end: "done" } },
  { from: { step: "clean", endState: "done" }, to: { end: "done" } },
];
const graph: WorkflowGraph = {
  name: "writing",
  events: [
    { id: "draft", kind: "timer", everyMs: EVERY_MS, fields: {} },
    { id: "sweep", kind: "timer", everyMs: EVERY_MS, fields: {} },
  ],
  steps: [
    { id: "write", kind: "agent", endStates: ["done"], access: { services: [] } },
    { id: "clean", kind: "code", endStates: ["done"], access: { services: [] } },
  ],
  endStates: ["asked", "done"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 1, cpu: 1 },
};

afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

/** What each timer's first turn did in an organization that has spent `used` of a limit of 10. */
const turnsAt = async (used: number) => {
  jest.useFakeTimers();
  setSystemTime(new Date(START));
  const state = judgeSpending({
    limit: Option.some({ limit: 10, setAt: START }),
    reading: Option.some({ used, readAt: START }),
    failedSince: Option.none(),
  });
  // An organization asks the platform which step a turn would start, and refuses an agent's while its limit holds.
  const timerTurnDue = mutationGeneric({
    args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
    handler: async (ctx, args) => {
      const startsAgent = Option.exists(findEntryStep(graph, args.event), ({ kind }) => kind === "agent");
      const maybeReason = Option.filter(spendingHoldReason(state), () => startsAgent);
      if (Option.isSome(maybeReason)) await ctx.runMutation(api.events.refuseTimerTurn, { ...args, reason: maybeReason.value });
      else await ctx.runMutation(api.events.startTimerTurn, args);
    },
  });
  const backend = convexTest(schema, { ...modules, "./workforce.ts": async () => ({ timerTurnDue }) });
  await backend.mutation(api.workflows.register, {
    graph,
    hooks: { startSubWorkflowTasks: "workforce:none", subWorkflowTaskEnded: "workforce:none", timerTurnDue: "workforce:timerTurnDue" },
  });
  // The tick, its turn, the organization's answer and what that schedules follow one another, each on a timer of its own.
  for (const ms of [EVERY_MS, 1, 1, 1, 1]) {
    jest.advanceTimersByTime(ms);
    await backend.finishInProgressScheduledFunctions();
  }
  const started = await backend.run(async ({ db }) => (await db.query("tasks").collect()).length);
  const skipped = await backend.query(api.events.skippedTimerTurns, { workflow: "writing" });
  return { started, skipped: Record.fromEntries(skipped.map(({ event, reason }) => [event, reason])) };
};

test("a timer's turn that would start an agent is refused over the spending limit, and one of code goes on", async () => {
  const { started, skipped } = await turnsAt(10);
  expect(started).toBe(1);
  expect(Object.keys(skipped)).toEqual(["draft"]);
  expect(itemOf(skipped, "draft")).toContain("10");
});

test("below the limit both start", async () => {
  expect(await turnsAt(9)).toEqual({ started: 2, skipped: {} });
});
