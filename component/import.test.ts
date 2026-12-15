import { workerFunctions } from "jive-abstract-organization/app/worker-access/functions.js"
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

async function fixture(definition = graph) {
  const binding = { workflow, id: "", version: "", generation: 0 }
  const migrate = taskMigration(component, binding)
  const workers = workerFunctions({
    organization: "fixture", module: "workers",
    workflows: {
      take: component.worker.take, complete: component.worker.complete, fail: component.worker.fail,
      heartbeat: component.worker.heartbeat, findTasks: component.tasks.find, budgets: component.workflows.counts,
      createTask: component.tasks.create, workflow: component.workflows.get, task: component.tasks.get,
    },
  })
  const deployment = app.defineModules({ migration: { migrate }, workers: { take: workers.take } })
  const t = deployment.createTest()
  await t.mutation(component.workflows.register, { graph: definition, paused: true })
  Object.assign(binding, await t.query(component.tasks.migrationOwner, { workflow }))
  const load = deployment.internal.migration.migrate
  return { t, load, migrate, binding, take: deployment.api.workers.take }
}

test("the deployment alone can import, and only for its bound registration", async () => {
  const { t, load, migrate, binding, take } = await fixture()
  expect(migrate.isInternal).toBe(true)
  const worker = t.withIdentity({
    subject: "worker", issuer: "https://api.jive.sh", organization: "fixture", purpose: "work",
    device: "fixture-device", deviceName: "fixture", workflows: [workflow],
  })
  const attempt = (name: string) => worker.mutation(take, { steps: [{ workflow: name, step: "check" }], leaseMs: 60000 })
  expect(await attempt(workflow)).toBeNull()
  await expect(attempt("other")).rejects.toThrow("token")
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
  expect(await take()).toBeNull()
  await t.mutation(component.workflows.setPaused, { workflow, paused: false })
  await expect(t.mutation(load, { ...snapshot, at })).rejects.toThrow("paused")
  const taken = await take()
  expect(taken?.task.id).toBe(task)
  expect(await take()).toBeNull()
  await t.mutation(component.workflows.setPaused, { workflow, paused: true })
  await expect(t.mutation(load, { ...snapshot, at })).rejects.toThrow("quiescent")
  await t.mutation(component.worker.complete, { workflow, run: taken!.run, endState: "ok" })
  expect(await t.mutation(load, { ...snapshot, at })).toBe(task)
  expect((await t.query(component.tasks.get, { task }))?.endedAs).toBe("done")
  expect(await counts()).toMatchObject({ runLimit: { inProgress: 0 }, budgets: { cpu: { inUse: 0 } } })
  await expect(t.mutation(load, { ...snapshot, sourceId: "invalid", at: { ...at, from: "missing" } })).rejects.toThrow("place")
  expect(await take()).toBeNull()
})

test("grouped int64 source keys cannot be reassigned and conflicting retries leave all rows intact", async () => {
  const { t, load } = await fixture()
  const at = 1764547200125.5
  const input = {
    ...snapshot, key: "waiting-fixture", sourceId: "tasks:9007199254740993", sourceKeys: ["tasks:9007199254740994"],
    fields: { key: "waiting-fixture", address: 9007199254740993n }, enteredAt: at, at: { line: graph.lines[0]!.id },
    notes: [{ ordinal: 1, at, note: "second" }, { ordinal: 0, at, note: "first" }],
  }
  const task = await t.mutation(load, input)
  expect(await t.mutation(load, input)).toBe(task)
  const read = () => t.query(component.tasks.find, { workflow, limit: 10 })
  const before = await read()
  expect(before).toEqual([{ taskId: task, fields: input.fields, files: [], at: input.at, notes: [
    { workflow, at, note: "first" }, { workflow, at, note: "second" },
  ] }])
  await expect(t.mutation(load, { ...input, fields: { ...input.fields, address: 9007199254740992n } })).rejects.toThrow("Conflicting")
  await expect(t.mutation(load, { ...input, notes: [] })).rejects.toThrow("Conflicting")
  await expect(t.mutation(load, { ...snapshot, sourceId: input.sourceKeys[0]! })).rejects.toThrow("Conflicting")
  await expect(t.mutation(load, { ...snapshot, sourceId: "new", key: input.key })).rejects.toThrow("Conflicting")
  expect(await read()).toEqual(before)
})

test("declared list identity is checked and cannot replace a task", async () => {
  const list = { from: { event: "items" }, to: { step: "check" } }
  const { t, load } = await fixture({
    ...graph,
    events: [...graph.events, { id: "items", kind: "list", key: "address", leftAs: "done" }],
    steps: [{ ...graph.steps[0]!, syncs: "items" }],
    lines: [...graph.lines, { ...list, id: lineIdOf(list) }],
  })
  const input = { ...snapshot, key: "a", startedBy: "items", fields: { address: "a" }, at: { line: lineIdOf(list) } }
  await expect(t.mutation(load, { ...input, key: "b" })).rejects.toThrow("list key")
  const task = await t.mutation(load, input)
  expect(await t.mutation(load, input)).toBe(task)
  await expect(t.mutation(load, { ...input, sourceId: "other" })).rejects.toThrow("Conflicting")
  expect(await t.query(component.tasks.find, { workflow, limit: 5 })).toHaveLength(1)
})

test("interrupted work resumes by time across different input lines and fails back to the original queue", async () => {
  const request = { from: { event: "z" }, to: { step: "check" } }
  const { t, load } = await fixture({
    ...graph, events: [...graph.events, { id: "z", kind: "request" }],
    lines: [...graph.lines, { ...request, id: lineIdOf(request) }],
  })
  const earlier = await t.mutation(load, { ...snapshot, startedBy: "z", at: { step: "check", from: lineIdOf(request) }, enteredAt: 1 })
  const later = await t.mutation(load, { ...snapshot, sourceId: "later", at: { step: "check", from: graph.lines[0]!.id }, enteredAt: 2 })
  await t.mutation(component.workflows.setPaused, { workflow, paused: false })
  const take = () => t.mutation(component.worker.take, { worker: "test", steps: [{ workflow, step: "check" }], leaseMs: 60000 })
  const taken = await take()
  expect(taken?.task.id).toBe(earlier)
  await t.mutation(component.worker.fail, { run: taken!.run, error: "retry" })
  expect((await t.query(component.tasks.get, { task: earlier }))?.places).toEqual([{ startedBy: "z", place: `line:${lineIdOf(request)}` }])
  expect((await take())?.task.id).toBe(later)
})

test("same-clock registration invalidates even an exact replay", async () => {
  const { t, load, binding } = await fixture()
  const task = await t.mutation(load, snapshot)
  await t.run(async (ctx) => {
    await ctx.runMutation(component.workflows.register, { graph, paused: true })
    const first = await ctx.runQuery(component.tasks.migrationOwner, { workflow })
    await ctx.runMutation(component.workflows.register, { graph, paused: true })
    const second = await ctx.runQuery(component.tasks.migrationOwner, { workflow })
    expect(first.id).toBe(binding.id)
    expect(second.generation).toBeGreaterThan(first.generation)
  })
  await expect(t.mutation(load, snapshot)).rejects.toThrow("owner")
  expect((await t.query(component.tasks.get, { task }))?.endedAs).toBe("done")
})

test("resuming preserves consumed traversals, prior failures and pending retry delays", async () => {
  const loop = { from: { step: "check", endState: "again" }, to: { step: "check" } }
  const line = lineIdOf(loop)
  const { t, load } = await fixture({
    ...graph,
    steps: [{ id: "check", kind: "code", endStates: ["again", "ok"], retries: { limit: 2, delayMs: 1, giveUp: "ok" } }],
    lines: [...graph.lines, { ...loop, id: line, limit: { times: 2, giveUp: "ok" } }],
  })
  const at = { step: "check", from: line }
  const checkpoint = { ...snapshot, at, travelled: [{ line, times: 1 }] }
  const delayed = await t.mutation(load, { ...checkpoint, sourceId: "delayed", enteredAt: 1, notBefore: Date.now() + 86400000 })
  const retry = await t.mutation(load, { ...checkpoint, sourceId: "retry", enteredAt: 2, priorFailures: 1 })
  const looping = await t.mutation(load, { ...checkpoint, sourceId: "looping", enteredAt: 3 })
  await expect(t.mutation(load, { ...checkpoint, priorFailures: 2 })).rejects.toThrow("retry checkpoint")
  await t.mutation(component.workflows.setPaused, { workflow, paused: false })
  const take = () => t.mutation(component.worker.take, { worker: "fixture", steps: [{ workflow, step: "check" }], leaseMs: 60000 })
  const first = await take()
  expect(first?.task.id).toBe(retry)
  await t.mutation(component.worker.fail, { run: first!.run, error: "second failure" })
  expect((await t.query(component.tasks.get, { task: retry }))?.endedAs).toBe("done")
  for (const endedAs of [undefined, "done"]) {
    const taken = await take()
    expect(taken?.task.id).toBe(looping)
    await t.mutation(component.worker.complete, { workflow, run: taken!.run, endState: "again" })
    expect((await t.query(component.tasks.get, { task: looping }))?.endedAs).toBe(endedAs)
  }
  expect(await take()).toBeNull()
  expect((await t.query(component.tasks.get, { task: delayed }))?.stepRuns).toEqual([])
})
