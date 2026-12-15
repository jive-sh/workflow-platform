import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, type GraphLine, type GraphStep, type WorkflowGraph } from "../src/graph"
import { api } from "./_generated/api"
import type { Id } from "./_generated/dataModel"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)
const workflow = "release"
const line = (input: Omit<GraphLine, "id">): GraphLine => ({ ...input, id: lineIdOf(input) })
const graph: WorkflowGraph = {
  name: workflow,
  budgets: { agents: 1, cpu: 2 },
  events: [{ id: "arrives", kind: "task" }, { id: "submitted", kind: "request" }, { id: "changed", kind: "change", field: "group" }],
  steps: [
    { id: "prepare", kind: "code", endStates: ["prepared"] },
    { id: "review", kind: "agent", endStates: ["checked"] },
    { id: "publish", kind: "code", endStates: ["published"] },
    { id: "audit", kind: "code", endStates: ["audited"] },
  ],
  endStates: ["ready", "done"],
  lines: [
    line({ from: { event: "arrives" }, to: { step: "prepare" } }),
    line({ from: { event: "submitted" }, to: { step: "prepare" } }),
    line({ from: { event: "changed" }, to: { step: "audit" } }),
    line({ from: { step: "prepare", endState: "prepared" }, to: { step: "review" } }),
    line({ from: { step: "review", endState: "checked" }, to: { end: "ready" } }),
    line({ from: { end: "ready" }, to: { step: "publish" } }),
    line({ from: { step: "publish", endState: "published" }, to: { end: "done" } }),
    line({ from: { step: "audit", endState: "audited" }, to: { end: "done" } }),
  ],
}

async function fixture(definition: WorkflowGraph = graph) {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph: definition })
  const move = (task: Id<"tasks">, step: string) => t.mutation(api.tasks.moveTo, { workflow, task, step })
  const get = (task: Id<"tasks">) => t.query(api.tasks.get, { task })
  const notes = (task: Id<"tasks">) => t.query(api.tasks.notes, { task })
  const flows = (task: Id<"tasks">) => t.run((ctx) => ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task)).collect())
  const state = async (task: Id<"tasks">) => ({ task: await get(task), notes: await notes(task), flows: await flows(task) })
  return {
    t, move, get, notes, flows, state,
    create: (group = "a") => t.mutation(api.tasks.create, { workflow, fields: { group } }),
    take: (step: string) => t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step }], leaseMs: 60_000 }),
    finish: (run: Id<"stepRuns">, endState: string) => t.mutation(api.worker.complete, { workflow, run, endState, note: "retained" }),
    refuse: async (input: { task: Id<"tasks">; step: string; reason: string }) => {
      const before = await state(input.task)
      await expect(move(input.task, input.step)).rejects.toThrow(input.reason)
      expect(await state(input.task)).toEqual(before)
    },
  }
}

test("creation starts the default task or named request once, and refuses a change or absent event", async () => {
  const f = await fixture()
  const first = await f.create()
  const second = await f.t.mutation(api.tasks.create, { workflow, fields: {}, event: "submitted" })
  for (const event of ["changed", "missing"]) {
    await expect(f.t.mutation(api.tasks.create, { workflow, fields: {}, event })).rejects.toThrow("UnknownEvent")
  }
  expect((await f.get(first))?.places).toEqual([{ startedBy: "arrives", place: "line:event.arrives>step.prepare" }])
  expect((await f.get(second))?.places).toEqual([{ startedBy: "submitted", place: "line:event.submitted>step.prepare" }])
  expect((await f.t.query(api.tasks.ids, { workflow, paginationOpts: { cursor: null, numItems: 10 } })).page).toEqual([first, second])
})

test("moving a waiting task appends its original flow once and leaves agent admission to workers", async () => {
  const f = await fixture()
  const task = await f.t.mutation(api.tasks.create, { workflow, event: "submitted", fields: { group: "b" }, files: [{ name: "draft", ref: "file" }] })
  const original = (await f.flows(task))[0]!
  const ahead = await f.create()
  await f.move(ahead, "review")
  await f.move(task, "review")
  const moved = await f.state(task)
  expect(moved.task).toMatchObject({
    fields: { group: "b" }, files: [{ name: "draft", ref: "file" }], stepRuns: [],
    places: [{ startedBy: "submitted", place: "line:step.prepare.prepared>step.review" }],
  })
  expect(moved.flows.map((flow) => flow._id)).toEqual([original._id])
  expect(moved.notes).toHaveLength(1)
  await f.move(task, "review")
  expect(await f.state(task)).toEqual(moved)
  expect(await f.take("prepare")).toBeNull()
  const running = (await f.take("review"))!
  expect(running.task.id).toBe(ahead)
  expect(await f.take("review")).toBeNull()
  await f.finish(running.run, "checked")
  expect((await f.take("review"))?.task.id).toBe(task)
})

test("a consumed end is a queue, and moving a finished task backwards retains its runs and notes", async () => {
  const f = await fixture()
  const task = await f.create()
  await f.move(task, "publish")
  expect((await f.get(task))?.places).toEqual([{ startedBy: "arrives", place: "end:ready" }])
  await f.finish((await f.take("publish"))!.run, "published")
  const ended = await f.state(task)
  expect(ended.task?.endedAs).toBe("done")
  await f.move(task, "review")
  const resumed = await f.state(task)
  expect(resumed.task?.endedAs).toBeUndefined()
  expect(resumed.task?.stepRuns).toEqual(ended.task!.stepRuns)
  expect(resumed.notes.slice(0, -1)).toEqual(ended.notes)
  expect(resumed.flows.map((flow) => flow._id)).toEqual(ended.flows.map((flow) => flow._id))
  expect((await f.take("review"))?.task.id).toBe(task)
  expect(await f.take("publish")).toBeNull()
})

test("a move cannot displace a worker or a queued or running change flow", async () => {
  const f = await fixture()
  const task = await f.create()
  await f.t.mutation(api.tasks.setFields, { task, fields: { group: "b" } })
  await f.refuse({ task, step: "review", reason: "pending" })
  const audit = (await f.take("audit"))!
  await f.refuse({ task, step: "review", reason: "TaskInProgress" })
  await f.finish(audit.run, "audited")
  const prepare = (await f.take("prepare"))!
  await f.refuse({ task, step: "publish", reason: "TaskInProgress" })
  await f.finish(prepare.run, "prepared")
  await f.move(task, "publish")
  expect((await f.get(task))?.places).toContainEqual({ startedBy: "changed", place: "end:done" })
  expect(await f.take("review")).toBeNull()
})

test("a delayed retry, pause, unknown step, ambiguous input and another workflow are refused without writes", async () => {
  const f = await fixture()
  const task = await f.create()
  await f.refuse({ task, step: "missing", reason: "StepNotFound" })
  await f.refuse({ task, step: "prepare", reason: "unambiguous" })
  await f.t.mutation(api.workflows.register, { graph: { ...graph, name: "other" } })
  await expect(f.t.mutation(api.tasks.moveTo, { workflow: "other", task, step: "review" })).rejects.toThrow("TaskNotFound")
  await f.t.mutation(api.workflows.setPaused, { workflow, paused: true })
  await f.refuse({ task, step: "review", reason: "paused" })
  await f.t.mutation(api.workflows.setPaused, { workflow, paused: false })
  await f.t.mutation(api.worker.fail, { run: (await f.take("prepare"))!.run, error: "wait" })
  await f.refuse({ task, step: "review", reason: "retry delay" })
  expect(await f.take("prepare")).toBeNull()
})

test("direct admission respects both caps, while an admitted task can change queues at capacity", async () => {
  const f = await fixture({ ...graph, inProgress: { per: "group", limit: 1 } })
  await f.t.mutation(api.workflows.setRunLimit, { workflow, limit: 2 })
  const first = await f.create()
  const second = await f.create()
  const third = await f.create("b")
  const fourth = await f.create("c")
  await f.move(first, "review")
  await f.refuse({ task: second, step: "publish", reason: "in-progress limit" })
  await f.move(third, "publish")
  await f.refuse({ task: fourth, step: "review", reason: "in-progress limit" })
  await f.move(first, "publish")
  expect((await f.t.query(api.workflows.counts, { workflow })).runLimit.inProgress).toBe(2)
  await f.finish((await f.take("publish"))!.run, "published")
  await f.move(fourth, "review")
})

test("an event queue defers admission to take, without changing which event actually started the flow", async () => {
  const f = await fixture({ ...graph, inProgress: { limit: 1 } })
  const first = await f.create()
  const second = await f.create()
  await f.move(first, "publish")
  await f.move(second, "audit")
  expect(await f.take("audit")).toBeNull()
  await f.finish((await f.take("publish"))!.run, "published")
  expect((await f.take("audit"))?.task.id).toBe(second)
  expect((await f.get(second))?.places).toEqual([{ startedBy: "arrives", place: "step:audit" }])
})

test("moving across a limited line consumes its allowance without resetting the flow or taking giveUp", async () => {
  const limited = {
    ...graph,
    steps: graph.steps.map((step) => step.id === "prepare" ? { ...step, endStates: ["prepared", "stop"] } : step),
    lines: [
      ...graph.lines.map((one) => "step" in one.to && one.to.step === "review" ? { ...one, limit: { times: 1, giveUp: "stop" } } : one),
      line({ from: { step: "prepare", endState: "stop" }, to: { end: "done" } }),
    ],
  }
  const f = await fixture(limited)
  const task = await f.create()
  await f.move(task, "review")
  await f.move(task, "publish")
  await f.refuse({ task, step: "review", reason: "traversal limit" })
  expect((await f.take("publish"))?.task.id).toBe(task)
})

test("a move to a sub-workflow runs the ordinary advance path and rolls back on invalid input", async () => {
  const f = await fixture({
    ...graph,
    steps: graph.steps.map<GraphStep>((step) => step.id === "publish"
      ? { ...step, kind: "workflow", workflow: { name: "child", each: "entries" }, endStates: ["ended"] }
      : step),
    lines: graph.lines.map((one) => "step" in one.from && one.from.step === "publish"
      ? line({ from: { step: "publish", endState: "ended" }, to: { end: "done" } })
      : one),
  })
  const task = await f.create()
  await f.refuse({ task, step: "publish", reason: "InvalidTaskFields" })
  await f.t.mutation(api.tasks.setFields, { task, fields: { group: "a", entries: [] } })
  await f.move(task, "publish")
  expect(await f.get(task)).toMatchObject({ endedAs: "done", stepRuns: [{ step: "publish", status: "ended" }] })
})

test("a second arrival or an outstanding child cannot be overwritten by a move", async () => {
  const f = await fixture()
  const task = await f.create()
  const flow = (await f.flows(task))[0]!
  await f.t.run(async (ctx) => {
    await ctx.db.insert("flows", { workflow, task, startedBy: "submitted", place: "end:done", enteredAt: flow.enteredAt })
  })
  await f.refuse({ task, step: "review", reason: "arrival flow" })
  const parent = await f.create()
  const waiting = (await f.flows(parent))[0]!
  await f.t.run(async (ctx) => {
    await ctx.db.insert("subWorkflowTasks", { flow: waiting._id, entryIndex: 0, workflow: "child" })
  })
  await f.refuse({ task: parent, step: "review", reason: "sub-workflow tasks" })
})

test("a removed arrival event leaves the retained task readable and untouched", async () => {
  const f = await fixture()
  const task = await f.create()
  await f.t.mutation(api.workflows.register, { graph: {
    ...graph,
    events: graph.events.filter((event) => event.id !== "arrives"),
    lines: graph.lines.filter((one) => !("event" in one.from && one.from.event === "arrives")),
  } })
  await f.refuse({ task, step: "review", reason: "arrival flow" })
  expect((await f.t.query(api.tasks.ids, { workflow, paginationOpts: { numItems: 1, cursor: null } })).page).toEqual([task])
})
