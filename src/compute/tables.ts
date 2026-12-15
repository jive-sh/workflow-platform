import { defineTable, defineSchema, type DataModelFromSchemaDefinition, type GenericDatabaseReader } from "convex/server"
import { compareValues, v } from "convex/values"
import type { WorkflowDefinition } from "../definition/workflow"
import { boundMachines, type BoundMachine, type Grant, type Registration, type Requirement } from "./bindings"
import { providerMachineValidator } from "./machine"

/** The table the compute launcher keeps, which an organization's schema spreads: `defineSchema({ ...computeLauncherTables })`. */
export const computeLauncherTables = {
  /**
   * Every worker the launcher started on the organization's compute connection: for a workflow's compute resource, or a
   * check of the connection (workflow and resource null). Only live rows admit worker calls.
   */
  computeLaunches: defineTable({
    /** The compute connector's worker id, `<pool>/<name>`. */
    worker: v.string(),
    /** The connector's own id of the connection it runs on, and the holder whose grants it runs under. */
    connection: v.string(),
    holder: v.string(),
    workflow: v.union(v.string(), v.null()),
    resource: v.union(v.string(), v.null()),
    step: v.optional(v.string()),
    /** Immutable create arguments, excluding credentials. Absent on pre-cutover rows. */
    assignment: v.optional(v.object({
      mount: v.string(), module: v.string(), machine: providerMachineValidator, identity: v.optional(v.string()),
    })),
    /** Cleared in the transaction that authorizes exactly one provider dispatch. */
    awaitingCreate: v.optional(v.boolean()),
    draining: v.optional(v.boolean()),
    job: v.optional(v.id("_scheduled_functions")),
    state: v.union(v.literal("starting"), v.literal("running"), v.literal("ended")),
    startedAt: v.number(),
    /** Milliseconds since the epoch: the worker's deadline, which its token expires at. */
    deadline: v.number(),
    endedAt: v.optional(v.number()),
    /** How it ended: the connector's state (`succeeded`, `failed`, `timedOut`), `removed` by the launcher, or why it never started. */
    result: v.optional(v.string()),
    /** A retained result belongs to this pool. Null marks a refusal, absence a pre-cutover row. */
    resultPool: v.optional(v.union(v.string(), v.null())),
    exitCode: v.optional(v.union(v.number(), v.null())),
  })
    .index("by_worker", ["worker"])
    .index("by_state", ["state"])
    .index("by_workflow_state", ["workflow", "state"])
    .index("by_workflow_state_worker", ["workflow", "state", "worker"])
    .index("by_state_workflow", ["state", "workflow"])
    .index("by_holder", ["holder"])
    .index("by_holder_connection_state_deadline", ["holder", "connection", "state", "deadline"])
    .index("by_holder_connection_state_resultPool_deadline", ["holder", "connection", "state", "resultPool", "deadline"])
    .index("by_holder_deadline", ["holder", "deadline"]),
}

const schema = defineSchema(computeLauncherTables)
export type LauncherModel = DataModelFromSchemaDefinition<typeof schema>
export type Launch = LauncherModel["computeLaunches"]["document"]

export const MAX_COMPUTE_GRANTS = 8192
export const RESULT_GRACE_MS = 10 * 60_000

/** Complete replacement list for one holder and connector-local connection. Never truncate cleanup grants. */
export async function computeWorkerGrants(input: {
  db: GenericDatabaseReader<LauncherModel>
  workflow: string | null
  holder: string
  mount: string
  connection: string
  workerScopedPool?: string | undefined
  pools: Iterable<string>
  bound: ReadonlyArray<Grant>
}): Promise<Grant[]> {
  const { db, holder, connection, mount, workerScopedPool } = input
  const pools = new Set(input.pools)
  const instances = new Set<string>()
  const grants = new Map<string, Grant>()
  for (const grant of input.bound) {
    if (workerScopedPool !== undefined && (grant.resourceType === "filesystem" || grant.resourceType === "worker")
      && (!grant.instance.startsWith(workerScopedPool + "/") || !/^[^/*]+\/[^/*]+$/.test(grant.instance))) {
      throw new Error("grant outside connector pool scope")
    }
    grants.set(JSON.stringify([grant.resourceType, grant.instance, grant.permission]), grant)
  }
  if (grants.size > MAX_COMPUTE_GRANTS) throw new Error("Too many bound grants")
  const include = (row: Launch) => {
    if (row.workflow !== input.workflow || (row.assignment && row.assignment.mount !== mount)) return
    const pool = row.worker.slice(0, row.worker.indexOf("/"))
    if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(row.worker) || (workerScopedPool !== undefined && pool !== workerScopedPool)) {
      if (row.state === "ended") return
      throw new Error("Cannot replace grants outside the installed scope")
    }
    if (row.state === "ended" && (!pools.has(pool) || row.result?.startsWith("not started:"))) return
    if (row.state === "starting" && row.assignment && !row.draining && pools.has(pool)) instances.add(pool)
    instances.add(row.worker)
    if (instances.size + grants.size > MAX_COMPUTE_GRANTS) throw new Error("Too many compute grants to replace safely")
  }
  for (const state of ["starting", "running"] as const) {
    const rows = db.query("computeLaunches").withIndex("by_holder_connection_state_deadline", (q) =>
      q.eq("holder", holder).eq("connection", connection).eq("state", state))
    for await (const row of rows) include(row)
  }
  if (pools.size) {
    // Null (never started) and retired pools are outside the index ranges. Only
    // pre-cutover rows lack resultPool. Filter those before counting entitlements.
    const cutoff = Date.now() - RESULT_GRACE_MS
    for (const pool of [...pools, undefined]) {
      if (pool !== undefined && workerScopedPool !== undefined && pool !== workerScopedPool) continue
      const rows = db.query("computeLaunches").withIndex("by_holder_connection_state_resultPool_deadline", (q) =>
        q.eq("holder", holder).eq("connection", connection).eq("state", "ended").eq("resultPool", pool).gt("deadline", cutoff))
      for await (const row of rows) include(row)
    }
  }
  return [...[...instances].map((instance) => ({ resourceType: "worker", permission: "run", instance })), ...grants.values()]
}

export function matchesAssignment(row: Launch, mount: string, current: (BoundMachine & { identity: string }) | undefined) {
  return current !== undefined && row.assignment?.mount === mount && row.assignment.identity === current.identity
    && row.connection === current.connection && row.resource === current.resource && row.worker.startsWith(current.pool + "/")
    && row.assignment.module === current.module && compareValues(row.assignment.machine, current.machine) === 0
}

/**
 * Run inside the organization's take mutation after authenticating the compute device.
 * Old rows have no step assignment. They can still report runs they own through the
 * separate heartbeat and completion paths, but cannot claim another task.
 */
export async function computeTakeAllowed(input: {
  db: GenericDatabaseReader<LauncherModel>
  device: string
  workerScopedPool?: string | undefined
  definition: WorkflowDefinition<any, any>
  registered: Registration | null
  requirements: ReadonlyArray<Requirement>
  steps: ReadonlyArray<{ workflow: string; step: string }>
}): Promise<boolean> {
  if (!input.device.startsWith("compute:") || !input.steps.length) return false
  const worker = input.device.slice("compute:".length)
  if (input.workerScopedPool !== undefined && !worker.startsWith(input.workerScopedPool + "/")) return false
  const row = await input.db.query("computeLaunches").withIndex("by_worker", (q) => q.eq("worker", worker)).unique()
  if (!row?.assignment || row.awaitingCreate || !row.step || row.state === "ended" || row.draining || row.result !== undefined
    || row.deadline <= Date.now() || row.workflow !== input.definition.name
    || !input.steps.every(({ workflow, step }) => row.workflow === workflow && row.step === step)) return false
  const { byStep } = await boundMachines({
    definition: input.definition, registered: input.registered, requirements: input.requirements,
    mount: row.assignment.mount, workerScopedPool: input.workerScopedPool, holdAgents: false,
  })
  return matchesAssignment(row, row.assignment.mount, byStep.get(row.step))
}
