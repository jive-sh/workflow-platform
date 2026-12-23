import { expect, test } from "bun:test"
import type { ActivityAttempt, ActivityHistory, ActivityWorkflow } from "./activity"
import { activityRuntime } from "./activity-runtime"

const workflow: ActivityWorkflow = {
  id: "draft", title: "Draft", inputs: [{ id: "start", name: "enqueue" }],
  steps: [{ id: "write", title: "Write", description: "Write text", kind: "agent" }],
  edges: [{ id: "queue", from: "start", to: "write" }],
}
const history: ActivityHistory = { workflow, asOf: 100, attempts: [], completions: [], running: [], queued: [] }
const charge = { provider: "p", model: "m", unit: "usd", value: 1 } as const
const attempt: ActivityAttempt = {
  taskId: "t", runId: "r", step: "write", edge: "queue", queuedAt: 5, startedAt: 10, endedAt: 25, cpuMs: 2, usage: [charge],
}

test("retries count once, a new run of the same task counts separately, and wait excludes execution", () => {
  const running = { id: "t", title: "New", step: "write", edge: "queue", since: 95, queuedAt: 90, runId: "r2" }
  const snapshot = activityRuntime({
    ...history, running: [running, running],
    attempts: [{ ...attempt, settled: false }, { ...attempt, startedAt: 30, endedAt: 45 }],
    completions: [{ runId: "r", taskId: "t", queuedAt: 5, endedAt: 55 }],
  })
  const step = snapshot.steps["write"]!.windows[1]
  expect(step.count).toBe(2)
  expect(snapshot.edges["queue"]!.windows[1].count).toBe(2)
  expect(snapshot.workflow.running).toHaveLength(1)
  expect(step.time?.total).toBe(35)
  expect(step.wait?.total).toBe(10)
  expect(step.cpu?.total).toBe(4)
  expect(step.usage?.[0]?.stats.p99).toBe(2)
  expect(snapshot.workflow.windows[1].time?.p50).toBe(50)
})

test("unpriced attempts, missing CPU and incomplete attribution never become totals", () => {
  const { usage: _, cpuMs: __, ...unpriced } = attempt
  const snapshot = activityRuntime({ ...history, attempts: [{ ...unpriced, settled: false }, { ...attempt, startedAt: 31, endedAt: 40 }] })
  expect(snapshot.steps["write"]!.windows[1].cpu).toBeNull()
  expect(snapshot.steps["write"]!.windows[1].usage).toBeNull()
  expect(activityRuntime({ ...history, attempts: [{ ...attempt, usageIncomplete: true }] }).steps["write"]!.windows[1].usage).toBeNull()
})

test("separate subscription windows and models are ranked from each task's attributable usage", () => {
  const quota = { ...charge, unit: "percent", subscription: "one", window: "week" } as const
  const attempts = [1, 2, 100].map((value) => ({ ...attempt, taskId: String(value), usage: [
    { ...quota, value }, { ...quota, subscription: "two" }, { ...quota, window: "day" }, charge, { ...charge, model: "other" },
  ] }))
  const snapshot = activityRuntime({ ...history, attempts, asOf: 3_600_026 })
  const windows = snapshot.steps["write"]!.windows
  expect(windows[1].usage).toBeNull()
  expect(windows[24].usage).toHaveLength(5)
  expect(windows[168].usage?.[0]?.stats).toEqual({ total: 103, p50: 2, p90: 100, p99: 100 })
})

test("large queues retain exact totals with bounded task details", () => {
  const queued = Array.from({ length: 8_000 }, (_, index) => ({ id: String(index), edge: "queue", title: "Task", since: 1 }))
  const runtime = activityRuntime({ ...history, queued })
  for (const place of [runtime.workflow, runtime.steps["write"]!, runtime.edges["queue"]!]) {
    expect(place.queuedCount).toBe(8_000)
    expect(place.queued).toHaveLength(50)
  }
  expect(JSON.stringify(runtime).length).toBeLessThan(65_536)
})
