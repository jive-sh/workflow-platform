import { defineTable, type DataModelFromSchemaDefinition, type GenericDatabaseReader, type QueryInitializer, type SchemaDefinition } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";
import type { AnyWorkflow } from "../definition/workflow";
import { warmKeepingOf } from "../graph";
import { isTrue } from "../optional-field";
import { isAssigned } from "./assignment";
import { boundMachines, type Registration, type Requirement } from "./bindings";
import { providerMachineValidator } from "./machine";

/** The tables the compute launcher keeps, which an organization's schema spreads: `defineSchema({ ...computeLauncherTables })`. */
export const computeLauncherTables = {
  /** Tracks whether this deployment's compute installation has been prepared and activated for its connector mount and pool. */
  computePreparation: defineTable({
    organization: v.string(),
    mount: v.string(),
    active: v.boolean(),
    workerScopedPool: v.optional(v.string()),
  }),
  /** One recurring wake per installed launcher module. A stale wake cannot start another chain. */
  computeSchedules: defineTable({
    module: v.string(),
    generation: v.string(),
    job: v.id("_scheduled_functions"),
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
    /** Stable Convex function handles. Never store a create handle or session token. */
    receipt: v.optional(v.object({ organization: v.string(), pool: v.string(), getBound: v.string(), removeBound: v.string() })),
    workflow: v.union(v.string(), v.null()),
    resource: v.union(v.string(), v.null()),
    step: v.optional(v.string()),
    /** Immutable create arguments, excluding credentials. Absent on pre-cutover rows. */
    assignment: v.optional(
      v.object({
        mount: v.string(),
        module: v.string(),
        machine: providerMachineValidator,
        identity: v.optional(v.string()),
      }),
    ),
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
};

export type LauncherModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof computeLauncherTables, true>>;
export type Launch = LauncherModel["computeLaunches"]["document"];
export type ComputePreparation = LauncherModel["computePreparation"]["document"];

/** The one table a launch is read from, of whatever tables an app's schema has. */
export interface LaunchReader {
  query(table: "computeLaunches"): QueryInitializer<LauncherModel["computeLaunches"]>;
}

/** The one table compute preparation state is read from, of whatever tables an app's schema has. */
export interface PreparationReader {
  query(table: "computePreparation"): {
    withIndex(indexName: "by_creation_time"): {
      unique(): Promise<unknown>;
    };
  };
}

/** The holder a workflow's grants name at its connectors: what its runs and its launcher's machines act as. */
export const workflowHolder = (workflow: string): string => `workflow:${workflow}`;

export const RESULT_GRACE_MS = 10 * 60_000;

/**
 * The launch of a compute worker (`compute:<worker>`) that still runs for the one workflow its token names, or none. A
 * legacy launch has no step. It keeps the original one-workflow scope until its deadline.
 */
export const findLiveLaunch = async (db: LaunchReader, device: string, workflows: ReadonlyArray<string>): Promise<Option.Option<Launch>> => {
  if (!device.startsWith("compute:")) return Option.none();
  const maybeRow = Option.fromNullOr(
    await db
      .query("computeLaunches")
      .withIndex("by_worker", (q) => q.eq("worker", device.slice("compute:".length)))
      .unique(),
  );
  return Option.filter(
    maybeRow,
    (row) =>
      Option.exists(Option.fromNullOr(row.workflow), (name) => workflows.length === 1 && workflows.includes(name) && row.holder === workflowHolder(name)) &&
      row.state !== "ended" &&
      Option.isNone(Option.fromUndefinedOr(row.result)) &&
      row.deadline > Date.now(),
  );
};

/**
 * Checks whether an session-authenticated `compute:` worker still has a live launch row for `organization`. Fails closed
 * when the organization does not install `computeLauncherTables` or when the launch is missing, ended, expired or
 * belongs to another organization.
 */
export const isLiveComputeLaunch = async (db: LaunchReader, organization: string, device: string, workflows: ReadonlyArray<string>): Promise<boolean> => {
  try {
    const maybeLaunch = await findLiveLaunch(db, device, workflows);
    // A launch from before receipts names no organization: this server's own is the only one it can be of.
    return Option.exists(maybeLaunch, (launch) =>
      Option.match(Option.fromUndefinedOr(launch.receipt), { onNone: () => true, onSome: (one) => one.organization === organization }),
    );
  } catch {
    return false;
  }
};

/** A failed machine launch record surfaced alongside step-run uses of a workflow's compute resource. */
export interface FailedMachineLaunchUse {
  readonly status: "failed";
  readonly at: number;
  readonly by: "machine";
  readonly name: string;
  readonly reason: string;
}

/** How a launched machine ended that says nothing about its resource: the launcher removed it, or it exited cleanly. */
const NEUTRAL_ENDS: ReadonlySet<string> = new Set(["removed", "succeeded"]);

/**
 * The newest machine started for `input.workflow`'s `input.resource` that ended in a way that means the resource failed
 * (never started, failed, timed out, past its deadline, missing at the connector). A machine that worked shows in the
 * step runs it took, so it is omitted here.
 */
export const findLatestMachineLaunchUse = async (
  db: LaunchReader,
  input: { readonly workflow: string; readonly resource: string },
): Promise<Option.Option<FailedMachineLaunchUse>> => {
  const rows = await db
    .query("computeLaunches")
    .withIndex("by_holder", (q) => q.eq("holder", workflowHolder(input.workflow)))
    .order("desc")
    .take(256);
  let maybeLatest = Option.none<FailedMachineLaunchUse>();
  for (const row of rows) {
    const maybeEndedAt = Option.fromUndefinedOr(row.endedAt);
    const maybeResult = Option.fromUndefinedOr(row.result);
    if (
      !Option.contains(Option.fromNullOr(row.resource), input.resource) ||
      row.state !== "ended" ||
      Option.isNone(maybeEndedAt) ||
      NEUTRAL_ENDS.has(Option.getOrElse(maybeResult, () => ""))
    ) {
      continue;
    }
    if (Option.exists(maybeLatest, ({ at }) => maybeEndedAt.value <= at)) continue;
    const exit = Option.match(Option.fromNullishOr(row.exitCode), {
      onNone: () => "",
      onSome: (code) => ` (exit ${code})`,
    });
    const reason = `${Option.getOrElse(maybeResult, () => "unknown")}${exit}`;
    maybeLatest = Option.some({ status: "failed", at: maybeEndedAt.value, by: "machine", name: row.worker, reason });
  }
  return maybeLatest;
};

/**
 * The launcher's record of failed machine launches for a workflow's compute resource, for wiring into workflow resource
 * requirement inspection (`otherUses`).
 */
export const machineLaunchUses = {
  findLatest: async (
    ctx: { readonly db: LaunchReader },
    input: { readonly workflow: string; readonly resource: string },
  ): Promise<Option.Option<FailedMachineLaunchUse>> => findLatestMachineLaunchUse(ctx.db, input),
};

/**
 * Run inside the organization's take mutation after authenticating the compute device.
 * Old rows have no step assignment. They can still report runs they own through the
 * separate heartbeat and completion paths, but cannot claim another task.
 */
export async function computeTakeAllowed(input: {
  db: GenericDatabaseReader<LauncherModel>;
  device: string;
  /** The connector mount's trusted pool setting, for a deployment that is scoped to one pool. */
  maybeWorkerScopedPool: Option.Option<string>;
  definition: AnyWorkflow;
  /** The workflow as its component has it registered. With none, no machine takes for it. */
  maybeRegistered: Option.Option<Registration>;
  requirements: ReadonlyArray<Requirement>;
  steps: ReadonlyArray<{ workflow: string; step: string }>;
}): Promise<boolean> {
  if (!input.device.startsWith("compute:") || !input.steps.length) return false;
  const worker = input.device.slice("compute:".length);
  const maybeScopedPool = input.maybeWorkerScopedPool;
  if (Option.exists(maybeScopedPool, (pool) => !worker.startsWith(pool + "/"))) return false;
  const maybeRow = Option.fromNullOr(
    await input.db
      .query("computeLaunches")
      .withIndex("by_worker", (q) => q.eq("worker", worker))
      .unique(),
  );
  if (Option.isNone(maybeRow)) return false;
  const row = maybeRow.value;
  const maybeAssigned = Option.all({
    assignment: Option.fromUndefinedOr(row.assignment),
    receipt: Option.fromUndefinedOr(row.receipt),
    step: Option.filter(Option.fromUndefinedOr(row.step), (step) => step.length > 0),
  });
  const isOver =
    row.state === "ended" || isTrue(Option.fromUndefinedOr(row.draining)) || Option.isSome(Option.fromUndefinedOr(row.result)) || row.deadline <= Date.now();
  if (Option.isNone(maybeAssigned) || isTrue(Option.fromUndefinedOr(row.awaitingCreate)) || isOver) return false;
  const { assignment, step } = maybeAssigned.value;
  const { name } = input.definition;
  // A warm machine has no fixed lifetime, so its session must still cover a whole task, its step's `timeoutSeconds`.
  if (Option.isSome(warmKeepingOf(input.definition.graph)) && row.deadline - Date.now() < assignment.machine.timeoutSeconds * 1000) return false;
  if (!Option.contains(Option.fromNullOr(row.workflow), name) || !input.steps.every((asked) => asked.workflow === name && asked.step === step)) return false;
  const { byStep } = await boundMachines({
    definition: input.definition,
    maybeRegistered: input.maybeRegistered,
    requirements: input.requirements,
    mount: assignment.mount,
    maybeScopedPool,
    holdAgents: false,
    maybeModelAvailable: Option.none(),
    maybeModelChoiceAvailable: Option.none(),
  });
  return isAssigned(row, assignment.mount, Option.fromUndefinedOr(byStep.get(step)));
}
