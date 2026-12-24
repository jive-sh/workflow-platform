import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, type WorkflowGraph } from "../src/graph"
import { api, internal } from "./_generated/api"
import schema from "./schema"

/** The component's own modules, the way Convex loads them, so the test runs the real `register` and `get`. */
const modules: Record<string, () => Promise<any>> = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)

const graph: WorkflowGraph = {
  name: "answer",
  endStates: ["answered"],
  events: [{ id: "arrives", kind: "task" }],
  steps: [{ id: "reply", kind: "agent", endStates: ["replied"] }],
  lines: [
    { id: lineIdOf({ from: { event: "arrives" }, to: { step: "reply" } }), from: { event: "arrives" }, to: { step: "reply" } },
    { id: lineIdOf({ from: { step: "reply", endState: "replied" }, to: { end: "answered" } }), from: { step: "reply", endState: "replied" }, to: { end: "answered" } },
  ],
  budgets: { agents: 1, cpu: 1 },
}

const answering = { name: "jive-agentic-workflow-answer", version: "0.1.0", repository: "https://github.com/jive-sh/jive-agentic-workflow-answer" }

test("naming the input and outcome keeps queued work, and a worker must return the stable outcome ID", async () => {
  const t = convexTest(schema, modules)
  const workflow = graph.name
  await t.mutation(api.workflows.register, { graph })
  const task = await t.mutation(api.tasks.create, { workflow, fields: {} })
  const before = (await t.query(api.tasks.get, { task }))?.places
  expect(before).toEqual([{ startedBy: "arrives", place: "line:event.arrives>step.reply" }])
  await t.mutation(api.workflows.register, {
    graph: { ...graph, lines: graph.lines.map(line => ({ ...line, guard: "event" in line.from ? "On message" : "Reply sent" })) },
  })
  expect((await t.query(api.tasks.get, { task }))?.places).toEqual(before)
  const taken = await t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step: "reply" }], leaseMs: 60_000 })
  const run = taken!.run
  await expect(t.mutation(api.worker.complete, { workflow, run, endState: "Reply sent" })).rejects.toThrow("has no end state Reply sent")
  await t.mutation(api.worker.complete, { workflow, run, endState: "replied" })
  expect((await t.query(api.tasks.get, { task }))?.places).toEqual([{ startedBy: "arrives", place: "end:answered" }])
})

test("a legacy run can finish after a model group upgrade while the next task requires its bound model", async () => {
  const t = convexTest(schema, modules)
  const workflow = graph.name
  const selected = { resource: "writer", model: "writer-model", connector: "Studio" }
  const take = (modelChoice?: typeof selected) => t.mutation(api.worker.take, {
    worker: "test", leaseMs: 60_000, steps: [{ workflow, step: "reply", ...(modelChoice && { modelChoice }) }],
  })
  await t.mutation(api.workflows.register, { graph, package: answering })
  const first = await t.mutation(api.tasks.create, { workflow, fields: {} })
  const existing = await take()
  expect(existing?.task.id).toBe(first)
  const waiting = await t.mutation(api.tasks.create, { workflow, fields: {} })
  const places = (await t.query(api.tasks.get, { task: waiting }))?.places
  const grouped: WorkflowGraph = {
    ...graph,
    resources: { writer: { provider: "agentic", type: "generative-inference", permissions: ["generate"] } },
    modelGroups: { writing: { kind: "agent", choices: [{ resource: selected.resource, model: selected.model }] } },
    steps: [{ ...graph.steps[0]!, modelGroup: "writing", access: { services: ["AgentRunner"], resources: ["writer"] } }],
  }
  await t.mutation(api.workflows.register, { graph: grouped, package: { ...answering, version: "0.2.0" } })
  await t.mutation(api.worker.complete, { workflow, run: existing!.run, endState: "replied" })
  expect((await t.query(api.tasks.get, { task: first }))?.stepRuns[0]?.modelChoice).toBeUndefined()
  expect(await take()).toBeNull()
  expect((await t.query(api.tasks.get, { task: waiting }))?.places).toEqual(places)
  const next = await take(selected)
  expect(next?.task.id).toBe(waiting)
  expect(next?.modelChoice).toEqual(selected)
  await t.mutation(api.worker.complete, { workflow, run: next!.run, endState: "replied" })
  await t.mutation(api.workflows.register, { graph, package: answering })
  expect((await t.query(api.tasks.get, { task: waiting }))?.stepRuns[0]?.modelChoice).toEqual(selected)
  const restored = await t.mutation(api.tasks.create, { workflow, fields: {} })
  expect((await take())?.task.id).toBe(restored)
})

test("registering a workflow records the package it comes from, and get returns it", async () => {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph, package: answering })
  expect((await t.query(api.workflows.get, { workflow: "answer" }))?.package).toEqual(answering)
})

test("registering it again from a new version of its package records the new version", async () => {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph, package: answering })
  await t.mutation(api.workflows.register, { graph, package: { ...answering, version: "0.2.0" } })
  expect((await t.query(api.workflows.get, { workflow: "answer" }))?.package).toEqual({ ...answering, version: "0.2.0" })
})

test("a package whose build found no repository is recorded without one", async () => {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph, package: { name: answering.name, version: answering.version } })
  expect((await t.query(api.workflows.get, { workflow: "answer" }))?.package).toEqual({ name: answering.name, version: answering.version })
})

test("a registration naming no package leaves the workflow with none, never the one an earlier registration named", async () => {
  const t = convexTest(schema, modules)
  await t.mutation(api.workflows.register, { graph, package: answering })
  await t.mutation(api.workflows.register, { graph })
  const registered = await t.query(api.workflows.get, { workflow: "answer" })
  expect(registered).not.toBeNull()
  expect(registered?.package).toBeUndefined()
})

const renamed: WorkflowGraph = {
  ...graph,
  steps: [{ ...graph.steps[0]!, id: "respond" }],
  lines: ([
    { from: { event: "arrives" }, to: { step: "respond" } },
    { from: { step: "respond", endState: "replied" }, to: { end: "answered" } },
  ] as const).map(line => ({ ...line, id: lineIdOf(line) })),
}

for (const phase of ["queued", "running"] as const) {
  test(`a step rename refuses ${phase} work and the worker can finish and reuse its slot`, async () => {
    const t = convexTest(schema, modules)
    const workflow = graph.name
    const take = (step: string) => t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step }], leaseMs: 60_000 })
    const create = () => t.mutation(api.tasks.create, { workflow, fields: {} })
    await t.mutation(api.workflows.register, { graph, package: answering })
    await create()
    const running = phase === "running" ? await take("reply") : null
    if (phase === "running") expect(running).not.toBeNull()
    await expect(t.mutation(api.workflows.register, { graph: renamed })).rejects.toThrow("reply")
    expect((await t.query(api.workflows.get, { workflow }))?.package).toEqual(answering)
    const first = running ?? await take("reply")
    await t.mutation(api.worker.complete, { workflow, run: first!.run, endState: "replied" })
    expect((await t.query(api.workflows.counts, { workflow })).budgets.agents).toEqual({ inUse: 0, limit: 1 })
    await t.mutation(api.workflows.register, { graph: renamed })
    await create()
    const next = await take("respond")
    await t.mutation(api.worker.complete, { workflow, run: next!.run, endState: "replied" })
  })
}

test("review settings must match the graph and decisions expire with the corresponding run", async () => {
  const t = convexTest(schema, modules)
  const workflow = graph.name
  const review = { step: "reply", approval: "replied", rejection: "declined", revision: "again", failure: "failed" }
  const outcomes = ["replied", "declined", "again", "failed"]
  const definition: WorkflowGraph = {
    ...graph,
    steps: [{ id: "reply", kind: "agent", endStates: outcomes }],
    lines: [graph.lines[0]!, ...outcomes.map(endState => {
      const line = { from: { step: "reply", endState }, to: { end: "answered" } }
      return { ...line, id: lineIdOf(line) }
    })],
  }
  await expect(t.mutation(api.workflows.register, { graph: definition, review: { ...review, revision: "replied" } }))
    .rejects.toThrow("four configured outcomes")
  await t.mutation(api.workflows.register, { graph: definition, review })
  await t.mutation(api.tasks.create, { workflow, fields: {} })
  const taken = await t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step: "reply" }], leaseMs: 60_000 })
  const run = taken!.run
  await expect(t.mutation(api.workflows.register, { graph })).rejects.toThrow("running work")
  await t.mutation(api.worker.complete, { workflow, run, endState: "declined" })
  const decisions = () => t.run(ctx => ctx.db.query("reviews").collect())
  expect(await decisions()).toMatchObject([{ run, state: { kind: "rejection" } }])
  await t.mutation(api.workflows.register, { graph: definition })
  expect(await decisions()).toHaveLength(1)
  await t.mutation(internal.retention.deleteRuns, { runs: [run], before: Number.MAX_SAFE_INTEGER })
  expect(await decisions()).toEqual([])
})

test("a retained worker can retry after inserting a predecessor, without repeating that predecessor", async () => {
  const t = convexTest(schema, modules)
  const workflow = graph.name
  await t.mutation(api.workflows.register, { graph })
  const task = await t.mutation(api.tasks.create, { workflow, fields: {} })
  const taken = await t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step: "reply" }], leaseMs: 60_000 })
  const replacement: WorkflowGraph = {
    ...graph,
    steps: [...graph.steps, { id: "prepare", kind: "code", endStates: ["ready"] }],
    lines: ([
      { from: { event: "arrives" }, to: { step: "prepare" } },
      { from: { step: "prepare", endState: "ready" }, to: { step: "reply" } },
      { from: { step: "reply", endState: "replied" }, to: { end: "answered" } },
    ] as const).map(line => ({ ...line, id: lineIdOf(line) })),
  }
  await t.mutation(api.workflows.register, { graph: replacement })
  await t.mutation(api.worker.fail, { run: taken!.run, error: "retry" })
  expect((await t.query(api.tasks.get, { task }))?.places).toEqual([{ startedBy: "arrives", place: `line:${replacement.lines[1]!.id}` }])
  await expect(t.mutation(api.workflows.register, { graph })).rejects.toThrow("queued work")
})
