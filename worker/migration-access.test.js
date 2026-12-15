// The organization ships TypeScript sources with its own compiler settings. Exercise the published route at runtime.
import { expect, test } from "bun:test"
import { defineSchema } from "convex/server"
import { defineTestApp } from "convex-test"
import { workerFunctions } from "jive-abstract-organization/app/worker-access/functions.js"
import { taskMigration } from "../src/migration"
import { computeLauncherTables } from "../src/compute/tables"
import schema from "../component/schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir + "/../component")]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`../component/${path}`)]),
)
const app = defineTestApp({
  schema: defineSchema(computeLauncherTables),
  components: { review: { register: (t, name) => t.registerComponent(name, schema, modules) } },
})
const component = app.components.review
const workflow = "review"
const workers = workerFunctions({
  organization: "fixture", module: "workers",
  workflows: {
    take: component.worker.take, complete: component.worker.complete, fail: component.worker.fail,
    heartbeat: component.worker.heartbeat, findTasks: component.tasks.find, budgets: component.workflows.counts,
    createTask: component.tasks.create, workflow: component.workflows.get, task: component.tasks.get,
  },
})

test("a live compute identity can call workers.take for its workflow but cannot migrate", async () => {
  const previous = process.env.CONVEX_SITE_URL
  const issuer = "https://fixture.example"
  process.env.CONVEX_SITE_URL = issuer
  try {
    const owner = { workflow }
    const migrate = taskMigration(component, owner)
    const deployment = app.defineModules({ workers, migration: { migrate } })
    const t = deployment.createTest()
    await t.mutation(component.workflows.register, { paused: true, graph: {
      name: workflow, events: [{ id: "arrive", kind: "task" }], endStates: ["done"], steps: [],
      lines: [{ id: "event.arrive>end.done", from: { event: "arrive" }, to: { end: "done" } }],
      budgets: { agents: 0, cpu: 1 },
    } })
    Object.assign(owner, await t.query(component.tasks.migrationOwner, { workflow }))
    const worker = t.withIdentity({
      issuer, subject: "compute:one", device: "compute:one", deviceName: "one",
      organization: "fixture", purpose: "work", workflows: [workflow],
    })
    const attempt = (name) => worker.mutation(deployment.api.workers.take, { steps: [{ workflow: name, step: "check" }], leaseMs: 60000 })
    await expect(attempt(workflow)).rejects.toThrow("token")
    // Model an unexpired legacy launch scoped to one workflow. The paused workflow offers no work.
    await t.run((ctx) => ctx.db.insert("computeLaunches", {
      worker: "one", workflow, holder: `workflow:${workflow}`, resource: "machines", connection: "owned",
      state: "running", startedAt: Date.now(), deadline: Date.now() + 60000,
    }))
    expect(await attempt(workflow)).toBeNull()
    await expect(attempt("other")).rejects.toThrow("token")
    const input = { workflow, sourceId: "1", fields: {}, startedBy: "arrive", at: { end: "done" }, enteredAt: 10, notes: [] }
    expect(migrate.isInternal).toBe(true)
    await expect(worker.mutation(deployment.internal.migration.migrate, input)).rejects.toThrow("deployment")
    expect(await t.query(component.tasks.find, { workflow, limit: 1 })).toEqual([])
    expect(await t.mutation(deployment.internal.migration.migrate, input)).toBeString()
  } finally {
    if (previous === undefined) delete process.env.CONVEX_SITE_URL
    else process.env.CONVEX_SITE_URL = previous
  }
})
