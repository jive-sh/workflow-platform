import { expect, test } from "bun:test"
import { defineSchema } from "convex/server"
import { defineTestApp, type ComponentRegistration } from "convex-test"
import { lineIdOf, type WorkflowGraph } from "../src/graph"
import { taskMigration } from "../src/migration"
import type { ComponentApi } from "./_generated/component"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)
const register: ComponentRegistration<ComponentApi> = (t, name) => t.registerComponent(name, schema, modules)
const app = defineTestApp({ schema: defineSchema({}), components: { review: { register } } })
const component = app.components.review
const workflow = "review"
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: ([
    { from: { event: "arrive" }, to: { step: "check" } },
    { from: { step: "check", endState: "ok" }, to: { end: "done" } },
  ] as const).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
  inProgress: { limit: 1 },
}
const snapshot = {
  workflow, sourceId: "archive/01", fields: { key: "01", value: false }, startedBy: "arrive",
  at: { end: "done" }, enteredAt: 30, createdAt: 5,
  notes: [{ at: 20, note: "second", step: "check" }, { at: 10, note: "first" }, { at: 20, note: "third" }],
}

async function fixture() {
  const binding = { workflow, id: "", version: "" }
  const migrate = taskMigration(component, binding)
  const deployment = app.defineModules({ migration: { migrate } })
  const t = deployment.createTest()
  await t.mutation(component.workflows.register, { graph })
  Object.assign(binding, await t.query(component.tasks.migrationOwner, { workflow }))
  const load = deployment.internal.migration.migrate
  return { t, load, migrate, binding }
}

test("the deployment alone can import, and only for its bound registration", async () => {
  const { t, load, migrate, binding } = await fixture()
  expect(migrate.isInternal).toBe(true)
  const worker = t.withIdentity({ subject: "worker", issuer: "https://workers.example", workflow })
  await expect(worker.mutation(load, snapshot)).rejects.toThrow("deployment")
  await t.mutation(component.workflows.register, { graph: { ...graph, name: "other" } })
  const existing = await t.mutation(component.tasks.create, { workflow: "other", fields: snapshot.fields })
  const before = await t.query(component.tasks.get, { task: existing })
  await expect(t.mutation(load, { ...snapshot, workflow: "other" })).rejects.toThrow("owner")
  await expect(t.mutation(component.tasks.importTask, { ...snapshot, owner: { ...binding, workflow: "other" } })).rejects.toThrow("owner")
  expect(await t.query(component.tasks.get, { task: existing })).toEqual(before)
  expect(await t.query(component.tasks.find, { workflow, limit: 10 })).toEqual([])
  await t.mutation(component.workflows.remove, { workflow })
  await t.mutation(component.workflows.register, { graph })
  await expect(t.mutation(load, snapshot)).rejects.toThrow("owner")
})

test("exact source identity survives replay and later edits, with normal reads and original note order", async () => {
  const { t, load } = await fixture()
  const task = await t.mutation(load, snapshot)
  const notes = [1, 0, 2].map((i) => ({ ...snapshot.notes[i]!, workflow }))
  expect(await t.query(component.tasks.notes, { task })).toEqual(notes)
  expect(await t.query(component.tasks.get, { task })).toMatchObject({
    createdAt: 5, fields: snapshot.fields, endedAs: "done", places: [{ startedBy: "arrive", place: "end:done" }], stepRuns: [],
  })
  expect(await t.query(component.tasks.find, { workflow, limit: 5 })).toEqual([{ taskId: task, fields: snapshot.fields, files: [], notes, at: snapshot.at }])
  const page = await t.query(component.places.tasksAt, { workflow, place: snapshot.at, paginationOpts: { cursor: null, numItems: 5 } })
  expect(page.page[0]?.enteredAt).toBe(30)
  await t.mutation(component.tasks.setFields, { task, fields: { changed: true } })
  expect(await t.mutation(load, snapshot)).toBe(task)
  expect((await t.query(component.tasks.get, { task }))?.fields).toEqual({ changed: true })
  expect(await t.query(component.tasks.notes, { task })).toEqual(notes)
  expect(await t.mutation(load, { ...snapshot, sourceId: "archive/1" })).not.toBe(task)
  await t.mutation(component.workflows.register, { graph: { ...graph, endStates: ["done", "cancelled"] } })
  await expect(t.mutation(load, snapshot)).rejects.toThrow("owner")
})

test("an interrupted step occupies one admission slot but has no runner until taken once", async () => {
  const { t, load } = await fixture()
  const line = graph.lines[0]!.id
  const at = { step: "check", from: line }
  const task = await t.mutation(load, { ...snapshot, at })
  const counts = () => t.query(component.workflows.counts, { workflow })
  expect(await counts()).toMatchObject({ runLimit: { inProgress: 1 }, budgets: { cpu: { inUse: 0 } } })
  expect(await t.query(component.tasks.get, { task })).toMatchObject({ places: [{ startedBy: "arrive", place: "step:check" }], stepRuns: [] })
  const take = () => t.mutation(component.worker.take, { worker: "fixture", steps: [{ workflow, step: "check" }], leaseMs: 60000 })
  const taken = await take()
  expect(taken?.task.id).toBe(task)
  expect(await take()).toBeNull()
  await t.mutation(component.worker.complete, { workflow, run: taken!.run, endState: "ok" })
  expect(await t.mutation(load, { ...snapshot, at })).toBe(task)
  expect((await t.query(component.tasks.get, { task }))?.endedAs).toBe("done")
  expect(await counts()).toMatchObject({ runLimit: { inProgress: 0 }, budgets: { cpu: { inUse: 0 } } })
  await expect(t.mutation(load, { ...snapshot, sourceId: "invalid", at: { ...at, from: "missing" } })).rejects.toThrow("place")
  expect(await take()).toBeNull()
})
