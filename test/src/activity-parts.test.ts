import { expect, test } from "bun:test";
import { Option, Record } from "effect";
import type { ActivityHistory, ActivityWorkflow } from "../../src/activity";
import { activityFinishedOf, activityRuntimeOf } from "../../src/activity-parts";
import { finishedActivityRuntime } from "../../src/activity-runtime";
import { summarizeLive } from "../../src/activity-summary";
import { nulls } from "../nulls";

const workflow: ActivityWorkflow = {
  id: "draft",
  title: "Draft",
  inputs: [{ id: "start", name: "enqueue" }],
  steps: [
    { id: "write", title: "Write", description: "Write text", kind: "agent" },
    { id: "check", title: "Check", description: "Check text", kind: "code" },
  ],
  edges: [
    { id: "queue", from: "start", to: "write" },
    { id: "review", from: "write", to: "check" },
    { id: "out", from: "check", to: "done" },
  ],
  ends: [{ id: "done", title: "Done" }],
};
const charge = { provider: "p", model: "m", unit: "usd", value: 1 } as const;
/** One task running in Check, and 52 waiting for Write. */
const running = [{ id: "c", title: "c", runId: "c", step: "check", edge: "review", since: 9_000, queuedAt: 8_900 }];
const queued = Array.from({ length: 52 }, (_, index) => ({ id: `w${index}`, title: `w${index}`, runId: `w${index}`, since: 9_000 + index, edge: "queue" }));
/** Two tasks through both steps to Done, the first retried in Write, with the tasks above. */
const history: ActivityHistory = {
  workflow,
  asOf: 10_000,
  attempts: [
    { taskId: "a", runId: "a", step: "write", edge: "queue", queuedAt: 5, startedAt: 10, endedAt: 25, cpuMs: 2, usage: [charge], settled: false },
    { taskId: "a", runId: "a", step: "write", edge: "queue", queuedAt: 5, startedAt: 30, endedAt: 50, cpuMs: 3, usage: [charge] },
    { taskId: "a", runId: "a", step: "check", edge: "review", queuedAt: 50, startedAt: 60, endedAt: 90, cpuMs: 4 },
    { taskId: "b", runId: "b", step: "write", edge: "queue", queuedAt: 100, startedAt: 110, endedAt: 150, cpuMs: 1, usage: [charge] },
    { taskId: "b", runId: "b", step: "check", edge: "review", queuedAt: 150, startedAt: 160, endedAt: 200, cpuMs: 1 },
  ],
  completions: [
    { taskId: "a", runId: "a", queuedAt: 5, endedAt: 90, end: "done" },
    { taskId: "b", runId: "b", queuedAt: 100, endedAt: 200, end: "done" },
  ],
  running,
  queued,
  arrivals: [5, 100, 8_800],
};
const unknown = nulls("count", "completed", "time", "wait", "cpu", "usage");

test("a runtime is its live tasks and its history put together", () => {
  const whole = finishedActivityRuntime(history, { localCounts: "available" });
  const now = summarizeLive({ workflow, maybeRunning: Option.some(running), maybeQueued: Option.some(queued) });
  expect(activityRuntimeOf({ asOf: history.asOf, now, maybeFinished: Option.some(activityFinishedOf(whole)) })).toEqual(whole);
  // A whole runtime can stand for its live part: only its tasks are taken.
  expect(activityRuntimeOf({ asOf: history.asOf, now: whole, maybeFinished: Option.some(activityFinishedOf(whole)) })).toEqual(whole);
  // The live part lists the first 50 waiting and says how many there are, as the whole runtime does.
  expect(Option.flatMap(Record.get(now.steps, "write"), (place) => Option.fromUndefinedOr(place.queuedCount))).toEqual(Option.some(52));
  const maybeQueue = Option.flatMap(Record.get(now.edges, "queue"), (place) => Option.fromNullOr(place.queued));
  expect(Option.map(maybeQueue, (tasks) => tasks.length)).toEqual(Option.some(50));
});

test("with no history read, every window is unknown and no end is listed, while the live tasks show", () => {
  const now = summarizeLive({ workflow, maybeRunning: Option.some(running), maybeQueued: Option.none() });
  const runtime = activityRuntimeOf({ asOf: 5, now, maybeFinished: Option.none() });
  expect(runtime.asOf).toBe(5);
  expect(Option.fromUndefinedOr(runtime.ends)).toEqual(Option.none());
  const windows = { 1: unknown, 24: unknown, 168: unknown };
  expect(runtime.workflow).toEqual({ running: [{ id: "c", title: "c", since: 9_000 }], ...nulls("queued"), windows });
  const maybeChecking = Option.flatMap(Record.get(runtime.steps, "check"), (place) => Option.fromNullOr(place.running));
  expect(Option.map(maybeChecking, (tasks) => tasks.length)).toEqual(Option.some(1));
  expect(Option.map(Record.get(runtime.edges, "queue"), (place) => place.windows[168])).toEqual(Option.some(unknown));
});
