import { v, type Infer } from "convex/values";
import { MAX_WARM_KEYS } from "../affinity-branch";

/** Default worker heartbeat cadence (~60s). */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;

/** Default heartbeat expiry window (3x heartbeat cadence = 180s) before a worker is marked offline. */
export const DEFAULT_HEARTBEAT_TTL_MS = 180_000;

/** Minimum allowed heartbeat TTL (10s) to prevent aggressive expiry thrashing. */
export const MIN_HEARTBEAT_TTL_MS = 10_000;

/** Maximum allowed heartbeat TTL (15m). */
export const MAX_HEARTBEAT_TTL_MS = 15 * 60_000;

/** Automatic claim-timeout failover window (20s): unassigned/unclaimed tasks automatically reassign after this delay. */
export const DEFAULT_CLAIM_TIMEOUT_MS = 20_000;

/** Default execution lease duration once a worker claims an assigned task (120s). */
export const DEFAULT_POOL_LEASE_MS = 120_000;

/** Soft `warmKeys` affinity starvation guard (60s): a waiting task older than this is always dispatched FIFO. */
export const WARM_AFFINITY_STARVATION_GUARD_MS = 60_000;

/** Maximum explicit `(workflow, step)` pairs a single worker device may register. */
export const MAX_ELIGIBLE_STEPS = 64;

/** Maximum active (assigned + claimed) tasks safely released in one `unregister` transaction; above this is refused cleanly. */
export const MAX_UNREGISTER_TASKS = 64;

/** Maximum assigned tasks returned by one reactive `assignedTasks` query. */
export const MAX_ASSIGNED_TASKS_QUERY = 64;

/** Maximum concurrent tasks a single device may advertise. */
export const MAX_WORKER_CONCURRENCY = 64;

/** Maximum warm keys a worker device may advertise (re-exported from `affinity-branch`). */
export const MAX_POOL_WARM_KEYS = MAX_WARM_KEYS;

export const workerPoolStateValidator = v.union(v.literal("online"), v.literal("draining"), v.literal("offline"));
export type WorkerPoolState = Infer<typeof workerPoolStateValidator>;

export const workerPoolStepValidator = v.object({
  workflow: v.string(),
  step: v.string(),
});
export type WorkerPoolStep = Infer<typeof workerPoolStepValidator>;

export const workerPoolTaskStatusValidator = v.union(
  v.literal("queued"),
  v.literal("assigned"),
  v.literal("claimed"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled"),
);
export type WorkerPoolTaskStatus = Infer<typeof workerPoolTaskStatusValidator>;

/** Component args for `workerPool:register` (caller identity supplied by trusted org wrapper). */
export const workerPoolRegisterArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
  runnerGroup: v.string(),
  image: v.optional(v.string()),
  steps: v.optional(v.array(workerPoolStepValidator)),
  maxConcurrency: v.optional(v.number()),
  warmKeys: v.optional(v.array(v.string())),
  ttlMs: v.optional(v.number()),
  deviceName: v.optional(v.string()),
});

export const workerPoolRegisterResult = v.object({
  owner: v.string(),
  deviceId: v.string(),
  runnerGroup: v.string(),
  state: workerPoolStateValidator,
  maxConcurrency: v.number(),
  activeCount: v.number(),
  heartbeatAt: v.number(),
  expiresAt: v.number(),
  assignedTaskIds: v.array(v.string()),
});

/** Component args for `workerPool:heartbeat` (isolated per-device write when `warmKeys` is omitted). */
export const workerPoolHeartbeatArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
  ttlMs: v.optional(v.number()),
  warmKeys: v.optional(v.array(v.string())),
});

export const workerPoolHeartbeatResult = v.union(
  v.object({
    status: v.union(v.literal("online"), v.literal("draining")),
    heartbeatAt: v.number(),
    expiresAt: v.number(),
  }),
  v.object({
    status: v.union(v.literal("offline"), v.literal("notRegistered")),
  }),
);

export const workerPoolDrainArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
});

export const workerPoolDrainResult = v.union(
  v.object({
    status: v.literal("draining"),
    activeCount: v.number(),
  }),
  v.object({
    status: v.literal("notFound"),
  }),
);

export const workerPoolUnregisterArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
});

export const workerPoolUnregisterResult = v.union(
  v.object({
    status: v.literal("unregistered"),
    releasedTasks: v.number(),
  }),
  v.object({
    status: v.literal("notFound"),
    releasedTasks: v.number(),
  }),
);

export const workerPoolAssignedTasksArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
  runnerGroup: v.optional(v.string()),
});

export const workerPoolAssignedTaskValidator = v.object({
  poolTaskId: v.string(),
  taskId: v.string(),
  runnerGroup: v.string(),
  workflow: v.string(),
  step: v.string(),
  status: v.literal("assigned"),
  affinityKey: v.optional(v.string()),
  payload: v.optional(v.any()),
  enqueuedAt: v.number(),
  assignedAt: v.number(),
  claimDeadlineAt: v.number(),
  assignmentGeneration: v.number(),
});

export const workerPoolAssignedTasksResult = v.array(workerPoolAssignedTaskValidator);

export const workerPoolEnqueueTaskArgs = v.object({
  runnerGroup: v.string(),
  workflow: v.string(),
  step: v.string(),
  taskId: v.string(),
  affinityKey: v.optional(v.string()),
  payload: v.optional(v.any()),
  claimTimeoutMs: v.optional(v.number()),
  leaseMs: v.optional(v.number()),
  /** Optional engine attempt key distinguishing a new step visit from an in-flight claimed run of the same `(workflow, taskId, step)`. */
  dedupKey: v.optional(v.string()),
});

export const workerPoolEnqueueTaskResult = v.object({
  poolTaskId: v.string(),
  status: v.union(v.literal("queued"), v.literal("assigned"), v.literal("claimed")),
  assignedOwner: v.optional(v.string()),
  assignedDeviceId: v.optional(v.string()),
  claimDeadlineAt: v.optional(v.number()),
});

export const workerPoolClaimTaskArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
  poolTaskId: v.string(),
  leaseMs: v.optional(v.number()),
});

export const workerPoolClaimTaskResult = v.union(
  v.object({
    status: v.literal("claimed"),
    poolTaskId: v.string(),
    taskId: v.string(),
    workflow: v.string(),
    step: v.string(),
    leaseExpiresAt: v.number(),
    affinityKey: v.optional(v.string()),
    payload: v.optional(v.any()),
  }),
  v.object({
    status: v.union(v.literal("notFound"), v.literal("notAssigned"), v.literal("expired")),
  }),
);

export const workerPoolCompleteTaskArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
  poolTaskId: v.string(),
  warmKeys: v.optional(v.array(v.string())),
});

export const workerPoolCompleteTaskResult = v.union(
  v.object({
    status: v.literal("completed"),
    nextAssignedTaskId: v.optional(v.string()),
  }),
  v.object({
    status: v.union(v.literal("notFound"), v.literal("notOwned")),
  }),
);

export const workerPoolFailTaskArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
  poolTaskId: v.string(),
  error: v.string(),
  requeue: v.optional(v.boolean()),
});

export const workerPoolFailTaskResult = v.union(
  v.object({
    status: v.union(v.literal("failed"), v.literal("requeued")),
    nextAssignedTaskId: v.optional(v.string()),
  }),
  v.object({
    status: v.union(v.literal("notFound"), v.literal("notOwned")),
  }),
);

export const workerPoolGetWorkerArgs = v.object({
  owner: v.string(),
  deviceId: v.string(),
});

export const workerPoolWorkerSummaryValidator = v.object({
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
  heartbeatAt: v.number(),
  expiresAt: v.number(),
  lastAssignedAt: v.number(),
  deviceName: v.optional(v.string()),
});

export const workerPoolGetWorkerResult = v.union(v.null(), workerPoolWorkerSummaryValidator);
