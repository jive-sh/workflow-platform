import { afterEach, beforeEach, expect, test } from "bun:test"
import { componentsGeneric, defineSchema, makeFunctionReference, actionGeneric, mutationGeneric } from "convex/server"
import { v } from "convex/values"
import { convexTest } from "convex-test"
import { Schema } from "effect"
import {
  computeLauncherFunctions, computeLauncherTables, computeTakeAllowed, problemsOf, TaskSchema, Workflow, MACHINE_BATCH, type MachineSpec,
} from "../src"
import type { LauncherComponent, Requirement } from "../src/compute/bindings"
import { computeStepsOf } from "../worker/compute-worker"
import type { ComponentApi } from "./_generated/component"
import { api } from "./_generated/api"
import schema from "./schema"

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(`./${path}`)]),
)
const workflow = "reports"
const workerScopedPool = "jive-compute-test"
const machine = {
  command: ["bun", "run-worker.ts"], image: "fixture/worker:1", cpus: 2, memoryGib: 4, timeoutSeconds: 600,
  network: { kind: "addresses", addresses: ["192.0.2.1"], ports: [443] },
  filesystems: [
    { filesystem: "data", path: "/data" },
    { filesystem: "data", path: "/read", readOnly: true },
    { filesystem: "data", path: "/write", readOnly: false },
  ],
} as const satisfies MachineSpec
const run = function* () { return { endState: "done" as const } }
const definition = Workflow.make({
  name: workflow,
  task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
  endStates: ["done"],
  budgets: { cpu: 3, agents: 1 },
  resources: { machines: { provider: "compute", type: "worker" }, data: { provider: "compute", type: "filesystem", permissions: ["mount"] } },
  events: { arrive: { kind: "task" }, other: { kind: "request" }, send: { kind: "request" } },
  steps: (step) => ({
    render: step.code({ machine: { ...machine, most: 1 }, access: { resources: ["machines", "data"] }, endStates: ["done"], run }),
    publish: step.code({ machine: { ...machine, module: "custom/workflows", most: 1, filesystems: [] }, access: { resources: ["machines"] }, endStates: ["done"], run }),
    legacy: step.code({ access: { resources: ["machines"] }, endStates: ["done"], run }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "render" } },
    { from: { event: "send" }, to: { step: "publish" } },
    { from: { step: "publish", endState: "done" }, to: { end: "done" } },
    { from: { event: "other" }, to: { step: "legacy" } },
    { from: { step: "render", endState: "done" }, to: { end: "done" } },
    { from: { step: "legacy", endState: "done" }, to: { end: "done" } },
  ],
})
const previous = process.env["CONVEX_CLOUD_URL"]
beforeEach(() => { process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud" })
afterEach(() => {
  if (previous === undefined) delete process.env["CONVEX_CLOUD_URL"]
  else process.env["CONVEX_CLOUD_URL"] = previous
})

async function fixture(options: {
  otherConnection?: boolean; workerPool?: string; filesystemPool?: string; most?: number; brokenFirst?: boolean
} = {}) {
  const components: Record<string, object> = componentsGeneric()
  // Keep the library's src-only references assignable from the actual generated component.
  const component = (components[workflow] as ComponentApi) satisfies LauncherComponent
  const installed = { ...definition, graph: {
    ...definition.graph,
    steps: definition.graph.steps.map((step) => step.machine && options.most !== undefined
      ? { ...step, machine: { ...step.machine, most: options.most } } : step),
  } }
  const broken = { ...installed, name: "broken", graph: { ...installed.graph, name: "broken" } }
  const reconciled: Array<{ workflow: string; connection: string }> = []
  let attempts = 0
  const created: Array<{ connection: string; caller: { holder: string; organization: string }; spec: MachineSpec & { name: string; pool: string; environment: Record<string, string> } }> = []
  const grants: Array<{ instance: string; resourceType: string; permission: string }> = []
  const inspected: string[] = []
  const removed: string[] = []
  const signed: Array<{ worker: string; workflow: string; expiresAt: number }> = []
  const result = { state: "running", exitCode: null as number | null, refuseRemoval: false, refuseCreation: false }
  const connection = "computeDigitalOcean:fixture"
  const bound = { resourceType: "filesystem", instance: `${options.filesystemPool ?? workerScopedPool}/data`, permission: "mount" }
  const requirementsFor = async (): Promise<Requirement[]> => [
    { name: "machines", status: "bound", binding: { provider: "compute", type: "worker", connection, instance: options.workerPool ?? workerScopedPool } },
    { name: "data", status: "bound", binding: { provider: "compute", type: "filesystem", connection: options.otherConnection ? "computeDigitalOcean:elsewhere" : connection, instance: bound.instance } },
  ]
  const launcher = computeLauncherFunctions({
    module: "launcher", organization: "org", mount: "computeDigitalOcean", workerModule: "workers",
    workflows: options.brokenFirst ? [broken, installed] : [installed], components, workerScopedPool,
    inventory: { connections: async () => [{ connection }] },
    resources: {
      requirementsFor,
      reconcileGrants: async (_, args) => { reconciled.push(args) },
      grantsOn: async () => [bound],
    },
    readSpendingLimit: async () => ({ holds: false }),
    workflowHolder: (name) => {
      if (name === "broken") { attempts++; throw new Error("fixture claim and refresh unavailable") }
      return `workflow:${name}`
    },
    organizationIssuer: () => "https://fixture.convex.site",
    signingKey: () => "synthetic",
    signWorkerToken: async ({ worker, workflow, expiresAt }) => { signed.push({ worker, workflow, expiresAt }); return "synthetic-token" },
  })
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => launcher,
  })
  t.registerComponent(workflow, schema, modules)
  const lookup = { caller: v.any(), connection: v.string(), id: v.string() }
  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./connection.ts": async () => ({
      allow: mutationGeneric({
        args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) },
        handler: (_, args) => { grants.splice(0, grants.length, ...args.grants); return null },
      }),
    }),
    "./workers.ts": async () => ({
      create: actionGeneric({
        args: { caller: v.any(), connection: v.string(), spec: v.any() },
        handler: (_, args) => {
          created.push(args)
          return result.refuseCreation ? { status: "refused", reason: "unavailable" } : { status: "ready", resource: { state: "starting" } }
        },
      }),
      get: actionGeneric({ args: lookup, handler: (_, { id }) => {
        inspected.push(id)
        return { status: "found", resource: { state: result.state, exitCode: result.exitCode } }
      } }),
      remove: actionGeneric({ args: lookup, handler: (_, { id }) => {
        removed.push(id)
        return result.refuseRemoval ? { status: "refused", reason: "retry" } : { status: "removed" }
      } }),
    }),
  })
  await t.mutation(component.workflows.register, { graph: installed.graph, package: { name: "reports", version: "1.0.0" } })
  const launch = () => t.action(makeFunctionReference<"action">("launcher:launch"), {})
  const finish = () => t.finishAllScheduledFunctions(() => {})
  return {
    t, created, signed, grants, removed, inspected, result, component, launch, finish, installed, bound, reconciled,
    failedAttempts: () => attempts,
    // The organization supplies the authenticated device. The step list comes from the request.
    take: (device: string, step: string) => t.run(async (ctx) => {
      const steps = [{ workflow, step }]
      if (!await computeTakeAllowed({
        db: ctx.db, device, steps, workerScopedPool, definition: installed,
        registered: await ctx.runQuery(component.workflows.get, { workflow }), requirements: await requirementsFor(),
      })) return null
      return ctx.runMutation(component.worker.take, { worker: device, steps, leaseMs: 60_000 })
    }),
    turn: async () => { await launch(); await finish() },
    rows: () => t.run((ctx) => ctx.db.query("computeLaunches").collect()),
    enqueue: (event = "arrive") => t.mutation(component.tasks.create, { workflow, event, fields: { group: "a" } }),
  }
}

test("overlapping turns reserve once, resolve mounts, sign for the exact claim and drain only after completion", async () => {
  const f = await fixture()
  await f.enqueue()
  await Promise.all([f.launch(), f.launch()])
  await f.finish()
  expect(f.created).toHaveLength(1)
  const row = (await f.rows())[0]!
  expect(f.signed).toEqual([{ worker: row.worker, workflow, expiresAt: row.deadline }])
  expect(row.deadline - row.startedAt).toBe(600000)
  expect(f.created[0]).toMatchObject({
    connection: "fixture", caller: { holder: "workflow:reports", organization: "org" },
    spec: { ...machine, pool: workerScopedPool, name: row.worker.slice(workerScopedPool.length + 1),
      filesystems: machine.filesystems.map((one) => ({ ...one, filesystem: `${workerScopedPool}/data` })),
      environment: { JIVE_WORKER_ID: row.worker, JIVE_WORKER_TOKEN: "synthetic-token", JIVE_COMPUTE_STEP: "render", JIVE_WORKFLOW: workflow } },
  })
  expect(f.created[0]!.spec.filesystems[0]).not.toHaveProperty("readOnly")
  expect(f.grants).toEqual([
    { instance: workerScopedPool, resourceType: "worker", permission: "run" },
    { instance: row.worker, resourceType: "worker", permission: "run" },
    { instance: `${workerScopedPool}/data`, resourceType: "filesystem", permission: "mount" },
  ])
  expect(f.created[0]!.spec).not.toHaveProperty("most")
  expect(f.created[0]!.spec.environment["JIVE_WORKFLOW_MODULE"]).toBe("reports/workflows")
  await f.enqueue("send")
  expect(await f.take(`compute:${row.worker}`, "publish")).toBeNull()
  const taken = await f.take(`compute:${row.worker}`, "render")
  await f.turn()
  expect(f.removed).toEqual([])
  await f.t.mutation(f.component.worker.complete, { run: taken!.run, workflow, endState: "done" })
  f.result.refuseRemoval = true
  await f.turn()
  expect((await f.rows())[0]).toMatchObject({ draining: true, state: "running" })
  f.result.refuseRemoval = false
  await f.turn()
  expect(f.removed).toEqual([row.worker, row.worker])
  expect((await f.rows())[0]).toMatchObject({ state: "ended", result: "removed" })
})

test("a legacy launch counts across cutover, preserves its result through removal retries, then releases capacity", async () => {
  const f = await fixture()
  await f.enqueue("other")
  const legacy = { worker: `${workerScopedPool}/old`, connection: "fixture", holder: "workflow:reports", workflow, resource: "machines", state: "running" as const, startedAt: Date.now(), deadline: Date.now() + 60_000 }
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", legacy))
  const device = `compute:${legacy.worker}`
  const run = await f.t.mutation(f.component.worker.take, { worker: device, steps: [{ workflow, step: "legacy" }], leaseMs: 60_000 })
  await f.enqueue()
  expect(await f.take(device, "render")).toBeNull()
  await f.turn()
  expect(f.created).toHaveLength(0)
  expect((await f.rows())[0]).toMatchObject(legacy)
  expect((await f.rows())[0]!.draining).toBeUndefined()
  await f.t.mutation(f.component.worker.heartbeat, { run: run!.run, leaseMs: 60_000 })
  await f.t.mutation(f.component.worker.complete, { workflow, run: run!.run, endState: "done" })
  Object.assign(f.result, { state: "failed", exitCode: 7, refuseRemoval: true })
  await f.turn()
  expect((await f.rows())[0]).toMatchObject({ draining: true, result: "failed", exitCode: 7 })
  Object.assign(f.result, { state: "running", exitCode: null, refuseRemoval: false })
  await f.turn()
  await f.turn()
  expect((await f.rows())[0]).toMatchObject({ state: "ended", result: "failed", exitCode: 7 })
  expect(f.created).toHaveLength(1)
  expect(f.created[0]!.spec.environment["JIVE_COMPUTE_STEP"]).toBe("render")
})

test("a cross-connection mount fails closed and leaves the task queued", async () => {
  const f = await fixture({ otherConnection: true })
  await f.enqueue()
  await f.turn()
  expect(f.created).toEqual([])
  expect(f.signed).toEqual([])
  expect((await f.t.query(f.component.workflows.counts, { workflow })).lines[0]?.tasks).toBe(1)
})

test("pause, a shared run limit, a refusal and retry retain the original queue", async () => {
  const f = await fixture()
  await f.enqueue()
  await f.enqueue("send")
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true })
  await f.turn()
  expect(f.created).toEqual([])
  await f.t.mutation(f.component.workflows.setRunLimit, { workflow, limit: 1 })
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: false })
  f.result.refuseCreation = true
  await f.turn()
  expect((await f.rows())[0]).toMatchObject({ state: "ended", result: "not started: unavailable" })
  f.result.refuseCreation = false
  await f.turn()
  await f.turn()
  expect(f.created).toHaveLength(2)
  expect(f.created[1]!.spec.environment["JIVE_COMPUTE_STEP"]).toBe("render")
})

test("a worker can offer only its step and a mount needs explicit access and permission", () => {
  expect(computeStepsOf({ workflow: definition, resource: "machines", step: "render" })).toEqual([{ workflow, step: "render" }])
  expect(computeStepsOf({ workflow: definition, resource: "machines" })).toEqual([{ workflow, step: "legacy" }])
  for (const graph of [
    { ...definition.graph, steps: definition.graph.steps.map((step) => ({ ...step, access: { services: [], resources: ["machines"] } })) },
    { ...definition.graph, resources: { ...definition.graph.resources, data: { provider: "compute", type: "filesystem", permissions: ["administer"] } } },
  ]) expect(problemsOf(graph).join(" ")).toContain("mount access")
})

test("undeclared machine specs never launch and a managed worker can still take the task", async () => {
  const f = await fixture()
  await f.enqueue("other")
  await f.turn()
  expect(f.created).toEqual([])
  expect(await f.t.mutation(f.component.worker.take, { worker: "managed", steps: [{ workflow, step: "legacy" }], leaseMs: 60_000 })).not.toBeNull()
})

test("explicit module overrides registration without leaking launcher options to the provider", async () => {
  const f = await fixture()
  await f.enqueue("send")
  await f.turn()
  expect(f.created[0]!.spec).not.toHaveProperty("module")
  expect(f.created[0]!.spec).toMatchObject({ filesystems: [], environment: { JIVE_WORKFLOW_MODULE: "custom/workflows", JIVE_COMPUTE_STEP: "publish" } })
})

test("pending machines reserve only their own waiting tasks across steps, budgets and retry delays", async () => {
  const t = convexTest(schema, modules)
  const graph = {
    ...definition.graph,
    steps: definition.graph.steps.map((step) => step.machine ? { ...step, machine: { ...step.machine, most: 5 } } : step),
    inProgress: { per: "group", limit: 1 },
  }
  await t.mutation(api.workflows.register, { graph })
  const available = [{ resource: "machines", most: 5, steps: ["render", "publish"] }]
  const live = [{ step: "render", resource: "machines", worker: `${workerScopedPool}/one` }]
  const demand = () => t.mutation(api.worker.machineDemand, { workflow, available, live })
  await t.mutation(api.tasks.create, { workflow, fields: { group: "a" } })
  await t.mutation(api.tasks.create, { workflow, fields: { group: "a" }, event: "send" })
  expect((await demand()).start).toEqual([])
  await t.mutation(api.tasks.create, { workflow, fields: { group: "b" }, event: "send" })
  expect((await demand()).start).toEqual(["publish"])
  await t.mutation(api.workflows.setRunLimit, { workflow, limit: 1 })
  expect((await demand()).start).toEqual([])
  await t.mutation(api.workflows.setRunLimit, { workflow, limit: null })
  await t.mutation(api.workflows.setBudgets, { workflow, budgets: { cpu: 1, agents: 5 } })
  expect((await demand()).start).toEqual([])
  await t.mutation(api.workflows.setBudgets, { workflow, budgets: { cpu: 3, agents: 0 } })
  const last = await t.run((ctx) => ctx.db.query("flows").order("desc").first())
  await t.run((ctx) => ctx.db.patch(last!._id, { notBefore: Date.now() + 60_000 }))
  expect((await demand()).start).toEqual([])
})

test("ended and expired rows cannot authorize a new take, and historical records stay untouched", async () => {
  const f = await fixture()
  const old = {
    workflow, resource: "machines", step: "render", connection: "fixture", holder: "workflow:reports",
    state: "ended" as const, worker: `${workerScopedPool}/old`, startedAt: 1, deadline: Date.now() + 60_000, endedAt: 2, result: "succeeded",
  }
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", old))
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", {
    workflow, resource: "machines", step: "render", worker: `${workerScopedPool}/expired`, holder: old.holder, connection: old.connection,
    state: "running", startedAt: 1, deadline: 2,
  }))
  await f.enqueue()
  expect(await f.take(`compute:${workerScopedPool}/old`, "render")).toBeNull()
  expect(await f.take(`compute:${workerScopedPool}/expired`, "render")).toBeNull()
  await f.turn()
  expect(f.removed).toEqual([`${workerScopedPool}/expired`])
  expect((await f.rows())[0]).toMatchObject(old)
  expect(f.created).toEqual([])
})

test.each([
  { name: "worker", workerPool: "jive-compute-test-other" },
  { name: "filesystem", filesystemPool: "jive-compute-test-other" },
])("a foreign $name binding cannot authorize a scoped start", async (options) => {
  const f = await fixture(options)
  await f.enqueue()
  await f.turn()
  expect(f.created).toEqual([])
  expect(f.grants).toEqual([])
  expect(f.signed).toEqual([])
})

test("scope excludes foreign rows from actions and grants without dropping their history", async () => {
  const f = await fixture()
  const foreign = {
    worker: "jive-compute-test-other/existing", workflow, resource: "machines", step: "render",
    connection: "fixture", holder: "workflow:reports", state: "running" as const, startedAt: 1, deadline: Date.now() + 60_000,
  }
  const id = await f.t.run((ctx) => ctx.db.insert("computeLaunches", foreign))
  await f.enqueue()
  expect(await f.take(`compute:${foreign.worker}`, "render")).toBeNull()
  await f.turn()
  expect(f.inspected).toEqual([])
  expect(f.removed).toEqual([])
  expect(f.created).toEqual([])
  expect(f.grants).toEqual([])
  expect((await f.rows())[0]).toMatchObject(foreign)
  const check = makeFunctionReference<"action">("launcher:check")
  expect(await f.t.action(check, { pool: "jive-compute-test-other" })).toMatchObject({ status: "refused" })
  const read = makeFunctionReference<"action">("launcher:worker")
  expect(await f.t.action(read, { worker: foreign.worker })).toMatchObject({ status: "refused" })
  await f.t.run((ctx) => ctx.db.patch(id, { state: "ended", endedAt: Date.now() }))
  await f.turn()
  expect(f.created).toHaveLength(1)
  expect(f.grants.map((grant) => grant.instance)).not.toContain(foreign.worker)
  expect(f.inspected).toEqual([])
  expect(f.removed).toEqual([])
})

test("rebinding the same filesystem name blocks another take but preserves an acquired run until completion", async () => {
  const f = await fixture()
  await f.enqueue()
  await f.turn()
  const row = (await f.rows())[0]!
  const device = `compute:${row.worker}`
  const run = await f.take(device, "render")
  expect(run).not.toBeNull()
  await f.enqueue()
  f.bound.instance = `${workerScopedPool}/replacement`
  expect(await f.take(device, "render")).toBeNull()
  await f.turn()
  expect(f.removed).toEqual([])
  expect((await f.rows())[0]!.draining).toBeUndefined()
  await f.t.mutation(f.component.worker.heartbeat, { run: run!.run, leaseMs: 60_000 })
  await f.t.mutation(f.component.worker.complete, { run: run!.run, workflow, endState: "done" })
  f.result.refuseRemoval = true
  await f.turn()
  expect(f.reconciled).toEqual([])
  expect((await f.rows())[0]).toMatchObject({ draining: true, state: "running" })
  f.result.refuseRemoval = false
  await f.turn()
  expect(f.reconciled).toEqual([{ workflow, connection: "computeDigitalOcean:fixture" }])
  expect(f.created).toHaveLength(1)
  await f.turn()
  expect(f.created[1]!.spec.filesystems).toEqual(machine.filesystems.map((entry) => ({ ...entry, filesystem: f.bound.instance })))
  expect(f.grants.map((grant) => grant.instance)).not.toContain(row.worker)
  const next = (await f.rows())[1]!
  expect(await f.take(`compute:${next.worker}`, "render")).not.toBeNull()
})

test("re-registering the same step with a different mount invalidates a machine even after installation catches up", async () => {
  const f = await fixture()
  await f.enqueue()
  await f.turn()
  const device = `compute:${(await f.rows())[0]!.worker}`
  const graph = { ...f.installed.graph, steps: f.installed.graph.steps.map((step) =>
    step.id !== "render" || !step.machine ? step : { ...step, machine: { ...step.machine,
      filesystems: step.machine.filesystems.map((entry) => ({ ...entry, readOnly: true })),
    } }) }
  await f.t.mutation(f.component.workflows.register, { graph, package: { name: workflow, version: "1.0.0" } })
  expect(await f.take(device, "render")).toBeNull()
  f.installed.graph = graph
  expect(await f.take(device, "render")).toBeNull()
  await f.turn()
  expect(f.removed).toHaveLength(1)
  await f.turn()
  expect(f.created).toHaveLength(2)
  expect(f.created[1]!.spec.filesystems.every((entry) => entry.readOnly)).toBe(true)
})

test("large queues and live leases continue in bounded pages and reserve each task only once", async () => {
  const count = 2 * MACHINE_BATCH + 3
  const f = await fixture({ most: 100_000 })
  await f.t.mutation(f.component.workflows.setBudgets, { workflow, budgets: { cpu: 100_000, agents: 0 } })
  for (let i = 0; i < count; i++) await f.enqueue()
  const first = await f.launch()
  expect(first[0].started).toHaveLength(MACHINE_BATCH)
  await f.finish()
  expect(f.created).toHaveLength(count)
  const rows = await f.rows()
  expect(new Set(rows.map((row) => row.worker)).size).toBe(count)
  const runs = []
  for (const row of rows) {
    const taken = await f.take(`compute:${row.worker}`, "render")
    expect(taken).not.toBeNull()
    runs.push(taken!.run)
  }
  f.bound.instance = `${workerScopedPool}/next`
  const turn = await f.launch()
  expect(turn[0].refreshed).toBe(MACHINE_BATCH)
  await f.finish()
  expect(new Set(f.inspected).size).toBe(count)
  expect(f.inspected).toHaveLength(count)
  expect(f.removed).toEqual([])
  expect(f.created).toHaveLength(count)
  for (const run of runs) await f.t.mutation(f.component.worker.complete, { run, workflow, endState: "done" })
  await f.turn()
  expect(new Set(f.removed).size).toBe(count)
  expect((await f.rows()).every((row) => row.state === "ended")).toBe(true)
}, 30_000)

test("a failed claim and failed refresh leave the next workflow eligible in the same turn", async () => {
  const f = await fixture({ brokenFirst: true })
  await f.enqueue()
  const turns = await f.launch()
  await f.finish()
  expect(f.failedAttempts()).toBe(2)
  expect(turns[0]).toEqual({ workflow: "broken", status: "claim and refresh failed" })
  expect(turns[1].workflow).toBe(workflow)
  expect(f.created).toHaveLength(1)
})
