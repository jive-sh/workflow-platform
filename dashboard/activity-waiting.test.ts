import { expect, test } from "bun:test"
import { taskCountText, timing } from "./activity-readings"

const wait = { total: (252 * 60 + 5) * 60_000, p50: 0, p90: (2 * 60 + 32) * 60_000, p99: 3 * 3_600_000 }

test("current waiting counts stay distinct from the selected historical wait time", () => {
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
