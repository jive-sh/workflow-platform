import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { affinityBranchValidator } from "../src/affinity-branch";
import { modelChoiceValidator } from "../src/model-selection";
import { registrationOverviewValidator, registrationSummaryValidator, registrationTimersValidator } from "../src/registration-summary";
import { workerPoolStateValidator, workerPoolStepValidator, workerPoolTaskStatusValidator } from "../src/worker-pool/validators";
import {
  activityUsageValidator,
  budgetNameValidator,
  budgetsValidator,
  graphValidator,
  reviewValidator,
  parentRefValidator,
  stepReportedValidator,
  stepSpendValidator,
  stepUsedValidator,
  skippedOtherValidator,
  noteWriterValidator,
  outsideFailureValidator,
  taskFileValidator,
  travelledValidator,
  withdrawalValidator,
  workforceHooksValidator,
  workflowPackageValidator,
} from "../src/graph";

export { budgetNameValidator, withdrawalValidator };
export const stepRunStatusValidator = v.union(v.literal("running"), v.literal("ended"), v.literal("failed"));

export default defineSchema({
  reviews: defineTable({
    run: v.id("stepRuns"),
    state: v.union(
      v.object({ kind: v.literal("reviewing") }),
      v.object({ kind: v.literal("revision") }),
      v.object({ kind: v.literal("approval") }),
      v.object({ kind: v.literal("rejection") }),
      v.object({ kind: v.literal("failure") }),
    ),
  }).index("by_run", ["run"]),
  workflows: defineTable({
    review: v.optional(reviewValidator),
    name: v.string(),
    graph: graphValidator,
    budgets: budgetsValidator,
    runLimit: v.optional(v.number()),
    /** Held for its organization. Absent on registrations made before pause was supported. */
    paused: v.optional(v.boolean()),
    /** The current registration's timer ticks carry this; a tick scheduled under another stops (`Engine.timerFired`). */
    timerGeneration: v.number(),
    /** The next retention pass (`retention.ts`), scheduled a day after the last; absent until the workflow is registered. */
    pruning: v.optional(v.id("_scheduled_functions")),
    /** What the last retention pass deleted, and when. */
    lastPruned: v.optional(v.object({ at: v.number(), runs: v.number(), turnTasks: v.number() })),
    /** Absent when the workflow runs outside a workforce, where it can have no sub-workflow steps. */
    hooks: v.optional(workforceHooksValidator),
    /** `versionOf` its current graph. */
    version: v.string(),
    /** The package the last registration said the workflow comes from; absent when it named none. */
    package: v.optional(workflowPackageValidator),
  }).index("by_name", ["name"]),
  /**
   * A copy of each workflow's registration without its graph (`RegistrationSummary`), for the callers that only decide
   * whether to ask anything of it. Written only with its `workflows` row, in the same transaction (`writeWorkflowRow`).
   */
  registrationSummaries: defineTable({ name: v.string(), ...registrationSummaryValidator.fields }).index("by_name", ["name"]),
  /**
   * A copy of what the organization's list of its workflows shows of each registration (`RegistrationOverview`), so it
   * reads no graph. Written only with its `workflows` row, in the same transaction (`writeWorkflowRow`).
   */
  registrationOverviews: defineTable({ name: v.string(), ...registrationOverviewValidator.fields }).index("by_name", ["name"]),
  /**
   * A copy of each registration's timers, with the generation their ticks carry and the next retention pass
   * (`RegistrationTimers`), so a timer's tick reads no graph. Written only with its `workflows` row, in the same
   * transaction (`writeWorkflowRow`).
   */
  registrationTimers: defineTable({ name: v.string(), ...registrationTimersValidator.fields }).index("by_name", ["name"]),

  /** Immutable input and one binding per source operation, independent of subsequent live task edits. */
  taskImports: defineTable({
    workflow: v.string(),
    key: v.string(),
    task: v.id("tasks"),
    snapshot: v.string(),
  }).index("by_key", ["workflow", "key"]),
  importSources: defineTable({
    workflow: v.string(),
    sourceId: v.string(),
    task: v.id("tasks"),
  }).index("by_source", ["workflow", "sourceId"]),

  /** A task's data: its attribute fields (encoded by the workflow's task schema) and references to its files. */
  tasks: defineTable({
    createdAt: v.optional(v.number()),
    workflow: v.string(),
    fields: v.any(),
    files: v.array(taskFileValidator),
    /** Set on a task a sub-workflow step of another workflow created. */
    parent: v.optional(parentRefValidator),
    /** Optional git repository and branch affinity declared for this task (`<repo>#<branch>`). */
    affinityBranch: v.optional(affinityBranchValidator),
    /** The end state the task's arrival flow reached and no step consumes, once it has. */
    endedAs: v.optional(v.string()),
    /**
     * Set on a task a declared item list made: the list event and the item's key. `leftWhileEnded` marks one whose item
     * left the list after the task ended, so its item's return sends it back to work.
     */
    listedAs: v.optional(v.object({ event: v.string(), key: v.string(), leftWhileEnded: v.optional(v.boolean()) })),
    /**
     * Set once the task was withdrawn (`Engine.withdraw`): the final end state it goes to, when, and why. A task withdrawn
     * while a step runs it reaches that end when the run ends; no step starts for it after this is set.
     */
    withdrawn: v.optional(withdrawalValidator),
    /**
     * The keys the task holds (`keyClaims`), written in the transaction that claims or gives one up, so deleting a task
     * that holds none reads nothing more. Absent on a task that never held one.
     */
    claimedKeys: v.optional(v.array(v.string())),
  })
    .index("by_workflow", ["workflow"])
    .index("by_listed", ["workflow", "listedAs.event", "listedAs.key"])
    .index("by_parent_step", ["parent.workflow", "parent.step"]),

  /**
   * One task travelling through the workflow from one event. A task has one flow per event that started one:
   * its arrival, and each change of a field a change event watches.
   * `place` is `line:<line id>`, `step:<step id>`, `end:<end state>` or `manual:<step id>`, a step's manual-entry queue
   * (`manualPlaceOf`); `enteredAt` orders each place's queue.
   */
  flows: defineTable({
    admittedAt: v.optional(v.number()),
    /**
     * The step a flow waiting outside that step's lines is bound to, and the queue its run counts as taken from: an
     * interrupted flow, in the step with no run yet, whose first real run retries from this queue; or one in the step's
     * manual-entry queue, written with every move there (`IWorkflowStore.moveFlow`).
     */
    resumeFrom: v.optional(v.object({ step: v.string(), place: v.string() })),
    workflow: v.string(),
    task: v.id("tasks"),
    startedBy: v.string(),
    place: v.string(),
    enteredAt: v.number(),
    /** A flow a failed run sent back waits until then before a worker may take it (the step's `retries.delayMs`). */
    notBefore: v.optional(v.number()),
    /** Consecutive failures before import, cleared when the flow leaves that step. */
    priorFailures: v.optional(v.number()),
    /** How often the flow has travelled each limited line (`LineLimit`) since it started or was last resumed. */
    travelled: v.optional(travelledValidator),
  })
    .index("by_resume", ["workflow", "resumeFrom.step", "enteredAt"])
    .index("by_workflow_place_entered", ["workflow", "place", "enteredAt"])
    .index("by_workflow_place_retry", ["workflow", "place", "notBefore", "enteredAt"])
    .index("by_workflow_retry", ["workflow", "notBefore"])
    .index("by_task_started_by", ["task", "startedBy"]),

  /** The record of one task in one step: who ran it, when, its outcome, and the budget unit it holds while running. */
  stepRuns: defineTable({
    workflow: v.string(),
    task: v.id("tasks"),
    flow: v.id("flows"),
    step: v.string(),
    budget: budgetNameValidator,
    status: stepRunStatusValidator,
    worker: v.optional(v.string()),
    startedAt: v.number(),
    takenFrom: v.object({ place: v.string(), enteredAt: v.number() }),
    endedAt: v.optional(v.number()),
    endState: v.optional(v.string()),
    error: v.optional(v.string()),
    /** Set on a failed run an outside service failed (`OutsideServiceUnavailable`): it is no try of its task. */
    outside: v.optional(outsideFailureValidator),
    /** The graph version (`versionOf`) the run ran under. */
    version: v.string(),
    /** Which try of this task in this step the run is, counting from 1. */
    call: v.number(),
    spend: stepSpendValidator,
    usage: v.optional(v.array(activityUsageValidator)),
    usageIncomplete: v.optional(v.boolean()),
    /** What the step reported beside what its worker measured; never in `spend` or `usage` (since 8.11.0). */
    reported: v.optional(stepReportedValidator),
    metered: v.optional(v.boolean()),
    used: stepUsedValidator,
    agent: v.optional(v.string()),
    modelChoice: v.optional(modelChoiceValidator),
    files: v.array(v.string()),
    /** The transcripts of the agent runs the step made. */
    transcripts: v.array(taskFileValidator),
    /** The fingerprint of the inputs the run read (`inputsChanged`). */
    fingerprint: v.optional(v.string()),
    /** What the step said about the task when it ended, such as why it matched or what blocked it. */
    note: v.optional(v.string()),
    /** Writes to other tasks the run made that were not applied, each with why (`StepOutcome.others`). */
    skippedOthers: v.optional(v.array(skippedOtherValidator)),
  })
    .index("by_workflow_budget_status", ["workflow", "budget", "status"])
    .index("by_workflow_worker_status", ["workflow", "worker", "status"])
    .index("by_flow_status", ["flow", "status"])
    .index("by_flow_ended", ["flow", "endedAt"])
    .index("by_workflow_ended", ["workflow", "endedAt"])
    .index("by_task", ["task"])
    .index("by_task_step", ["task", "step"])
    .index("by_task_note", ["task", "note"])
    .index("by_flow_step_started", ["flow", "step", "startedAt"])
    .index("by_workflow_step_started", ["workflow", "step", "startedAt"])
    .index("by_workflow_step_status_started", ["workflow", "step", "status", "startedAt"]),

  /**
   * How long a worker holds a taken task without heartbeating. Kept apart from `stepRuns` so a heartbeat never writes a
   * row that `take` reads to check budgets, which would make every concurrent take retry.
   */
  leases: defineTable({
    run: v.id("stepRuns"),
    expiresAt: v.number(),
    heartbeatAt: v.number(),
    /**
     * The end state the run's task was withdrawn to while the run held it (`Engine.withdraw`, 6.4.0), written with the
     * task's `withdrawn` in that transaction and never changed after. The heartbeat answers it from the row it already
     * reads, so telling a worker costs no read of the task.
     */
    withdrawnTo: v.optional(v.string()),
  }).index("by_run", ["run"]),

  /** What was said about a task outside its step runs: the reason a call sent it back. Notes from steps are on `stepRuns`. */
  taskNotes: defineTable({
    task: v.id("tasks"),
    note: v.string(),
    at: v.number(),
    /** The step whose run said it, for a run's note kept here once retention deleted the run. */
    step: v.optional(v.string()),
    /** The run that wrote it through `others`, on behalf of another task. */
    by: v.optional(noteWriterValidator),
  }).index("by_task", ["task"]),

  /**
   * The tasks a flow waiting in a sub-workflow step is waiting on, one per list entry. They live in the sub-workflow's
   * own component; `task` is its id there, once the workforce has created it.
   */
  subWorkflowTasks: defineTable({
    flow: v.id("flows"),
    entryIndex: v.number(),
    workflow: v.string(),
    task: v.optional(v.string()),
    endedAs: v.optional(v.string()),
  }).index("by_flow_entry", ["flow", "entryIndex"]),

  /**
   * The newest timer turn of each timer event that started no task, and why: its budgets could take nothing, or the
   * workforce refused it (`timerTurnDue`). `skipped` counts the turns skipped in a row; a turn that starts a task clears it.
   */
  skippedTimerTurns: defineTable({ workflow: v.string(), event: v.string(), reason: v.string(), at: v.number(), skipped: v.number() }).index(
    "by_workflow_event",
    ["workflow", "event"],
  ),

  /** Tracks whether `placeCounts` has been initialized for a workflow so upgrades backfill atomically before reading maintained counts. */
  placeCountState: defineTable({ workflow: v.string(), initialized: v.boolean() }).index("by_workflow", ["workflow"]),

  /** Maintained per-place flow counts (`count` total, `arrivalCount` for arrival events) so `workflows.counts` reads O(places) instead of scanning all flows. */
  placeCounts: defineTable({
    workflow: v.string(),
    place: v.string(),
    count: v.number(),
    arrivalCount: v.number(),
  }).index("by_workflow_place", ["workflow", "place"]),

  /** Consecutive failure streaks for a flow's current step so `Engine.fail` avoids scanning historical `stepRuns`. */
  flowFailureStreaks: defineTable({
    workflow: v.string(),
    flow: v.id("flows"),
    step: v.string(),
    own: v.number(),
    outside: v.number(),
  })
    .index("by_flow", ["flow"])
    .index("by_workflow", ["workflow"]),

  /**
   * Idempotent deduplication receipts for tasks started from typed resource provider events (`events.deliverResourceEvent`),
   * indexed by `(workflow, event, eventId)` so webhook replays never create duplicate tasks.
   */
  resourceEventDeliveries: defineTable({
    workflow: v.string(),
    event: v.string(),
    eventId: v.string(),
    taskId: v.id("tasks"),
    deliveredAt: v.number(),
    occurredAt: v.optional(v.number()),
  }).index("by_workflow_event_id", ["workflow", "event", "eventId"]),

  /**
   * The transcripts of step runs that retention or `remove` deleted, each with the workflow, task and id of its run, oldest
   * first, until the organization's `releaseFiles` hook takes them (`releasedFiles.ts`). Written only for a workflow
   * registered with that hook. A file 8.6.0 queued has no run.
   */
  releasedFiles: defineTable({ workflow: v.string(), task: v.string(), ref: v.string(), run: v.optional(v.string()) }),

  /**
   * The task that holds each key a step claimed (`keyClaims.ts`), one row per key of a workflow. The task's
   * `claimedKeys` lists the same keys, written in the same transaction.
   */
  keyClaims: defineTable({ workflow: v.string(), key: v.string(), task: v.id("tasks") }).index("by_key", ["workflow", "key"]),

  /**
   * First-party worker pool device registry (`workerPool.ts`). One row per registered `(owner, deviceId)` with
   * explicit caller identity supplied by the trusted org/platform wrapper.
   */
  workerPoolDevices: defineTable({
    owner: v.string(),
    deviceId: v.string(),
    runnerGroup: v.string(),
    image: v.optional(v.string()),
    steps: v.array(workerPoolStepValidator),
    maxConcurrency: v.number(),
    activeCount: v.number(),
    state: workerPoolStateValidator,
    available: v.boolean(),
    warmKeys: v.array(v.string()),
    ttlMs: v.number(),
    lastAssignedAt: v.number(),
    registeredAt: v.number(),
    deviceName: v.optional(v.string()),
  })
    .index("by_owner_device", ["owner", "deviceId"])
    .index("by_device", ["deviceId"])
    .index("by_group_available_assigned", ["runnerGroup", "available", "lastAssignedAt"])
    .index("by_group_state", ["runnerGroup", "state"]),

  /**
   * Isolated per-device heartbeat rows (`workerPool.ts`). Kept separate from `workerPoolDevices` and `workerPoolTasks`
   * so ~60s idle heartbeats across 50+ workers touch only their own row with zero OCC retries against pool/task writes.
   */
  workerPoolHeartbeats: defineTable({
    owner: v.string(),
    deviceId: v.string(),
    state: workerPoolStateValidator,
    ttlMs: v.number(),
    heartbeatAt: v.number(),
    expiresAt: v.number(),
    expiryScheduled: v.boolean(),
  })
    .index("by_owner_device", ["owner", "deviceId"])
    .index("by_expires_at", ["expiresAt"]),

  /**
   * O(1) indexed eligible-worker lookup per `(runnerGroup, stepKey)` where `stepKey` is `"*"` for a wildcard worker or
   * `"<workflow>\0<step>"` for an explicit step allowlist. Prevents stranding capable workers behind scan caps.
   */
  workerPoolEligibility: defineTable({
    runnerGroup: v.string(),
    stepKey: v.string(),
    available: v.boolean(),
    lastAssignedAt: v.number(),
    owner: v.string(),
    deviceId: v.string(),
  })
    .index("by_group_step_available_assigned", ["runnerGroup", "stepKey", "available", "lastAssignedAt"])
    .index("by_owner_device", ["owner", "deviceId"]),

  /**
   * O(1) indexed warm-key affinity lookup per `(runnerGroup, warmKey)` (at most `MAX_WARM_KEYS = 32` rows per device).
   */
  workerPoolWarmKeys: defineTable({
    runnerGroup: v.string(),
    warmKey: v.string(),
    available: v.boolean(),
    lastAssignedAt: v.number(),
    owner: v.string(),
    deviceId: v.string(),
  })
    .index("by_group_key_available_assigned", ["runnerGroup", "warmKey", "available", "lastAssignedAt"])
    .index("by_owner_device", ["owner", "deviceId"]),

  /**
   * First-party worker pool task assignments and queue (`workerPool.ts`), indexed for O(1) FIFO dispatch, O(1) warm-key
   * preference with 60s starvation guard, reactive per-device `assignedTasks` queries, and 20s claim-timeout failover.
   */
  workerPoolTasks: defineTable({
    runnerGroup: v.string(),
    workflow: v.string(),
    step: v.string(),
    taskId: v.string(),
    affinityKey: v.optional(v.string()),
    payload: v.optional(v.any()),
    status: workerPoolTaskStatusValidator,
    enqueuedAt: v.number(),
    assignmentGeneration: v.number(),
    claimTimeoutMs: v.number(),
    leaseMs: v.number(),
    assignedOwner: v.optional(v.string()),
    assignedDeviceId: v.optional(v.string()),
    assignedAt: v.optional(v.number()),
    claimDeadlineAt: v.optional(v.number()),
    claimedAt: v.optional(v.number()),
    leaseExpiresAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    error: v.optional(v.string()),
    claimTimeouts: v.number(),
    dedupKey: v.optional(v.string()),
  })
    .index("by_group_status_enqueued", ["runnerGroup", "status", "enqueuedAt"])
    .index("by_group_status_step_enqueued", ["runnerGroup", "status", "workflow", "step", "enqueuedAt"])
    .index("by_group_status_affinity_enqueued", ["runnerGroup", "status", "affinityKey", "enqueuedAt"])
    .index("by_assigned_owner_device_status", ["assignedOwner", "assignedDeviceId", "status"])
    .index("by_workflow_task", ["workflow", "taskId"])
    .index("by_workflow_task_step_status", ["workflow", "taskId", "step", "status"]),
});
