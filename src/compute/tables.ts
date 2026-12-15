import { defineTable, defineSchema, type DataModelFromSchemaDefinition, type GenericDatabaseReader } from "convex/server"
import { compareValues, v } from "convex/values"
import type { WorkflowDefinition } from "../definition/workflow"
import { boundMachines, type BoundMachine, type Registration, type Requirement } from "./bindings"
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
    draining: v.optional(v.boolean()),
    job: v.optional(v.id("_scheduled_functions")),
    state: v.union(v.literal("starting"), v.literal("running"), v.literal("ended")),
    startedAt: v.number(),
    /** Milliseconds since the epoch: the worker's deadline, which its token expires at. */
    deadline: v.number(),
    endedAt: v.optional(v.number()),
    /** How it ended: the connector's state (`succeeded`, `failed`, `timedOut`), `removed` by the launcher, or why it never started. */
    result: v.optional(v.string()),
    exitCode: v.optional(v.union(v.number(), v.null())),
  })
    .index("by_worker", ["worker"])
    .index("by_state", ["state"])
    .index("by_workflow_state", ["workflow", "state"])
    .index("by_workflow_state_worker", ["workflow", "state", "worker"])
    .index("by_state_workflow", ["state", "workflow"])
    .index("by_holder", ["holder"])
    .index("by_holder_deadline", ["holder", "deadline"]),
}

const schema = defineSchema(computeLauncherTables)
export type LauncherModel = DataModelFromSchemaDefinition<typeof schema>
export type Launch = LauncherModel["computeLaunches"]["document"]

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
  if (!row?.assignment || !row.step || row.state === "ended" || row.draining || row.result !== undefined
    || row.deadline <= Date.now() || row.workflow !== input.definition.name
    || !input.steps.every(({ workflow, step }) => row.workflow === workflow && row.step === step)) return false
  const { byStep } = await boundMachines({
    definition: input.definition, registered: input.registered, requirements: input.requirements,
    mount: row.assignment.mount, workerScopedPool: input.workerScopedPool, holdAgents: false,
  })
  return matchesAssignment(row, row.assignment.mount, byStep.get(row.step))
}
