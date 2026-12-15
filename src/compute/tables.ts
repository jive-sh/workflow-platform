import { defineTable, defineSchema, type DataModelFromSchemaDefinition, type GenericDatabaseReader } from "convex/server"
import { v } from "convex/values"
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
    .index("by_holder", ["holder"])
    .index("by_holder_deadline", ["holder", "deadline"]),
}

const schema = defineSchema(computeLauncherTables)
export type LauncherModel = DataModelFromSchemaDefinition<typeof schema>
export type Launch = LauncherModel["computeLaunches"]["document"]

/**
 * Run inside the organization's take mutation after authenticating the compute device.
 * Old rows have no step assignment. They can still report runs they own through the
 * separate heartbeat and completion paths, but cannot claim another task.
 */
export async function computeTakeAllowed(input: {
  db: GenericDatabaseReader<LauncherModel>
  device: string
  workerScopedPool?: string
  steps: ReadonlyArray<{ workflow: string; step: string }>
}): Promise<boolean> {
  if (!input.device.startsWith("compute:") || !input.steps.length) return false
  const worker = input.device.slice("compute:".length)
  if (input.workerScopedPool !== undefined && !worker.startsWith(input.workerScopedPool + "/")) return false
  const row = await input.db.query("computeLaunches").withIndex("by_worker", (q) => q.eq("worker", worker)).unique()
  return row !== null && row.state !== "ended" && !row.draining && row.deadline > Date.now()
    && row.resource !== null && row.step !== undefined
    && input.steps.every(({ workflow, step }) => row.workflow === workflow && row.step === step)
}
