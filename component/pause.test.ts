import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, type WorkflowGraph } from "../src/graph"
import { api, internal } from "./_generated/api"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)

const workflow = "checks"
const lines = [
  { from: { event: "arrive" }, to: { step: "check" } },
  { from: { event: "tick" }, to: { step: "check" } },
  { from: { step: "check", endState: "done" }, to: { end: "done" } },
] as const
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }, { id: "tick", kind: "timer", everyMs: 900_000, fields: {} }],
  steps: [{ id: "check", kind: "code", endStates: ["done"] }],
  endStates: ["done"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 2 },
}

test("stop preserves waiting tasks, skips timers, and lets an in-flight step finish", async () => {
  const backend = convexTest(schema, modules)
  const { mutation, query } = backend
  const take = { worker: "test", steps: [{ workflow, step: "check" }], leaseMs: 60_000 }
  await mutation(api.workflows.register, { graph })
  await mutation(api.tasks.create, { workflow, fields: { name: "running" } })
  const running = (await mutation(api.worker.take, take))!
  await mutation(api.workflows.setPaused, { workflow, paused: true })
  await mutation(api.tasks.create, { workflow, fields: { name: "queued" } })
  const generation = await backend.run(async (ctx) => (await ctx.db.query("workflows").first())!.timerGeneration)
  await mutation(internal.events.timerTurn, { workflow, event: "tick", generation })
  expect(await mutation(api.worker.take, take)).toBeNull()
  await mutation(api.worker.complete, { workflow, run: running.run, endState: "done" })
  expect(await query(api.events.skippedTimerTurns, { workflow })).toEqual([
    { event: "tick", reason: "new work is stopped by the organization", skipped: 1, at: expect.any(Number) },
  ])
  expect(await backend.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(2)
  await mutation(api.workflows.setPaused, { workflow, paused: false })
  expect((await mutation(api.worker.take, take))?.task.fields).toEqual({ name: "queued" })
  expect((await query(api.workflows.counts, { workflow })).budgets.cpu.limit).toBe(2)
})

test("a paused registration queues a sub-workflow step until the resume wake", async () => {
  const backend = convexTest(schema, modules)
  const { mutation, query } = backend
  const flows = [
    { from: { event: "arrive" }, to: { step: "delegate" } },
    { from: { step: "delegate", endState: "ended" }, to: { end: "done" } },
  ] as const
  await mutation(api.workflows.register, { paused: true, graph: {
    ...graph,
    events: [{ id: "arrive", kind: "task" }],
    steps: [{ id: "delegate", kind: "workflow", endStates: ["ended"], workflow: { name: "child", each: "entries" } }],
    lines: flows.map((line) => ({ ...line, id: lineIdOf(line) })),
  } })
  await mutation(api.tasks.create, { workflow, fields: { entries: [] } })
  expect((await query(api.workflows.counts, { workflow })).ends[0]?.tasks).toBe(0)
  await mutation(api.workflows.setPaused, { workflow, paused: false })
  await backend.finishAllScheduledFunctions(() => {})
  expect((await query(api.workflows.counts, { workflow })).ends[0]?.tasks).toBe(1)
  const runtime = await query(api.steps.activityRuntime, { workflow, asOf: Date.now() })
  expect(runtime.steps["delegate"]!.windows[1].finishedThrough).toBe(1)
  expect(runtime.edges[lineIdOf(flows[0])]!.windows[1].finishedThrough).toBe(1)
})
