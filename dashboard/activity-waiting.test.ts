import { expect, test } from "bun:test"
import type { ActivityMeasurements } from "../src/activity"
import { taskCount, taskCountText, timing } from "./activity-readings"
import { showActivityControls } from "./activity-view"

const wait = { total: (252 * 60 + 5) * 60_000, p50: 0, p90: (2 * 60 + 32) * 60_000, p99: 3 * 3_600_000 }

test("only Finished exposes metric and time controls, and a definition alone hides both views", () => {
  const controls = { context: { hidden: false }, settings: { hidden: false }, units: { hidden: false } }
  const hidden = () => [controls.context.hidden, controls.settings.hidden, controls.units.hidden]
  showActivityControls(controls, "now")
  expect(hidden()).toEqual([false, true, true])
  showActivityControls(controls, "finished")
  expect(hidden()).toEqual([false, false, false])
  showActivityControls(controls, undefined)
  expect(hidden()).toEqual([true, true, true])
  showActivityControls(controls, "now")
  expect(hidden()).toEqual([false, true, true])
})

test("In progress uses live totals even when the task list is partial or history is missing", () => {
  const unavailable = { count: null, completed: null, time: null, wait: null, cpu: null, usage: null }
  const data: ActivityMeasurements = {
    queued: [{ id: "retry", title: "Retry", since: 0 }], queuedCount: 51, running: [],
    windows: { 1: unavailable, 24: unavailable, 168: unavailable },
  }
  expect(taskCount({ data, status: "queued" })).toBe(51)
  expect(taskCount({ data, status: "running" })).toBe(0)
  expect(taskCount({ data: { ...data, running: null }, status: "running" })).toBeUndefined()
  expect(taskCount({ data: { ...data, running: null, runningCount: 61 }, status: "running" })).toBe(61)
})

test("In progress labels waiting tasks and Finished labels wait times by statistic", () => {
  expect(taskCountText({ status: "queued", value: 0 })).toBe("0 waiting")
  expect(timing({ stats: wait, stat: "p90" })).toBe("p90: 2h 32m")
  expect(taskCountText({ status: "queued", value: 4 })).toBe("4 waiting")
  expect(timing({ stats: wait, stat: "total" })).toBe("Total: 252h 5m")
})

test("missing counts stay unavailable and running tasks keep their own label", () => {
  expect(taskCountText({ status: "queued", value: undefined })).toBe("waiting unavailable")
  expect(taskCountText({ status: "running", value: undefined })).toBe("running unavailable")
  expect(taskCountText({ status: "running", value: 4 })).toBe("4 running")
})
