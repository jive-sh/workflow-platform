import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { lineIdOf, type WorkflowGraph } from "../src/graph"
import { api } from "./_generated/api"
import type { Id } from "./_generated/dataModel"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)
const workflow = "review"
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrives", kind: "task" }],
  steps: [
    { id: "prepare", kind: "code", endStates: ["prepared"] },
    { id: "check", kind: "code", endStates: ["done"] },
  ],
  endStates: ["done"],
  lines: ([
    { from: { event: "arrives" }, to: { step: "prepare" } },
    { from: { step: "prepare", endState: "prepared" }, to: { step: "check" } },
    { from: { step: "check", endState: "done" }, to: { end: "done" } },
  ] as const).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 4 },
}

function fixture() {
  const backend = convexTest(schema, modules)
  return {
    register: (definition: WorkflowGraph) => backend.mutation(api.workflows.register, { graph: definition }),
    set: (limit: number | null) => backend.mutation(api.workflows.setRunLimit, { workflow, limit }),
    create: (group: string) => backend.mutation(api.tasks.create, { workflow, fields: { group } }),
    take: (step: string) => backend.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step }], leaseMs: 60_000 }),
    finish: (run: Id<"stepRuns">, endState: string) =>
      backend.mutation(api.worker.complete, { workflow, run, endState }),
    state: async () => (await backend.query(api.workflows.counts, { workflow })).runLimit,
  }
}

test("an owner override survives registration and lowering it admits no new tasks while existing work continues", async () => {
  const f = fixture()
  const definition = { ...graph, inProgress: { limit: 2 } }
  await f.register(definition)
  await f.create("a")
  await f.create("b")
  const first = (await f.take("prepare"))!
  const second = (await f.take("prepare"))!
  await f.set(1)
  await f.register(definition)
  await f.create("c")
  expect(await f.state()).toEqual({ inProgress: 2, limit: 1, overridden: true, per: null })
  expect(await f.take("prepare")).toBeNull()
  await f.finish(first.run, "prepared")
  expect((await f.state()).inProgress).toBe(2)
  await f.finish((await f.take("check"))!.run, "done")
  expect(await f.take("prepare")).toBeNull()
  await f.finish(second.run, "prepared")
  await f.finish((await f.take("check"))!.run, "done")
  expect((await f.take("prepare"))?.task.fields).toEqual({ group: "c" })
  await f.set(null)
  expect(await f.state()).toEqual({ inProgress: 1, limit: 2, overridden: false, per: null })
  await expect(f.set(0)).rejects.toThrow("whole number")
})

test("a workflow-wide override and a per-field definition cap both apply", async () => {
  const f = fixture()
  await f.register({ ...graph, inProgress: { limit: 1, per: "group" } })
  await f.set(2)
  await f.create("a")
  await f.create("a")
  await f.create("b")
  await f.create("c")
  expect((await f.take("prepare"))?.task.fields).toEqual({ group: "a" })
  expect((await f.take("prepare"))?.task.fields).toEqual({ group: "b" })
  expect(await f.take("prepare")).toBeNull()
  expect(await f.state()).toEqual({ inProgress: 2, limit: 2, overridden: true, per: { field: "group", limit: 1 } })
  await f.set(null)
  expect((await f.take("prepare"))?.task.fields).toEqual({ group: "c" })
  expect(await f.take("prepare")).toBeNull()
})
