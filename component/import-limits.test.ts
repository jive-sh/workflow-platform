import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, manualEntryQueue, type WorkflowGraph } from "../src/graph"
import { api } from "./_generated/api"
import type { Id } from "./_generated/dataModel"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)
const workflow = "review"
const step = "check"
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }, { id: "submit", kind: "request" }],
  steps: [{ id: step, kind: "code", endStates: ["done"] }],
  endStates: ["done"],
  lines: ([
    { from: { event: "arrive" }, to: { step } },
    { from: { event: "submit" }, to: { step } },
    { from: { step, endState: "done" }, to: { end: "done" } },
  ] as const).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { cpu: 3, agents: 0 },
  inProgress: { per: "group", limit: 1 },
}

test.each([
  { name: "adjacent int64 values", active: { group: 9007199254740993n }, other: { group: 9007199254740992n } },
  { name: "byte strings", active: { group: new Uint8Array([1]).buffer }, other: { group: new Uint8Array([2]).buffer } },
  { name: "missing and null", active: {}, other: { group: null } },
  { name: "missing and empty", active: {}, other: { group: "" } },
])("resumed imports and manual entries share the per-field limit for $name", async ({ active, other }) => {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph, paused: true })
  const owner = await t.query(api.tasks.migrationOwner, { workflow })
  const line = graph.lines[0]!.id
  const snapshot = { owner, workflow, startedBy: "arrive", enteredAt: 1, notes: [] }
  const interrupted = await t.mutation(api.tasks.importTask, { ...snapshot, sourceId: "first", fields: active, at: { step, from: line } })
  const waiting = await t.mutation(api.tasks.importTask, { ...snapshot, sourceId: "second", fields: active, at: { line } })
  const distinct = await t.mutation(api.tasks.importTask, { ...snapshot, sourceId: "third", fields: other, at: { line } })
  const move = (task: Id<"tasks">) => t.mutation(api.tasks.moveTo, { workflow, task, step })
  const take = () => t.mutation(api.worker.take, { worker: "fixture", steps: [{ workflow, step }], leaseMs: 60_000 })
  await t.mutation(api.workflows.setPaused, { workflow, paused: false })

  await expect(move(waiting)).rejects.toThrow("in-progress limit")
  expect(await move(distinct)).toBeNull()
  expect((await t.query(api.tasks.get, { task: distinct }))?.places).toEqual([{ startedBy: "arrive", place: manualEntryQueue(step).place }])
  const resumed = await take()
  expect(resumed?.task.id).toBe(interrupted)
  expect((await take())?.task.id).toBe(distinct)
  expect(await take()).toBeNull()
  await t.mutation(api.worker.complete, { workflow, run: resumed!.run, endState: "done" })
  expect(await move(waiting)).toBeNull()
  expect((await take())?.task.id).toBe(waiting)
})
