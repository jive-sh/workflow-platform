import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, type WorkflowGraph } from "../src/graph"
import { api } from "./_generated/api"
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
    await t.mutation(api.workflows.register, { graph: renamed })
    await create()
    const next = await take("respond")
    await t.mutation(api.worker.complete, { workflow, run: next!.run, endState: "replied" })
  })
}
