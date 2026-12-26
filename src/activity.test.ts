import { expect, test } from "bun:test"
import { Option } from "effect"
import type { ActivityAttempt, ActivityHistory, ActivityWorkflow } from "./activity"
import { activityRuntime, finishedActivityRuntime } from "./activity-runtime"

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
  expect(windows[168].usage?.[0]?.stats).toEqual({ total: 103, average: 103 / 3, p50: 2, p90: 100, p99: 100 })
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

const finished = { localCounts: "available" } as const
const hour = 3_600_000
const review: ActivityWorkflow = {
  ...workflow,
  steps: [...workflow.steps, { id: "review", title: "Review", description: "", kind: "code" }],
  edges: [...workflow.edges, { id: "next", from: "write", to: "review" }, { id: "end", from: "review", to: "done" }],
  ends: [{ id: "done", title: "Done" }],
}

test("Finished ranks visits by workflow finish, retaining local counts and grouping retries before ranking", () => {
  const asOf = 200 * hour
  const completion = { taskId: "t", runId: "r", endedAt: asOf - hour, end: "done" }
  const recent = { ...attempt, queuedAt: asOf - 60, startedAt: asOf - 50, endedAt: asOf, cpuMs: 90 }
  const data = {
    ...history, workflow: review, asOf,
    attempts: [
      { ...attempt, settled: false }, { ...attempt, startedAt: 30, endedAt: 45 },
      { ...attempt, queuedAt: 48, startedAt: 50, endedAt: 60 },
      { ...attempt, step: "review", edge: "next", startedAt: asOf - hour - 5, endedAt: asOf - hour },
      recent, // A later record for the same identity is outside the finished run.
      { ...recent, taskId: "unfinished" }, { ...recent, runId: "open" },
      { ...attempt, runId: "other" }, { ...attempt, taskId: "other" },
      { ...recent, runId: "future" },
    ],
    completions: [
      completion, completion, { ...completion, runId: "other", endedAt: asOf - 24 * hour },
      { ...completion, taskId: "other", endedAt: asOf - 168 * hour },
      { ...completion, runId: "future", endedAt: asOf + 1 },
    ],
  }
  const local = activityRuntime(data)
  const runtime = finishedActivityRuntime(data, finished)
  expect(local.steps["write"]!.windows[1]).not.toHaveProperty("finishedThrough")
  expect(local.steps["write"]!.windows[1].cpu?.total).toBe(366)
  for (const { hours, count, time, wait, cpu, usage } of [
    { hours: 1, count: 1, time: 50, wait: 12, cpu: 6, usage: 3 },
    { hours: 24, count: 2, time: 32.5, wait: 8.5, cpu: 4, usage: 2 },
    { hours: 168, count: 3, time: 80 / 3, wait: 22 / 3, cpu: 10 / 3, usage: 5 / 3 },
  ] as const) {
    expect(runtime.workflow.windows[hours].completed).toBe(count)
    expect(runtime.ends!["done"]!.windows[hours].completed).toBe(count)
    for (const place of [runtime.steps["write"]!, runtime.edges["queue"]!]) {
      expect(place.windows[hours].finishedThrough).toBe(count)
      expect(place.windows[hours].completed).toBe(4)
      expect(place.windows[hours].count).toBe(3)
      expect(place.windows[hours].time?.average).toBe(time)
      expect(place.windows[hours].wait?.average).toBe(wait)
      expect(place.windows[hours].cpu?.average).toBe(cpu)
      expect(place.windows[hours].usage?.[0]?.stats.average).toBe(usage)
    }
  }
  expect(runtime.steps["write"]!.windows[1]).toMatchObject({
    time: { total: 50 }, wait: { total: 12 }, cpu: { total: 6 },
    usage: [{ provider: "p", model: "m", unit: "usd", stats: { total: 3 } }],
  })
  expect(runtime.edges["queue"]!.windows[168].cpu).toEqual({ total: 10, average: 10 / 3, p50: 2, p90: 6, p99: 6 })
  expect(runtime.steps["review"]!.windows[1].time?.total).toBe(5)
  expect(runtime.edges["end"]!.windows[1]).not.toHaveProperty("finishedThrough")
  expect(JSON.stringify(runtime)).not.toContain("unfinished")
})

test("Finished without complete local counts shows none, and keeps what it knows of finished tasks", () => {
  const data = { ...history, workflow: review, attempts: [attempt], completions: [{ taskId: attempt.taskId, runId: attempt.runId, queuedAt: 5, endedAt: 25, end: "done" }] }
  const counts = (localCounts: "available" | "unavailable") => {
    const write = Option.getOrThrow(Option.fromUndefinedOr(finishedActivityRuntime(data, { localCounts }).steps["write"])).windows[1]
    return { arrived: Option.fromNullOr(write.count), left: Option.fromNullOr(write.completed), finished: Option.fromNullishOr(write.finishedThrough) }
  }
  expect(counts("available")).toEqual({ arrived: Option.some(1), left: Option.some(1), finished: Option.some(1) })
  expect(counts("unavailable")).toEqual({ arrived: Option.none(), left: Option.none(), finished: Option.some(1) })
})

test("Finished averages each account over runs with observations, including zero, and each end over its own runs", () => {
  const quota = { ...charge, unit: "percent", subscription: "one", window: "week", value: 0.125 } as const
  const tiny = { ...charge, value: 0.0000001 }
  const runs = [
    { runId: "a", end: "done", usage: [tiny, tiny, quota, { ...quota, window: "day", value: 3 }] },
    { runId: "b", end: "done", usage: [{ ...charge, value: 0 }, { ...quota, subscription: "two", value: 4 }] },
    { runId: "c", end: "other", usage: [{ ...quota, value: 0 }, { ...charge, model: "other", value: 5 }] },
  ]
  const runtime = finishedActivityRuntime({
    ...history, workflow: { ...review, ends: [...review.ends!, { id: "other", title: "Other" }] },
    attempts: runs.map(({ runId, usage }) => ({ ...attempt, runId, usage })),
    completions: runs.map(({ runId, end }) => ({ taskId: attempt.taskId, runId, end, queuedAt: 5, endedAt: 25 })),
  }, finished)
  const window = runtime.workflow.windows[1]
  expect(window.completed).toBe(3)
  expect(window.usage).toMatchObject([
    { unit: "usd", stats: { average: tiny.value, total: 2 * tiny.value, p50: 0 } },
    { unit: "percent", subscription: "one", window: "week", stats: { average: 0.0625, p50: 0 } },
    { unit: "percent", subscription: "one", window: "day", stats: { average: 3 } },
    { unit: "percent", subscription: "two", window: "week", stats: { average: 4 } },
    { unit: "usd", model: "other", stats: { average: 5 } },
  ])
  const done = runtime.ends!["done"]!.windows[1]
  const other = runtime.ends!["other"]!.windows[1]
  expect(done.completed).toBe(2)
  expect(other.completed).toBe(1)
  expect(done.usage?.[1]?.stats.average).toBe(0.125)
  expect(other.usage?.[0]?.stats.average).toBe(0)
})

test("Finished keeps incomplete metrics unavailable while averaging other observations", () => {
  const { queuedAt: _, cpuMs: __, ...partial } = attempt
  const runtime = finishedActivityRuntime({
    ...history, workflow: review,
    attempts: [attempt, { ...partial, runId: "partial", usageIncomplete: true }],
    completions: [attempt.runId, "partial"].map(runId => ({ taskId: attempt.taskId, runId, end: "done", queuedAt: 5, endedAt: 25 })),
  }, finished)
  for (const { place, average } of [
    { place: runtime.workflow, average: 20 }, { place: runtime.ends!["done"]!, average: 20 },
    { place: runtime.steps["write"]!, average: 15 }, { place: runtime.edges["queue"]!, average: 15 },
  ]) {
    expect(place.windows[1]).toMatchObject({ completed: 2, time: { average }, wait: null, cpu: null, usage: null })
  }
})

test("Finished distinguishes missing history, missing incoming queues, unvisited places and no completions", () => {
  const asOf = 3 * hour
  const completion = { taskId: "t", runId: "r", endedAt: asOf, end: "done" }
  const { edge: _, ...unattributed } = attempt
  const data = { ...history, workflow: review, asOf, attempts: [unattributed], completions: [completion] }
  const result = finishedActivityRuntime(data, finished)
  expect(result.steps["write"]!.windows[1]).toMatchObject({ finishedThrough: 1, time: { total: 15 } })
  expect(result.edges["queue"]!.windows[1]).toMatchObject({ finishedThrough: null, wait: null })
  expect(result.steps["review"]!.windows[1].finishedThrough).toBe(0)
  expect(result.edges["next"]!.windows[1].finishedThrough).toBe(0)
  const pruned = finishedActivityRuntime({ ...data, attempts: [{ ...attempt, step: "review", edge: "next" }] }, finished)
  expect(pruned.steps["write"]!.windows[1].finishedThrough).toBeNull()
  expect(pruned.edges["queue"]!.windows[1].finishedThrough).toBeNull()
  expect(pruned.steps["review"]!.windows[1]).toMatchObject({ finishedThrough: 1, time: { total: 15 } })
  expect(pruned.edges["next"]!.windows[1]).toMatchObject({ finishedThrough: 1, wait: { total: 5 } })
  expect(pruned.workflow.windows[1].cpu).toBeNull()
  const partial = finishedActivityRuntime({ ...data, completions: [completion, { ...completion, runId: "missing", endedAt: hour }] }, finished)
  expect(partial.steps["write"]!.windows[1].finishedThrough).toBe(1)
  expect(partial.workflow.windows[24].completed).toBe(2)
  expect(partial.steps["write"]!.windows[24]).toMatchObject({ finishedThrough: null, time: null })
  expect(partial.edges["next"]!.windows[24].finishedThrough).toBeNull()
  for (const unavailable of [{ attempts: null }, { completions: null }]) {
    const runtime = finishedActivityRuntime({ ...data, ...unavailable }, finished)
    expect(runtime.steps["write"]!.windows[1].finishedThrough).toBeNull()
    expect(runtime.edges["next"]!.windows[1].finishedThrough).toBeNull()
  }
  const empty = finishedActivityRuntime({ ...data, completions: [] }, finished)
  expect(empty.steps["write"]!.windows[24]).toMatchObject({ completed: 1, finishedThrough: 0 })
  for (const place of [empty.workflow, empty.ends!["done"]!, empty.steps["write"]!, empty.edges["queue"]!]) {
    expect(place.windows[24]).toMatchObject({ time: null, wait: null, cpu: null, usage: null })
  }
})

test("Finished follows a pruned chain upstream through cycles without losing the recorded visit", () => {
  const chain: ActivityWorkflow = {
    ...review,
    steps: [...review.steps, { id: "publish", title: "Publish", description: "", kind: "code" }],
    edges: [
      ...review.edges,
      { id: "publishQueue", from: "review", to: "publish" },
      { id: "rewrite", from: "review", to: "write" },
      { id: "revisit", from: "publish", to: "write" },
      { id: "published", from: "publish", to: "done" },
    ],
  }
  const runtime = finishedActivityRuntime({
    ...history, workflow: chain, asOf: 3 * hour,
    attempts: [{ ...attempt, step: "publish", edge: "publishQueue" }],
    completions: [{ taskId: "t", runId: "r", endedAt: hour, end: "done" }],
  }, finished)
  for (const place of [runtime.steps["write"]!, runtime.steps["review"]!, runtime.edges["queue"]!, runtime.edges["next"]!]) {
    expect(place.windows[24].finishedThrough).toBeNull()
    expect(place.windows[1].finishedThrough).toBe(0)
  }
  expect(runtime.steps["publish"]!.windows[24]).toMatchObject({ finishedThrough: 1, time: { total: 15 } })
  expect(runtime.edges["publishQueue"]!.windows[24]).toMatchObject({ finishedThrough: 1, wait: { total: 5 } })
})
