import { expect, test } from "bun:test";
import { Option, Struct } from "effect";
import type { ActivityHistory } from "../../src/activity";
import { activityRuntime } from "../../src/activity-runtime";

const asOf = 1_000_000;
const HISTORY: ActivityHistory = {
  workflow: {
    id: "w",
    title: "W",
    inputs: [{ id: "in", name: "enqueue" }],
    steps: [
      { id: "a", title: "A", description: "", kind: "code" },
      { id: "b", title: "B", description: "", kind: "code" },
    ],
    edges: [
      { id: "in>a", from: "in", to: "a" },
      { id: "a>b", from: "a", to: "b" },
      { id: "b>a", from: "b", to: "a" },
      { id: "a>end", from: "a", to: "end" },
    ],
    ends: [{ id: "end", title: "End" }],
  },
  asOf,
  attempts: [],
  completions: [],
  running: [],
  queued: [],
};
const run = { taskId: "t", runId: "r" };
const maybeWait = (history: ActivityHistory) => Option.map(Option.fromNullOr(activityRuntime(history).workflow.windows[1].wait), ({ total }) => total);

test("a try queued after it started has no wait", () => {
  const startedAt = asOf - 100;
  const waitOf = (queuedAt: number) => {
    const attempts = [{ ...run, step: "a", edge: "in>a", queuedAt, startedAt, endedAt: startedAt + 10 }];
    return Option.fromNullOr(Struct.get(activityRuntime({ ...HISTORY, attempts }).steps, "a").windows[1].wait);
  };
  expect(Option.map(waitOf(startedAt - 5), ({ total }) => total)).toEqual(Option.some(5));
  expect(waitOf(startedAt + 1)).toEqual(Option.none());
});

test("a step tried again after another waits from the end of its own last try", () => {
  const queuedAt = asOf - 500;
  const attempts = [
    { ...run, step: "a", edge: "in>a", queuedAt, startedAt: queuedAt + 10, endedAt: queuedAt + 100 },
    { ...run, step: "b", edge: "a>b", queuedAt: queuedAt + 100, startedAt: queuedAt + 120, endedAt: queuedAt + 130 },
    // It kept its first place in the queue.
    { ...run, step: "a", edge: "b>a", queuedAt, startedAt: queuedAt + 140, endedAt: queuedAt + 150 },
  ];
  expect(maybeWait({ ...HISTORY, attempts, completions: [{ ...run, queuedAt, endedAt: queuedAt + 150, end: "end" }] })).toEqual(Option.some(10 + 20 + 40));
});

test("a run whose tries weren't kept waited from its queueing to its start", () => {
  const endedAt = asOf - 10;
  expect(maybeWait({ ...HISTORY, completions: [{ ...run, queuedAt: endedAt - 30, startedAt: endedAt - 12, endedAt, end: "end" }] })).toEqual(Option.some(18));
  expect(maybeWait({ ...HISTORY, completions: [{ ...run, startedAt: endedAt - 12, endedAt, end: "end" }] })).toEqual(Option.none());
});
