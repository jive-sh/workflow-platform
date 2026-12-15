import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { Effect, Option, pipe, Schema } from "effect"
import { FileStore } from "../src/definition/file-store"
import * as TaskSchema from "../src/definition/task-schema"
import * as Workflow from "../src/definition/workflow"
import { lineIdOf, type GraphLine, type GraphStep, type WorkflowGraph } from "../src/graph"
import { type IWorkflowPlatformClient, WorkflowPlatformClient } from "../worker/platform-client"
import { workOnce } from "../worker/worker"
import { api, internal } from "./_generated/api"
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

const multiplePublishInputs: WorkflowGraph = {
  ...graph,
  events: [...graph.events, { id: "direct", kind: "request" }],
  lines: [...graph.lines, line({ from: { event: "direct" }, to: { step: "publish" } })],
}

async function fixture(definition: WorkflowGraph = graph) {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph: definition })
  const move = (task: Id<"tasks">, step: string) => t.mutation(api.tasks.moveTo, { workflow, task, step })
  const get = (task: Id<"tasks">) => t.query(api.tasks.get, { task })
  const notes = (task: Id<"tasks">) => t.query(api.tasks.notes, { task })
  const flows = (task: Id<"tasks">) => t.run((ctx) => ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task)).collect())
  const state = async (task: Id<"tasks">) => ({ task: await get(task), notes: await notes(task), flows: await flows(task) })
  const counts = () => t.query(api.workflows.counts, { workflow })
  return {
    t, move, get, notes, flows, state, counts,
    create: (group = "a") => t.mutation(api.tasks.create, { workflow, fields: { group } }),
    take: (step: string) => t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step }], leaseMs: 60_000 }),
    finish: (run: Id<"stepRuns">, endState: string) => t.mutation(api.worker.complete, { workflow, run, endState, note: "retained" }),
    refuse: async (input: { task: Id<"tasks">; step: string; reason: string }) => {
      const before = await state(input.task)
      const previousCounts = await counts()
      await expect(move(input.task, input.step)).rejects.toThrow(input.reason)
      expect(await state(input.task)).toEqual(before)
      expect(await counts()).toEqual(previousCounts)
    },
    active: async (input: { task: Id<"tasks">; run: Id<"stepRuns">; current: string; destination: string }) => {
      const snapshot = async () => ({
        ...await state(input.task),
        counts: await counts(),
        run: await t.run((ctx) => ctx.db.get(input.run)),
        lease: await t.run((ctx) => ctx.db.query("leases").withIndex("by_run", (q) => q.eq("run", input.run)).unique()),
        children: await t.query(api.tasks.subWorkflowTasks, { task: input.task }),
      })
      const before = await snapshot()
      expect(before.run).toMatchObject({ status: "running", step: input.current, task: input.task })
      expect(before.lease?.run).toBe(input.run)
      expect(await move(input.task, input.destination)).toEqual({ status: "active", step: input.current })
      expect(await snapshot()).toEqual(before)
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

test("a manual entry is a separate line, paged and taken in order with the normal inputs", async () => {
  const f = await fixture()
  const task = await f.t.mutation(api.tasks.create, { workflow, fields: { group: "b" }, files: [{ name: "draft", ref: "file" }] })
  const original = (await f.flows(task))[0]!
  const first = await f.create()
  const second = await f.t.mutation(api.tasks.create, { workflow, fields: {}, event: "submitted" })
  const registration = await f.t.query(api.workflows.get, { workflow })
  expect(await f.move(task, "prepare")).toBeNull()
  const moved = await f.state(task)
  const manual = { line: "manual>step.prepare" }
  const queue = { inFrontOf: "prepare" }
  expect(moved.flows).toMatchObject([{ _id: original._id, startedBy: "arrives", place: "line:manual>step.prepare" }])
  expect(moved.notes).toHaveLength(1)
  expect(await f.move(task, "prepare")).toBeNull()
  expect(await f.state(task)).toEqual(moved)
  expect(await f.t.query(api.workflows.get, { workflow })).toEqual(registration)
  expect((await f.counts()).lines.filter((row) => row.tasks > 0)).toEqual([
    { line: "event.arrives>step.prepare", tasks: 1 },
    { line: "event.submitted>step.prepare", tasks: 1 },
    { ...manual, tasks: 1 },
  ])
  const found = await f.t.query(api.tasks.find, { workflow, at: queue, where: { group: "b" }, limit: 1 })
  expect(found).toEqual([{ taskId: task, fields: { group: "b" }, files: [{ name: "draft", ref: "file" }], notes: moved.notes, at: manual }])
  expect(await f.t.query(api.tasks.find, { workflow, at: manual, limit: 1 })).toEqual(found)
  const paginationOpts = { cursor: null, numItems: 2 }
  const direct = await f.t.query(api.places.tasksAt, { workflow, place: manual, paginationOpts })
  expect(direct.page).toEqual([{ task, fields: { group: "b" }, startedBy: "arrives", enteredAt: moved.flows[0]!.enteredAt, note: moved.notes[0]!.note }])
  const page = await f.t.query(api.places.tasksAt, { workflow, place: queue, paginationOpts })
  expect(page.page.map((row) => row.task)).toEqual([first, second])
  expect(page.isDone).toBe(false)
  const last = await f.t.query(api.places.tasksAt, { workflow, place: queue, paginationOpts: { numItems: 2, cursor: page.continueCursor } })
  expect(last.page).toEqual(direct.page)
  expect(last.isDone).toBe(true)

  const a = (await f.take("prepare"))!
  const b = (await f.take("prepare"))!
  expect([a.task.id, b.task.id]).toEqual([first, second])
  expect(await f.take("prepare")).toBeNull()
  await f.finish(a.run, "prepared")
  expect(await f.t.mutation(api.worker.oldestTakeable, { steps: [{ workflow, step: "prepare" }] })).toBe(moved.flows[0]!.enteredAt)
  const taken = (await f.take("prepare"))!
  expect(taken.task).toEqual({ id: task, fields: { group: "b" }, files: [{ name: "draft", ref: "file" }], notes: moved.notes })
  expect((await f.counts()).lines.filter((row) => row.line === manual.line && row.tasks > 0)).toEqual([])
  await f.active({ task, run: taken.run, current: "prepare", destination: "prepare" })
  await f.finish(taken.run, "prepared")
  await f.finish(b.run, "prepared")
  expect((await f.get(task))?.places).toEqual([{ startedBy: "arrives", place: "line:step.prepare.prepared>step.review" }])
  expect(await f.take("prepare")).toBeNull()
})

test("moving to the front orders manual entries against the step's other inputs without changing lines", async () => {
  const f = await fixture()
  const normal = await f.create()
  const manual = await f.create()
  await f.move(manual, "prepare")
  const first = (task: Id<"tasks">) => f.t.mutation(api.tasks.moveToFront, { workflow, tasks: [task], note: "next" })
  const queue = async () => (await f.t.query(api.places.tasksAt, {
    workflow, place: { inFrontOf: "prepare" }, paginationOpts: { cursor: null, numItems: 2 },
  })).page.map((row) => row.task)
  expect(await first(manual)).toEqual({ moved: [manual], notWaiting: [] })
  expect(await queue()).toEqual([manual, normal])
  expect(await first(normal)).toEqual({ moved: [normal], notWaiting: [] })
  expect(await queue()).toEqual([normal, manual])
  expect((await f.get(normal))?.places).toEqual([{ startedBy: "arrives", place: "line:event.arrives>step.prepare" }])
  expect((await f.get(manual))?.places).toEqual([{ startedBy: "arrives", place: "line:manual>step.prepare" }])
})

test("a worker executes the destination's code from the manual queue and commits its result once", async () => {
  const definition = Workflow.make({
    name: workflow,
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { kind: "task" }, submit: { kind: "request" } },
    steps: (step) => ({
      prepare: step.code({ endStates: ["ready"], run: function* () { return { endState: "ready" as const, fields: { n: 100 } } } }),
      count: step.code({
        endStates: ["counted"],
        run: function* ({ fields }) { return { endState: "counted" as const, fields: { n: fields.n + 1 }, note: "counted once" } },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "prepare" } },
      { from: { event: "submit" }, to: { step: "count" } },
      { from: { step: "prepare", endState: "ready" }, to: { step: "count" } },
      { from: { step: "count", endState: "counted" }, to: { end: "done" } },
    ],
  })
  const f = await fixture(definition.graph)
  const task = await f.t.mutation(api.tasks.create, { workflow, fields: { n: 4 } })
  await f.move(task, "count")
  const platform: IWorkflowPlatformClient = {
    *budgets() { return Option.none() },
    *take({ worker, steps, leaseMs }) {
      return yield* Effect.promise(() => f.t.mutation(api.worker.take, { worker, steps: [...steps], leaseMs }))
    },
    *complete({ run, workflow, endState, fields, measurements, note }) {
      const id = yield* Effect.promise(() => f.t.run(async (ctx) => ctx.db.normalizeId("stepRuns", run)))
      if (id === null) return yield* Effect.die(new Error("missing run"))
      yield* Effect.promise(() => f.t.mutation(api.worker.complete, {
        run: id, workflow, endState, measurements, ...(fields === undefined ? {} : { fields }), ...(note === undefined ? {} : { note }),
      }))
    },
    *fail({ error }) { return yield* Effect.die(new Error(error)) },
    *heartbeat() { return yield* Effect.die(new Error("unexpected heartbeat")) },
    *findTasks() { return yield* Effect.die(new Error("unexpected task lookup")) },
  }
  const work = () => Effect.runPromise(pipe(
    Effect.gen(() => workOnce({ worker: "test", workflows: [definition], leaseMs: 60_000 })),
    Effect.provideService(WorkflowPlatformClient, platform),
    Effect.provideService(FileStore, {
      *read() { return yield* Effect.die(new Error("unexpected read")) },
      *write() { return yield* Effect.die(new Error("unexpected write")) },
    }),
  ))
  expect(await work()).toMatchObject({ _tag: "Ran", outcome: "completed", taken: { step: "count", task: { id: task } } })
  expect(await work()).toEqual({ _tag: "Idle" })
  expect(await f.get(task)).toMatchObject({ fields: { n: 5 }, endedAs: "done", stepRuns: [{ step: "count", status: "ended", note: "counted once" }] })
  const runs = await f.t.run((ctx) => ctx.db.query("stepRuns").collect())
  expect(runs).toHaveLength(1)
  expect(runs[0]!.takenFrom.place).toBe("line:manual>step.count")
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

test("a manual queue survives removal and restoration of the step, fewer inputs and a worker retry", async () => {
  const f = await fixture(multiplePublishInputs)
  const task = await f.create()
  await f.move(task, "publish")
  const queued = await f.state(task)
  const previous = queued.flows[0]!
  const manual = { line: "manual>step.publish", tasks: 1 }
  expect(previous.place).toBe("line:manual>step.publish")
  expect((await f.counts()).lines.filter((row) => row.tasks > 0)).toEqual([manual])
  expect((await f.counts()).ends).toContainEqual({ end: "ready", tasks: 0 })

  await f.t.mutation(api.workflows.register, { graph: {
    ...graph,
    steps: graph.steps.filter((step) => step.id !== "publish"),
    lines: graph.lines.filter(({ from, to }) => !("step" in from && from.step === "publish") && !("step" in to && to.step === "publish")),
  } })
  await f.refuse({ task, step: "review", reason: "queue is no longer" })
  expect(await f.state(task)).toEqual(queued)
  expect(await f.take("review")).toBeNull()
  expect((await f.counts()).lines.filter((row) => row.tasks > 0)).toEqual([])

  await f.t.mutation(api.workflows.register, { graph: {
    ...graph,
    steps: graph.steps.map((step) => step.id === "publish" ? { ...step, retries: { limit: 2, delayMs: 0, giveUp: "published" } } : step),
  } })
  await f.move(task, "publish")
  expect(await f.state(task)).toEqual(queued)
  expect((await f.counts()).lines.filter((row) => row.tasks > 0)).toEqual([manual])
  const first = (await f.take("publish"))!
  expect(first.task.id).toBe(task)
  await f.t.mutation(api.worker.fail, { run: first.run, error: "retry" })
  expect(await f.flows(task)).toMatchObject([{ _id: previous._id, place: previous.place, enteredAt: previous.enteredAt }])
  const retry = (await f.take("publish"))!
  expect(retry.task.id).toBe(task)
  await f.finish(retry.run, "published")
  const ended = await f.state(task)
  expect(ended.task?.endedAs).toBe("done")
  expect(ended.task?.stepRuns.map((run) => run.status)).toEqual(["failed", "ended"])
  await f.move(task, "prepare")
  const reopened = await f.state(task)
  expect(reopened.flows).toMatchObject([{ _id: previous._id, startedBy: "arrives", place: "line:manual>step.prepare" }])
  expect(reopened.task?.endedAs).toBeUndefined()
  expect(reopened.task?.stepRuns).toEqual(ended.task!.stepRuns)
  expect(reopened.notes.slice(0, -1)).toEqual(ended.notes)
  await f.move(task, "publish")
  expect((await f.get(task))?.places).toEqual([{ startedBy: "arrives", place: "end:ready" }])
  expect(await f.take("prepare")).toBeNull()
})

test("only an earlier turn of the same timer in the manual entry queue blocks a tick", async () => {
  const event = "tick"
  const f = await fixture({
    ...graph,
    events: [...graph.events, { id: event, kind: "timer", everyMs: 900_000, fields: { group: "timer" } }],
    lines: [...graph.lines, line({ from: { event }, to: { step: "prepare" } })],
  })
  const { timerGeneration: generation } = await f.t.run(async (ctx) => (await ctx.db.query("workflows").first())!)
  const tick = () => f.t.mutation(internal.events.timerTurn, { workflow, event, generation })
  const turns = () => f.t.query(api.tasks.find, { workflow, where: { group: "timer" }, limit: 10 })
  const other = await f.create()
  await f.move(other, "prepare")
  await tick()
  const task = (await turns())[0]!.taskId
  await f.move(task, "prepare")
  const waiting = await f.state(task)
  await tick()
  expect(await f.state(task)).toEqual(waiting)
  expect(await turns()).toHaveLength(1)
  expect(await f.t.query(api.events.skippedTimerTurns, { workflow })).toMatchObject([
    { event, reason: "an earlier turn still waits to be taken by prepare", skipped: 1 },
  ])
  const normal = (await f.take("prepare"))!
  expect(normal.task.id).toBe(other)
  const timer = (await f.take("prepare"))!
  expect(timer.task.id).toBe(task)
  await f.finish(normal.run, "prepared")
  await f.finish(timer.run, "prepared")
  await f.move(task, "publish")
  await f.finish((await f.take("publish"))!.run, "published")
  await f.refuse({ task, step: "prepare", reason: "timer operation" })
  await tick()
  expect(await turns()).toHaveLength(2)
  expect(await f.t.query(api.events.skippedTimerTurns, { workflow })).toEqual([])
})

test("a move cannot displace a worker or a queued or running change flow", async () => {
  const f = await fixture()
  const task = await f.create()
  await f.t.mutation(api.tasks.setFields, { task, fields: { group: "b" } })
  await f.refuse({ task, step: "review", reason: "pending" })
  const audit = (await f.take("audit"))!
  await f.active({ task, run: audit.run, current: "audit", destination: "prepare" })
  await f.finish(audit.run, "audited")
  const prepare = (await f.take("prepare"))!
  await f.t.mutation(api.workflows.register, { graph: { ...graph, name: "other" } })
  await expect(f.t.mutation(api.tasks.moveTo, { workflow: "other", task, step: "publish" })).rejects.toThrow("TaskNotFound")
  await f.active({ task, run: prepare.run, current: "prepare", destination: "publish" })
  await f.finish(prepare.run, "prepared")
  await f.move(task, "publish")
  expect((await f.get(task))?.places).toContainEqual({ startedBy: "changed", place: "end:done" })
  expect(await f.take("review")).toBeNull()
})

test.each([
  { name: "preserves a printable name exactly", current: "Révision Δ", safe: true },
  { name: "refuses terminal control characters", current: "review\u001b[31m", safe: false },
  { name: "refuses bidirectional overrides", current: "review\u202etask", safe: false },
])("the active reply $name even if the step is no longer registered", async ({ current, safe }) => {
  const f = await fixture({
    ...graph,
    events: [...graph.events, { id: "extra", kind: "request" }],
    steps: [...graph.steps, { id: current, kind: "code", endStates: ["ok"] }],
    lines: [
      ...graph.lines,
      line({ from: { event: "extra" }, to: { step: current } }),
      line({ from: { step: current, endState: "ok" }, to: { end: "done" } }),
    ],
  })
  const task = await f.t.mutation(api.tasks.create, { workflow, event: "extra", fields: {} })
  const { run } = (await f.take(current))!
  await f.t.mutation(api.workflows.register, { graph })
  if (safe) await f.active({ task, run, current, destination: "review" })
  else await f.refuse({ task, step: "review", reason: "running step cannot be identified safely" })
})

test("a delayed retry, pause, unknown step and another workflow are refused without writes", async () => {
  const f = await fixture()
  const task = await f.create()
  await f.refuse({ task, step: "missing", reason: "StepNotFound" })
  await f.t.mutation(api.workflows.register, { graph: { ...graph, name: "other" } })
  await expect(f.t.mutation(api.tasks.moveTo, { workflow: "other", task, step: "review" })).rejects.toThrow("TaskNotFound")
  await f.t.mutation(api.workflows.setPaused, { workflow, paused: true })
  await f.refuse({ task, step: "prepare", reason: "paused" })
  await f.t.mutation(api.workflows.setPaused, { workflow, paused: false })
  await f.t.mutation(api.worker.fail, { run: (await f.take("prepare"))!.run, error: "wait" })
  await f.refuse({ task, step: "review", reason: "retry delay" })
  await f.refuse({ task, step: "prepare", reason: "retry delay" })
  expect(await f.take("prepare")).toBeNull()
})

test("direct admission respects both caps, while an admitted task can change queues at capacity", async () => {
  const f = await fixture({ ...graph, inProgress: { per: "group", limit: 1 } })
  await f.t.mutation(api.workflows.setRunLimit, { workflow, limit: 2 })
  const first = await f.create()
  const second = await f.create()
  const third = await f.create("b")
  const fourth = await f.create("c")
  await f.move(first, "prepare")
  expect((await f.counts()).runLimit.inProgress).toBe(1)
  await f.refuse({ task: second, step: "prepare", reason: "in-progress limit" })
  await f.move(first, "review")
  await f.refuse({ task: second, step: "publish", reason: "in-progress limit" })
  await f.move(third, "publish")
  await f.refuse({ task: fourth, step: "prepare", reason: "in-progress limit" })
  await f.refuse({ task: fourth, step: "review", reason: "in-progress limit" })
  await f.move(first, "prepare")
  expect((await f.t.query(api.workflows.counts, { workflow })).runLimit.inProgress).toBe(2)
  const running = (await f.take("prepare"))!
  expect(running.task.id).toBe(first)
  await f.finish(running.run, "prepared")
  await f.move(first, "publish")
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
  const travelled = (await f.flows(task))[0]!.travelled
  await f.move(task, "prepare")
  expect((await f.flows(task))[0]!.travelled).toEqual(travelled)
  await f.move(task, "publish")
  await f.refuse({ task, step: "review", reason: "traversal limit" })
  expect((await f.take("publish"))?.task.id).toBe(task)
})

test.each([
  { name: "one input", definition: graph },
  { name: "multiple inputs", definition: multiplePublishInputs },
])("a sub-workflow with $name advances on a move and rolls back on invalid input", async ({ definition }) => {
  const f = await fixture({
    ...definition,
    steps: definition.steps.map<GraphStep>((step) => step.id === "publish"
      ? { ...step, kind: "workflow", workflow: { name: "child", each: "entries" }, endStates: ["ended"] }
      : step),
    lines: definition.lines.map((one) => "step" in one.from && one.from.step === "publish"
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

test("a retired arrival cannot run from a manual queue or hold up other arrivals in it", async () => {
  const f = await fixture(multiplePublishInputs)
  const retired = await f.t.mutation(api.tasks.create, { workflow, event: "submitted", fields: {} })
  await f.move(retired, "publish")
  const waiting = await f.state(retired)
  await f.t.mutation(api.workflows.register, { graph: {
    ...multiplePublishInputs,
    events: multiplePublishInputs.events.filter((event) => event.id !== "submitted"),
    lines: multiplePublishInputs.lines.filter(({ from }) => !("event" in from && from.event === "submitted")),
  } })
  await f.refuse({ task: retired, step: "review", reason: "arrival flow" })
  expect(await f.t.mutation(api.worker.oldestTakeable, { steps: [{ workflow, step: "publish" }] })).toBeNull()
  await f.t.mutation(api.workflows.setRunLimit, { workflow, limit: 1 })
  const current = await f.create()
  await f.move(current, "publish")
  const taken = (await f.take("publish"))!
  expect(taken.task.id).toBe(current)
  await f.finish(taken.run, "published")
  expect(await f.take("publish")).toBeNull()
  expect(await f.state(retired)).toEqual(waiting)
  await f.t.mutation(api.workflows.register, { graph: multiplePublishInputs })
  expect((await f.take("publish"))?.task.id).toBe(retired)
})
