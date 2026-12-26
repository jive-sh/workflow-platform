import { expect, test } from "bun:test";
import { Option } from "effect";
import type { ActivityMeasurements } from "../../src/activity";
import { findTaskCount, taskCountText, timing } from "../../dashboard/activity-readings";
import { showActivityControls } from "../../dashboard/activity-view";
import { nulls } from "../nulls";

const wait = { total: 9_120_000, average: 2_280_000, p50: 0, p90: 9_120_000, p99: 9_120_000 };

test("only Finished exposes metric and time controls, and a definition alone hides both views", () => {
  const controls = { context: { hidden: false }, settings: { hidden: false }, units: { hidden: false } };
  const hidden = () => [controls.context.hidden, controls.settings.hidden, controls.units.hidden];
  showActivityControls(controls, Option.some("now"));
  expect(hidden()).toEqual([false, true, true]);
  showActivityControls(controls, Option.some("finished"));
  expect(hidden()).toEqual([false, false, false]);
  showActivityControls(controls, Option.none());
  expect(hidden()).toEqual([true, true, true]);
  showActivityControls(controls, Option.some("now"));
  expect(hidden()).toEqual([false, true, true]);
});

test("In progress uses live totals even when the task list is partial or history is missing", () => {
  const unavailable = nulls("count", "completed", "time", "wait", "cpu", "usage");
  const data: ActivityMeasurements = {
    queued: [{ id: "retry", title: "Retry", since: 0 }],
    queuedCount: 51,
    running: [],
    windows: { 1: unavailable, 24: unavailable, 168: unavailable },
  };
  expect(findTaskCount({ maybeData: Option.some(data), status: "queued" })).toEqual(Option.some(51));
  expect(findTaskCount({ maybeData: Option.some(data), status: "running" })).toEqual(Option.some(0));
  expect(findTaskCount({ maybeData: Option.some({ ...data, ...nulls("running") }), status: "running" })).toEqual(Option.none());
  expect(findTaskCount({ maybeData: Option.some({ ...data, ...nulls("running"), runningCount: 61 }), status: "running" })).toEqual(Option.some(61));
});

test("In progress labels waiting tasks and Finished labels wait times by statistic", () => {
  expect(taskCountText({ status: "queued", maybeValue: Option.some(0) })).toBe("0 waiting");
  expect(timing({ maybeStats: Option.some(wait), stat: "p90" })).toBe("p90: 2h 32m");
  expect(taskCountText({ status: "queued", maybeValue: Option.some(4) })).toBe("4 waiting");
  expect(timing({ maybeStats: Option.some(wait), stat: "average" })).toBe("Average: 38m");
});

test("missing counts stay unavailable and running tasks keep their own label", () => {
  expect(taskCountText({ status: "queued", maybeValue: Option.none() })).toBe("waiting unavailable");
  expect(taskCountText({ status: "running", maybeValue: Option.none() })).toBe("running unavailable");
  expect(taskCountText({ status: "running", maybeValue: Option.some(4) })).toBe("4 running");
});
