import { expect, test } from "bun:test";
import { Option, Record } from "effect";
import { nulls } from "../nulls";
import type { ActivityMeasurements, ActivityRuntime, ActivityWindow } from "../../src/activity";
import { findFinishedWindow, historicalCount } from "../../dashboard/activity-history";
import { itemOf } from "../present";

const uncounted = { count: 17, ...nulls("completed", "time", "wait", "cpu", "usage") };
const windowOf = (completed: number): ActivityWindow => ({ ...uncounted, completed });
const maybeWindowOf = Option.match<ActivityWindow, number>({ onNone: () => uncounted, onSome: windowOf });

function readings(hour: ActivityWindow, day = hour): ActivityMeasurements {
  return { queued: [], running: [], windows: { 1: hour, 24: day, 168: day } };
}

function snapshotOf(maybeTotal: Option.Option<number>, ends: Readonly<Record<string, Option.Option<number>>> = {}): ActivityRuntime {
  return {
    asOf: 0,
    workflow: readings(maybeWindowOf(maybeTotal)),
    steps: {},
    edges: {},
    ends: Record.map(ends, (maybeValue) => readings(maybeWindowOf(maybeValue))),
  };
}

const snapshot = (total: number, ends: Readonly<Record<string, number>> = {}) => snapshotOf(Option.some(total), Record.map(ends, Option.some));

test("steps and queues use visits by finished runs from the selected window, never local counts", () => {
  const visits = readings({ ...windowOf(8), finishedThrough: 1 }, { ...windowOf(11), finishedThrough: 6 });
  const runtime = {
    ...snapshot(0),
    workflow: readings(windowOf(4), windowOf(8)),
    steps: { review: visits },
    edges: { enter: visits },
  };
  for (const place of [
    { kind: "step", id: "review" },
    { kind: "edge", id: "enter" },
  ] as const) {
    expect(Option.getOrThrow(findFinishedWindow({ runtime, hours: 1, place }))).toBe(visits.windows[1]);
    expect(Option.getOrThrow(findFinishedWindow({ runtime, hours: 24, place }))).toBe(visits.windows[24]);
    expect(historicalCount({ runtime, hours: 1, place })).toBe(place.kind === "step" ? "1 ran · 25%" : "1 · 25%");
    expect(historicalCount({ runtime, hours: 24, place })).toBe(place.kind === "step" ? "6 ran · 75%" : "6 · 75%");
  }
});

test("invalid visit counts hide local metrics as well as percentages", () => {
  const old = { ...windowOf(1), wait: { total: 10, p50: 10, p90: 10, p99: 10 } };
  for (const window of [old, { ...old, ...nulls("finishedThrough") }, ...[-1, 0.5, 3].map((finishedThrough) => ({ ...old, finishedThrough }))]) {
    const runtime = { ...snapshot(2), steps: { review: readings(window) }, edges: { enter: readings(window) } };
    for (const place of [
      { kind: "step", id: "review" },
      { kind: "edge", id: "enter" },
      { kind: "edge", id: "missing" },
    ] as const) {
      expect(findFinishedWindow({ runtime, hours: 1, place })).toEqual(Option.none());
      expect(historicalCount({ runtime, hours: 1, place })).toBe("Unavailable");
    }
  }
});

test("a measured zero is valid only with a measured workflow total", () => {
  const window = { ...windowOf(0), finishedThrough: 0 };
  const edges = { enter: readings(window) };
  const steps = { review: readings(window) };
  const stepCount = (maybeTotal: Option.Option<number>) =>
    historicalCount({
      runtime: { ...snapshotOf(maybeTotal), steps },
      hours: 168,
      place: { kind: "step", id: "review" },
    });
  expect(stepCount(Option.some(0))).toBe("0 ran · —");
  expect(stepCount(Option.some(4))).toBe("0 ran · 0%");
  expect(stepCount(Option.none())).toBe("Unavailable");
  const place = { kind: "edge", id: "enter" } as const;
  expect(Option.getOrThrow(findFinishedWindow({ runtime: { ...snapshot(0), edges }, hours: 1, place }))).toBe(window);
  expect(findFinishedWindow({ runtime: { ...snapshotOf(Option.none()), edges }, hours: 1, place })).toEqual(Option.none());
});

test("round the named ends together without dropping a rare outcome", () => {
  const labels = (runtime: ActivityRuntime) =>
    Object.keys(itemOf(runtime, "ends")).map((id) => historicalCount({ runtime, hours: 168, place: { kind: "end", id } }));
  expect(labels(snapshot(3, { approved: 1, failed: 1, expired: 1 }))).toEqual(["1 · 33.4%", "1 · 33.3%", "1 · 33.3%"]);
  expect(labels(snapshot(6, { approved: 4, failed: 1, expired: 1 }))).toEqual(["4 · 66.7%", "1 · 16.7%", "1 · 16.6%"]);
  expect(labels(snapshot(10000, { approved: 9999, failed: 1 }))).toEqual(["9999 · 99.99%", "1 · 0.01%"]);
});

test("zero visits, no completions and missing history are different", () => {
  const place = { kind: "end", id: "failed" } as const;
  const label = (runtime: ActivityRuntime) => historicalCount({ runtime, hours: 1, place });
  expect(label(snapshot(5, { approved: 5, failed: 0 }))).toBe("0 · 0%");
  expect(label(snapshot(0, { failed: 0 }))).toBe("0 · —");
  expect(label(snapshotOf(Option.none(), { failed: Option.some(0) }))).toBe("Unavailable");
  expect(label(snapshotOf(Option.some(2), { approved: Option.none(), failed: Option.some(1) }))).toBe("Unavailable");
  expect(label(snapshot(2, { failed: 1 }))).toBe("Unavailable");
  expect(label(snapshot(2, { approved: 2 }))).toBe("Unavailable");
});

test("only a sole implicit ending represents the entire workflow", () => {
  const label = (runtime: ActivityRuntime) => historicalCount({ runtime, hours: 1, place: { kind: "finished" } });
  expect(label(snapshot(3))).toBe("3 · 100%");
  expect(label(snapshot(0))).toBe("0 · —");
  expect(label(snapshot(3, { failed: 1 }))).toBe("Unavailable");
});
