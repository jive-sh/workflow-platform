import { defineTable, type DataModelFromSchemaDefinition, type GenericDatabaseReader, type SchemaDefinition } from "convex/server"
import { v } from "convex/values"
import { Option } from "effect"
import type { WorkflowDefinition } from "../definition/workflow"
import { isTrue } from "../optional-field"
import { isAssigned } from "./assignment"
import { boundMachines, type FingerprintedMachine, type Registration, type Requirement } from "./bindings"
import { providerMachineValidator } from "./machine"

/** The table the compute launcher keeps, which an organization's schema spreads: `defineSchema({ ...computeLauncherTables })`. */
export const computeLauncherTables = {
  /** One recurring wake per installed launcher module. A stale wake cannot start another chain. */
  computeSchedules: defineTable({
    module: v.string(), generation: v.string(), job: v.id("_scheduled_functions"),
  }).index("by_module", ["module"]),
  /**
   * Durable receipts for workflow machines. Null workflow/resource values are
   * accepted solely for rows written by the previous launcher.
   */
  computeLaunches: defineTable({
    /** The compute connector's worker id, `<pool>/<name>`. */
    worker: v.string(),
    /** Original connector-local connection and caller, supplied by the organization. */
    connection: v.string(),
    holder: v.string(),
    /** Stable Convex function handles. Never store a create handle or worker token. */
    receipt: v.optional(v.object({ organization: v.string(), pool: v.string(), getBound: v.string(), removeBound: v.string() })),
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
    /** The connector owns report/deadline cleanup. Ending the reservation does not confirm deletion. */
    cleanupUnconfirmed: v.optional(v.boolean()),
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
    .index("by_holder", ["holder"]),
}

export type LauncherModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof computeLauncherTables, true>>
export type Launch = LauncherModel["computeLaunches"]["document"]

export const RESULT_GRACE_MS = 10 * 60_000

/** Whether a machine is still the one its step would be given now, by its receipt and its fingerprint. */
export function matchesAssignment(row: Launch, mount: string, current: FingerprintedMachine | undefined) {
  return isAssigned(row, mount, Option.fromUndefinedOr(current))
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
  const maybeScopedPool = Option.fromUndefinedOr(input.workerScopedPool)
  if (Option.exists(maybeScopedPool, (pool) => !worker.startsWith(pool + "/"))) return false
  const maybeRow = Option.fromNullOr(await input.db.query("computeLaunches").withIndex("by_worker", (q) => q.eq("worker", worker)).unique())
  if (Option.isNone(maybeRow)) return false
  const row = maybeRow.value
  const maybeAssigned = Option.all({
    assignment: Option.fromUndefinedOr(row.assignment),
    receipt: Option.fromUndefinedOr(row.receipt),
    step: Option.filter(Option.fromUndefinedOr(row.step), (step) => step.length > 0),
  })
  const isOver = row.state === "ended" || isTrue(Option.fromUndefinedOr(row.draining)) || Option.isSome(Option.fromUndefinedOr(row.result))
    || row.deadline <= Date.now()
  if (Option.isNone(maybeAssigned) || isTrue(Option.fromUndefinedOr(row.awaitingCreate)) || isOver) return false
  const { assignment, step } = maybeAssigned.value
  const { name } = input.definition
  if (!Option.contains(Option.fromNullOr(row.workflow), name) || !input.steps.every((asked) => asked.workflow === name && asked.step === step)) return false
  const { byStep } = await boundMachines({
    definition: input.definition, maybeRegistered: Option.fromNullOr(input.registered), requirements: input.requirements,
    mount: assignment.mount, maybeScopedPool, holdAgents: false, maybeModelAvailable: Option.none(), maybeModelChoiceAvailable: Option.none(),
  })
  return isAssigned(row, assignment.mount, Option.fromUndefinedOr(byStep.get(step)))
}
