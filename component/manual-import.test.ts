import { expect, setSystemTime, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, manualEntryQueue, type WorkflowGraph } from "../src/graph"
import { api } from "./_generated/api"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)
const workflow = "release"
const step = "publish"
const resource = "machines"
const arrival = { from: { event: "arrive" }, to: { step: "prepare" } }
const direct = { from: { event: "direct" }, to: { step } }
const prepared = { from: { step: "prepare", endState: "ready" }, to: { step } }
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }, { id: "direct", kind: "request" }],
  resources: { [resource]: { provider: "compute", type: "worker", permissions: ["run"] } },
  steps: [
    { id: "prepare", kind: "code", endStates: ["ready"] },
    {
      id: step, kind: "code", endStates: ["done"], retries: { limit: 2, delayMs: 0, giveUp: "done" },
      access: { services: [], resources: [resource] },
      machine: {
        image: "fixture/worker:1", command: ["bun", "worker.ts"], cpus: 1, memoryGib: 1,
        timeoutSeconds: 60, filesystems: [], network: { kind: "none" },
      },
    },
  ],
  lines: [arrival, direct, prepared, { from: { step, endState: "done" }, to: { end: "done" } }]
    .map((line) => ({ ...line, id: lineIdOf(line) })),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 5 },
  inProgress: { limit: 3 },
}

async function fixture(definition: WorkflowGraph = graph) {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph: definition, paused: true })
  const owner = await t.query(api.tasks.migrationOwner, { workflow })
  const snapshot = { owner, workflow, startedBy: "arrive", fields: {}, notes: [], enteredAt: 1, at: { line: lineIdOf(arrival) } }
  const available = [{ resource, steps: [step] }]
  return {
    t, snapshot, available,
    resume: () => t.mutation(api.workflows.setPaused, { workflow, paused: false }),
    demand: () => t.mutation(api.worker.machineDemand, { workflow, available, live: [] }),
    take: () => t.mutation(api.worker.take, { worker: "fixture", steps: [{ workflow, step }], leaseMs: 60_000 }),
    counts: () => t.query(api.workflows.counts, { workflow }),
  }
}

test("moving a queued import after resume starts the destination's own retry history", async () => {
  const f = await fixture()
  const input = { ...f.snapshot, sourceId: "waiting", priorFailures: 1 }
  const task = await f.t.mutation(api.tasks.importTask, input)
  const move = () => f.t.mutation(api.tasks.moveTo, { workflow, task, step })
  const read = () => f.t.query(api.tasks.get, { task })
  const before = await read()
  await expect(move()).rejects.toThrow("paused")
  expect(await read()).toEqual(before)
  expect(await f.t.mutation(api.tasks.importTask, input)).toBe(task)
  await f.resume()
  await move()
  await move()
  expect(await f.t.query(api.tasks.notes, { task })).toHaveLength(1)
  expect((await f.counts()).runLimit.inProgress).toBe(1)
  expect((await f.demand()).start).toEqual([step])
  const first = await f.take()
  expect(first?.task.id).toBe(task)
  await f.t.mutation(api.worker.fail, { run: first!.run, error: "first publish failure" })
  expect((await read())?.places).toEqual([{ startedBy: "arrive", place: manualEntryQueue(step).place }])
  const retry = await f.take()
  expect(retry?.task.id).toBe(task)
  await f.t.mutation(api.worker.fail, { run: retry!.run, error: "second publish failure" })
  expect((await read())?.endedAs).toBe("done")
})

test("moving between inputs of one step keeps imported failures and traversals", async () => {
  const stop = { from: { step: "prepare", endState: "stop" }, to: { end: "done" } }
  const line = lineIdOf(prepared)
  const f = await fixture({
    ...graph,
    steps: graph.steps.map((entry) => entry.id === "prepare" ? { ...entry, endStates: ["ready", "stop"] } : entry),
    lines: [
      ...graph.lines.map((entry) => entry.id === line ? { ...entry, limit: { times: 1, giveUp: "stop" } } : entry),
      { ...stop, id: lineIdOf(stop) },
    ],
  })
  const travelled = [{ line, times: 1 }]
  const task = await f.t.mutation(api.tasks.importTask, {
    ...f.snapshot, sourceId: "retry", at: { line }, priorFailures: 1, travelled,
  })
  await f.resume()
  await f.t.mutation(api.tasks.moveTo, { workflow, task, step })
  const flow = await f.t.run((ctx) => ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task)).unique())
  expect(flow).toMatchObject({ place: manualEntryQueue(step).place, priorFailures: 1, travelled })
  const taken = await f.take()
  expect(taken?.task.id).toBe(task)
  await f.t.mutation(api.worker.fail, { run: taken!.run, error: "second publish failure" })
  expect((await f.t.query(api.tasks.get, { task }))?.endedAs).toBe("done")
})

test("outside failures retain the imported retry count and queue position across a manual move", async () => {
  const start = Date.parse("2026-12-14T09:00:00Z")
  setSystemTime(new Date(start))
  try {
    const f = await fixture()
    const from = lineIdOf(prepared)
    const task = await f.t.mutation(api.tasks.importTask, {
      ...f.snapshot, sourceId: "interrupted", at: { step, from }, priorFailures: 1,
    })
    const flow = () => f.t.run((ctx) => ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task)).unique())
    const move = (destination: string) => f.t.mutation(api.tasks.moveTo, { workflow, task, step: destination })
    await f.resume()
    expect((await flow())?.resumeFrom).toEqual({ step, place: `line:${from}` })
    for (const retryAt of [start + 60_000, start + 120_000]) {
      const before = (await flow())!
      const place = before.resumeFrom?.place ?? before.place
      expect((await f.demand()).start).toEqual([step])
      const taken = (await f.take())!
      expect(taken.task.id).toBe(task)
      expect((await flow())?.resumeFrom).toBeUndefined()
      expect(await move("prepare")).toEqual({ status: "active", step })
      const outside = { service: "registry", reason: "overloaded", retryAt }
      await f.t.mutation(api.worker.fail, { run: taken.run, error: outside.reason, outside })
      const delayed = await flow()
      expect(delayed).toMatchObject({ _id: before._id, place, enteredAt: before.enteredAt, priorFailures: 1, notBefore: retryAt })
      expect(delayed?.resumeFrom).toBeUndefined()
      await expect(move("prepare")).rejects.toThrow("retry delay")
      expect(await flow()).toEqual(delayed)
      expect((await f.demand()).start).toEqual([])
      expect(await f.take()).toBeNull()
      setSystemTime(new Date(retryAt))
      await move(step)
      expect((await flow())?.place).toBe(manualEntryQueue(step).place)
    }
    const retry = (await f.take())!
    expect(retry.task.id).toBe(task)
    await f.t.mutation(api.worker.fail, { run: retry.run, error: "second counted failure" })
    expect((await f.t.query(api.tasks.get, { task }))?.endedAs).toBe("done")
    const runs = await f.t.run((ctx) => ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task)).collect())
    expect(runs.map((run) => run.outside?.retryAt)).toEqual([start + 60_000, start + 120_000, undefined])
  } finally {
    setSystemTime()
  }
})

test("Compute reserves each ready checkpoint once and excludes delayed, running and unadmitted work", async () => {
  const f = await fixture()
  const checkpoint = { ...f.snapshot, at: { step, from: lineIdOf(prepared) } }
  await f.t.mutation(api.tasks.importTask, { ...checkpoint, sourceId: "delayed", notBefore: Date.now() + 600_000 })
  const first = await f.t.mutation(api.tasks.importTask, { ...checkpoint, sourceId: "first", enteredAt: 2 })
  const second = await f.t.mutation(api.tasks.importTask, { ...checkpoint, sourceId: "second", enteredAt: 3 })
  const waiting = await f.t.mutation(api.tasks.importTask, {
    ...f.snapshot, sourceId: "waiting", startedBy: "direct", at: { line: lineIdOf(direct) },
  })
  expect((await f.demand()).start).toEqual([])
  await f.resume()
  await expect(f.t.mutation(api.tasks.moveTo, { workflow, task: waiting, step })).rejects.toThrow("in-progress limit")
  expect((await f.counts()).runLimit.inProgress).toBe(3)
  expect((await f.demand()).start).toEqual([step, step])
  const live = [{ resource, step, worker: "reserved" }]
  expect(await f.t.mutation(api.worker.machineDemand, { workflow, available: f.available, live }))
    .toEqual({ start: [step], drain: [], more: false })
  expect((await f.take())?.task.id).toBe(first)
  expect((await f.demand()).start).toEqual([step])
  expect((await f.take())?.task.id).toBe(second)
  expect((await f.demand()).start).toEqual([])
  expect(await f.take()).toBeNull()
})

test("workers and Compute skip retired checkpoints before filling a page and still take change flows", async () => {
  const { inProgress: _limit, ...uncapped } = graph
  const definition = { ...uncapped, budgets: { agents: 0, cpu: 1 } }
  const f = await fixture(definition)
  const checkpoint = { ...f.snapshot, at: { step, from: lineIdOf(prepared) } }
  const retired = await f.t.mutation(api.tasks.importTask, { ...checkpoint, sourceId: "retired", startedBy: "direct" })
  const current = await f.t.mutation(api.tasks.importTask, { ...checkpoint, sourceId: "current", enteredAt: 2 })
  const before = await f.t.query(api.tasks.get, { task: retired })
  await f.t.mutation(api.workflows.register, { graph: {
    ...definition,
    events: [{ id: "arrive", kind: "task" }, { id: "direct", kind: "change", field: "revision" }],
  } })
  await f.resume()
  expect((await f.demand()).start).toEqual([step])
  expect(await f.t.mutation(api.worker.oldestTakeable, { steps: [{ workflow, step }] })).toBe(2)
  const taken = await f.take()
  expect(taken?.task.id).toBe(current)
  await f.t.mutation(api.worker.complete, { workflow, run: taken!.run, endState: "done" })
  expect((await f.demand()).start).toEqual([])
  expect(await f.take()).toBeNull()
  await f.t.mutation(api.tasks.setFields, { task: current, fields: { revision: 1 } })
  expect((await f.demand()).start).toEqual([step])
  const changed = await f.take()
  expect(changed?.task.id).toBe(current)
  await f.t.mutation(api.worker.complete, { workflow, run: changed!.run, endState: "done" })
  expect(await f.t.query(api.tasks.get, { task: retired })).toEqual(before)
  await f.t.mutation(api.workflows.register, { graph: definition })
  expect((await f.demand()).start).toEqual([step])
  expect((await f.take())?.task.id).toBe(retired)
})

test("a retired manual arrival neither requests a machine nor hides a current manual entry", async () => {
  const f = await fixture()
  const retired = await f.t.mutation(api.tasks.importTask, {
    ...f.snapshot, sourceId: "retired", startedBy: "direct", at: { end: "done" },
  })
  const current = await f.t.mutation(api.tasks.importTask, { ...f.snapshot, sourceId: "current" })
  await f.resume()
  await f.t.mutation(api.tasks.moveTo, { workflow, task: retired, step })
  await f.t.mutation(api.tasks.moveTo, { workflow, task: current, step })
  await f.t.mutation(api.workflows.register, { graph: {
    ...graph,
    events: graph.events.filter((event) => event.id !== "direct"),
    lines: graph.lines.filter((line) => line.id !== lineIdOf(direct)),
  } })
  expect((await f.counts()).runLimit.inProgress).toBe(1)
  expect((await f.demand()).start).toEqual([step])
  expect((await f.take())?.task.id).toBe(current)
  expect((await f.demand()).start).toEqual([])
  expect(await f.take()).toBeNull()
})
