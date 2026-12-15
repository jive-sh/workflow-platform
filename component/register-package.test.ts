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

test("retained IDs page across graph replacements without exposing fields or another workflow's tasks", async () => {
  const t = convexTest(schema, modules)
  const workflow = graph.name
  const page = (cursor: string | null) => t.query(api.tasks.ids, { workflow, paginationOpts: { numItems: 2, cursor } })
  await t.mutation(api.workflows.register, { graph })
  expect(await page(null)).toMatchObject({ page: [], isDone: true })
  const retained = await t.mutation(api.tasks.create, { workflow, fields: { private: "old" } })
  await t.mutation(api.workflows.register, { graph: { ...graph, name: "other" } })
  await t.mutation(api.tasks.create, { workflow: "other", fields: {} })

  // The first task stays queued on the original event's line, which counts can no longer see.
  const entry = { from: { event: "submitted" }, to: { step: "reply" } }
  await t.mutation(api.workflows.register, { graph: {
    ...graph,
    events: [{ id: "submitted", kind: "task" }],
    lines: [{ ...entry, id: lineIdOf(entry) }, graph.lines[1]!],
  } })
  expect((await t.query(api.workflows.counts, { workflow })).lines.map((line) => line.tasks)).toEqual([0, 0])
  const second = await t.mutation(api.tasks.create, { workflow, fields: {} })
  const third = await t.mutation(api.tasks.create, { workflow, fields: {} })
  const first = await page(null)
  expect(first).toMatchObject({ page: [retained, second], isDone: false })
  expect(await page(first.continueCursor)).toMatchObject({ page: [third], isDone: true })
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
