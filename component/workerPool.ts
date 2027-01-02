import { ConvexError, type Infer, v } from "convex/values";
import { Array as Arr, Option } from "effect";
import { MAX_AFFINITY_KEY_LEN } from "../src/affinity-branch";
import { isTrue, optionalField } from "../src/optional-field";
import {
  DEFAULT_CLAIM_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_TTL_MS,
  DEFAULT_POOL_LEASE_MS,
  MAX_ASSIGNED_TASKS_QUERY,
  MAX_ELIGIBLE_STEPS,
  MAX_HEARTBEAT_TTL_MS,
  MAX_POOL_WARM_KEYS,
  MAX_UNREGISTER_TASKS,
  MAX_WORKER_CONCURRENCY,
  MIN_HEARTBEAT_TTL_MS,
  WARM_AFFINITY_STARVATION_GUARD_MS,
  workerPoolAssignedTasksArgs,
  workerPoolAssignedTasksResult,
  workerPoolClaimTaskArgs,
  workerPoolClaimTaskResult,
  workerPoolCompleteTaskArgs,
  workerPoolCompleteTaskResult,
  workerPoolDrainArgs,
  workerPoolDrainResult,
  workerPoolEnqueueTaskArgs,
  workerPoolEnqueueTaskResult,
  workerPoolFailTaskArgs,
  workerPoolFailTaskResult,
  workerPoolGetWorkerArgs,
  workerPoolGetWorkerResult,
  workerPoolHeartbeatArgs,
  workerPoolHeartbeatResult,
  workerPoolRegisterArgs,
  workerPoolRegisterResult,
  workerPoolUnregisterArgs,
  workerPoolUnregisterResult,
  type WorkerPoolStep,
} from "../src/worker-pool/validators";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type DatabaseReader, type MutationCtx } from "./_generated/server";

type DeviceDoc = Doc<"workerPoolDevices">;
type HeartbeatDoc = Doc<"workerPoolHeartbeats">;
type PoolTaskDoc = Doc<"workerPoolTasks">;

interface OwnerDevice {
  readonly owner: string;
  readonly deviceId: string;
}

const WILDCARD_STEP_KEY = "*";
const MAX_IDENTIFIER_LEN = 200;
const MAX_WARM_MATCH_CANDIDATES = 8;
const MAX_STALE_RETRY_ATTEMPTS = 8;

const refusal = (tag: string, message: string): ConvexError<{ readonly tag: string; readonly message: string }> => new ConvexError({ tag, message });

const requireIdentifier = (label: string, value: string): string => {
  if (value.length === 0 || value.trim() !== value || value.length > MAX_IDENTIFIER_LEN) {
    throw refusal("InvalidWorkerPoolInput", `${label} must be a non-empty trimmed string of at most ${MAX_IDENTIFIER_LEN} characters`);
  }
  return value;
};

const stepKeyOf = (workflow: string, step: string): string => `${workflow}\0${step}`;

const normalizeTtlMs = (maybeTtlMs: Option.Option<number>): number => {
  const ttlMs = Option.getOrElse(maybeTtlMs, () => DEFAULT_HEARTBEAT_TTL_MS);
  if (!Number.isFinite(ttlMs) || !Number.isInteger(ttlMs) || ttlMs < MIN_HEARTBEAT_TTL_MS || ttlMs > MAX_HEARTBEAT_TTL_MS) {
    throw refusal("InvalidWorkerPoolInput", `ttlMs must be an integer between ${MIN_HEARTBEAT_TTL_MS} and ${MAX_HEARTBEAT_TTL_MS}`);
  }
  return ttlMs;
};

const normalizePositiveDuration = (label: string, maybeMs: Option.Option<number>, fallback: number): number => {
  const ms = Option.getOrElse(maybeMs, () => fallback);
  if (!Number.isFinite(ms) || !Number.isInteger(ms) || ms < 1_000 || ms > 24 * 60 * 60_000) {
    throw refusal("InvalidWorkerPoolInput", `${label} must be an integer between 1000 and ${24 * 60 * 60_000}`);
  }
  return ms;
};

const normalizeMaxConcurrency = (maybeMax: Option.Option<number>): number => {
  const maxConcurrency = Option.getOrElse(maybeMax, () => 1);
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > MAX_WORKER_CONCURRENCY) {
    throw refusal("InvalidWorkerPoolInput", `maxConcurrency must be an integer between 1 and ${MAX_WORKER_CONCURRENCY}`);
  }
  return maxConcurrency;
};

const normalizeSteps = (maybeSteps: Option.Option<ReadonlyArray<WorkerPoolStep>>): Array<WorkerPoolStep> => {
  if (Option.isNone(maybeSteps)) return [];
  const seen = new Set<string>();
  const normalized: Array<WorkerPoolStep> = [];
  for (const item of maybeSteps.value) {
    const workflow = requireIdentifier("step.workflow", item.workflow);
    const step = requireIdentifier("step.step", item.step);
    const key = stepKeyOf(workflow, step);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ workflow, step });
  }
  if (normalized.length > MAX_ELIGIBLE_STEPS) {
    throw refusal("TooManyEligibleSteps", `a worker may register at most ${MAX_ELIGIBLE_STEPS} explicit steps`);
  }
  return normalized;
};

const normalizeWarmKeys = (maybeWarmKeys: Option.Option<ReadonlyArray<string>>): Array<string> => {
  if (Option.isNone(maybeWarmKeys)) return [];
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const raw of maybeWarmKeys.value) {
    if (raw.length === 0 || raw.trim() !== raw || raw.length > MAX_AFFINITY_KEY_LEN) {
      throw refusal("InvalidWorkerPoolInput", `warmKey must be a non-empty trimmed string of at most ${MAX_AFFINITY_KEY_LEN} characters`);
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    normalized.push(raw);
    if (normalized.length >= MAX_POOL_WARM_KEYS) break;
  }
  return normalized;
};

const sameStringList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((value, index) => Option.contains(Arr.get(b, index), value));

const deviceServesStep = (device: Pick<DeviceDoc, "steps">, workflow: string, step: string): boolean =>
  device.steps.length === 0 || device.steps.some((one) => one.workflow === workflow && one.step === step);

const isSameOwnerDevice = (a: OwnerDevice, b: OwnerDevice): boolean => a.owner === b.owner && a.deviceId === b.deviceId;

const isAssignedTo = (task: PoolTaskDoc, owner: string, deviceId: string): boolean =>
  Option.contains(Option.fromUndefinedOr(task.assignedOwner), owner) && Option.contains(Option.fromUndefinedOr(task.assignedDeviceId), deviceId);

const findDevice = async (db: DatabaseReader, { owner, deviceId }: OwnerDevice): Promise<Option.Option<DeviceDoc>> =>
  Option.fromNullOr(
    await db
      .query("workerPoolDevices")
      .withIndex("by_owner_device", (q) => q.eq("owner", owner).eq("deviceId", deviceId))
      .unique(),
  );

const findHeartbeat = async (db: DatabaseReader, { owner, deviceId }: OwnerDevice): Promise<Option.Option<HeartbeatDoc>> =>
  Option.fromNullOr(
    await db
      .query("workerPoolHeartbeats")
      .withIndex("by_owner_device", (q) => q.eq("owner", owner).eq("deviceId", deviceId))
      .unique(),
  );

const deleteEligibilityIndexes = async (ctx: MutationCtx, { owner, deviceId }: OwnerDevice): Promise<void> => {
  const rows = await ctx.db
    .query("workerPoolEligibility")
    .withIndex("by_owner_device", (q) => q.eq("owner", owner).eq("deviceId", deviceId))
    .take(MAX_ELIGIBLE_STEPS + 2);
  for (const row of rows) await ctx.db.delete(row._id);
};

const replaceEligibilityIndexes = async (ctx: MutationCtx, device: DeviceDoc): Promise<void> => {
  await deleteEligibilityIndexes(ctx, device);
  if (device.state === "offline") return;
  const stepKeys = device.steps.length === 0 ? [WILDCARD_STEP_KEY] : device.steps.map(({ workflow, step }) => stepKeyOf(workflow, step));
  for (const stepKey of stepKeys) {
    await ctx.db.insert("workerPoolEligibility", {
      runnerGroup: device.runnerGroup,
      stepKey,
      available: device.available,
      lastAssignedAt: device.lastAssignedAt,
      owner: device.owner,
      deviceId: device.deviceId,
    });
  }
};

const deleteWarmKeyIndexes = async (ctx: MutationCtx, { owner, deviceId }: OwnerDevice): Promise<void> => {
  const rows = await ctx.db
    .query("workerPoolWarmKeys")
    .withIndex("by_owner_device", (q) => q.eq("owner", owner).eq("deviceId", deviceId))
    .take(MAX_POOL_WARM_KEYS + 2);
  for (const row of rows) await ctx.db.delete(row._id);
};

const replaceWarmKeyIndexes = async (ctx: MutationCtx, device: DeviceDoc): Promise<void> => {
  await deleteWarmKeyIndexes(ctx, device);
  if (device.state === "offline") return;
  for (const warmKey of device.warmKeys) {
    await ctx.db.insert("workerPoolWarmKeys", {
      runnerGroup: device.runnerGroup,
      warmKey,
      available: device.available,
      lastAssignedAt: device.lastAssignedAt,
      owner: device.owner,
      deviceId: device.deviceId,
    });
  }
};

const syncDeviceAvailabilityIndexes = async (ctx: MutationCtx, device: DeviceDoc): Promise<void> => {
  const eligibilityRows = await ctx.db
    .query("workerPoolEligibility")
    .withIndex("by_owner_device", (q) => q.eq("owner", device.owner).eq("deviceId", device.deviceId))
    .take(MAX_ELIGIBLE_STEPS + 2);
  for (const row of eligibilityRows) {
    await ctx.db.patch(row._id, { available: device.available, lastAssignedAt: device.lastAssignedAt });
  }
  const warmRows = await ctx.db
    .query("workerPoolWarmKeys")
    .withIndex("by_owner_device", (q) => q.eq("owner", device.owner).eq("deviceId", device.deviceId))
    .take(MAX_POOL_WARM_KEYS + 2);
  for (const row of warmRows) {
    await ctx.db.patch(row._id, { available: device.available, lastAssignedAt: device.lastAssignedAt });
  }
};

/** Resets a pool task back to `"queued"` cleanly (preserving `enqueuedAt` and incrementing `assignmentGeneration`). */
const resetTaskToQueued = async (ctx: MutationCtx, input: { readonly task: PoolTaskDoc; readonly incrementClaimTimeouts: boolean }): Promise<PoolTaskDoc> => {
  const { task } = input;
  const payload: unknown = task.payload;
  const nextDoc = {
    runnerGroup: task.runnerGroup,
    workflow: task.workflow,
    step: task.step,
    taskId: task.taskId,
    ...optionalField("affinityKey", Option.fromUndefinedOr(task.affinityKey)),
    ...optionalField("payload", Option.fromUndefinedOr(payload)),
    status: "queued" as const,
    enqueuedAt: task.enqueuedAt,
    assignmentGeneration: task.assignmentGeneration + 1,
    claimTimeoutMs: task.claimTimeoutMs,
    leaseMs: task.leaseMs,
    claimTimeouts: task.claimTimeouts + (input.incrementClaimTimeouts ? 1 : 0),
    ...optionalField("dedupKey", Option.fromUndefinedOr(task.dedupKey)),
  };
  await ctx.db.replace(task._id, nextDoc);
  return { ...task, ...nextDoc };
};

const releaseDeviceSlot = async (ctx: MutationCtx, target: OwnerDevice): Promise<Option.Option<DeviceDoc>> => {
  const maybeDevice = await findDevice(ctx.db, target);
  if (Option.isNone(maybeDevice)) return Option.none();
  const device = maybeDevice.value;
  const activeCount = Math.max(0, device.activeCount - 1);
  const available = device.state === "online" && activeCount < device.maxConcurrency;
  await ctx.db.patch(device._id, { activeCount, available });
  const updated: DeviceDoc = { ...device, activeCount, available };
  await syncDeviceAvailabilityIndexes(ctx, updated);
  return Option.some(updated);
};

const assignTaskToDevice = async (
  ctx: MutationCtx,
  input: { readonly task: PoolTaskDoc; readonly device: DeviceDoc; readonly now: number },
): Promise<{ readonly device: DeviceDoc; readonly claimDeadlineAt: number }> => {
  const { task, device, now } = input;
  const activeCount = device.activeCount + 1;
  const available = device.state === "online" && activeCount < device.maxConcurrency;
  await ctx.db.patch(device._id, { activeCount, available, lastAssignedAt: now });
  const updatedDevice: DeviceDoc = { ...device, activeCount, available, lastAssignedAt: now };
  await syncDeviceAvailabilityIndexes(ctx, updatedDevice);

  const assignmentGeneration = task.assignmentGeneration + 1;
  const claimDeadlineAt = now + task.claimTimeoutMs;
  await ctx.db.patch(task._id, {
    status: "assigned",
    assignmentGeneration,
    assignedOwner: device.owner,
    assignedDeviceId: device.deviceId,
    assignedAt: now,
    claimDeadlineAt,
  });
  await ctx.scheduler.runAfter(task.claimTimeoutMs, internal.workerPool.expireClaim, {
    task: task._id,
    assignmentGeneration,
  });
  return { device: updatedDevice, claimDeadlineAt };
};

/** Marks a stale device offline, removes its availability indexes, and returns up to `MAX_UNREGISTER_TASKS` tasks to queue. */
const expireDeviceAndRequeue = async (
  ctx: MutationCtx,
  input: { readonly owner: string; readonly deviceId: string; readonly now: number },
): Promise<ReadonlyArray<PoolTaskDoc>> => {
  const target: OwnerDevice = { owner: input.owner, deviceId: input.deviceId };
  const maybeHb = await findHeartbeat(ctx.db, target);
  if (Option.isSome(maybeHb)) {
    await ctx.db.patch(maybeHb.value._id, { state: "offline", expiryScheduled: false });
  }
  const maybeDevice = await findDevice(ctx.db, target);
  if (Option.isSome(maybeDevice)) {
    await ctx.db.patch(maybeDevice.value._id, { state: "offline", available: false, activeCount: 0 });
  }
  await deleteEligibilityIndexes(ctx, target);
  await deleteWarmKeyIndexes(ctx, target);

  const assigned = await ctx.db
    .query("workerPoolTasks")
    .withIndex("by_assigned_owner_device_status", (q) => q.eq("assignedOwner", input.owner).eq("assignedDeviceId", input.deviceId).eq("status", "assigned"))
    .take(MAX_UNREGISTER_TASKS + 1);
  const claimed = await ctx.db
    .query("workerPoolTasks")
    .withIndex("by_assigned_owner_device_status", (q) => q.eq("assignedOwner", input.owner).eq("assignedDeviceId", input.deviceId).eq("status", "claimed"))
    .take(MAX_UNREGISTER_TASKS + 1);
  const all = [...assigned, ...claimed];
  const batch = all.slice(0, MAX_UNREGISTER_TASKS);
  const requeued: Array<PoolTaskDoc> = [];
  for (const task of batch) {
    requeued.push(await resetTaskToQueued(ctx, { task, incrementClaimTimeouts: false }));
  }
  if (all.length > MAX_UNREGISTER_TASKS) {
    await ctx.scheduler.runAfter(0, internal.workerPool.expireWorker, target);
  }
  return requeued;
};

/**
 * O(1) indexed eligible-worker matcher for a task:
 * 1. Prefers an available warm worker via `workerPoolWarmKeys.by_group_key_available_assigned` when `affinityKey` is set.
 * 2. Falls back immediately to the least-recently-assigned available worker via `workerPoolEligibility.by_group_step_available_assigned`
 *    (checking both explicit `<workflow>\0<step>` and wildcard `"*"`), never stranding workers behind scan caps.
 * 3. Expires stale workers on-demand if their heartbeat already passed `expiresAt`.
 */
const findEligibleWorkerForTask = async (
  ctx: MutationCtx,
  input: {
    readonly runnerGroup: string;
    readonly workflow: string;
    readonly step: string;
    readonly maybeAffinityKey: Option.Option<string>;
    readonly now: number;
    readonly maybeExclude: Option.Option<OwnerDevice>;
  },
): Promise<Option.Option<DeviceDoc>> => {
  const { runnerGroup, workflow, step, maybeAffinityKey, now, maybeExclude } = input;
  const isExcluded = (candidate: OwnerDevice): boolean => Option.exists(maybeExclude, (excluded) => isSameOwnerDevice(excluded, candidate));

  for (let attempt = 0; attempt < MAX_STALE_RETRY_ATTEMPTS; attempt++) {
    let expiredAny = false;

    if (Option.isSome(maybeAffinityKey)) {
      const warmCandidates = await ctx.db
        .query("workerPoolWarmKeys")
        .withIndex("by_group_key_available_assigned", (q) => q.eq("runnerGroup", runnerGroup).eq("warmKey", maybeAffinityKey.value).eq("available", true))
        .take(MAX_WARM_MATCH_CANDIDATES);
      for (const warm of warmCandidates) {
        if (isExcluded(warm)) continue;
        const maybeDevice = await findDevice(ctx.db, warm);
        if (Option.isNone(maybeDevice) || maybeDevice.value.state !== "online" || !maybeDevice.value.available) continue;
        if (!deviceServesStep(maybeDevice.value, workflow, step)) continue;
        const maybeHb = await findHeartbeat(ctx.db, warm);
        if (Option.isNone(maybeHb) || maybeHb.value.expiresAt <= now) {
          await expireDeviceAndRequeue(ctx, { owner: warm.owner, deviceId: warm.deviceId, now });
          expiredAny = true;
          break;
        }
        return maybeDevice;
      }
      if (expiredAny) continue;
    }

    const fetchCount = Option.isSome(maybeExclude) ? 2 : 1;
    const explicitCandidates = await ctx.db
      .query("workerPoolEligibility")
      .withIndex("by_group_step_available_assigned", (q) => q.eq("runnerGroup", runnerGroup).eq("stepKey", stepKeyOf(workflow, step)).eq("available", true))
      .take(fetchCount);
    const wildcardCandidates = await ctx.db
      .query("workerPoolEligibility")
      .withIndex("by_group_step_available_assigned", (q) => q.eq("runnerGroup", runnerGroup).eq("stepKey", WILDCARD_STEP_KEY).eq("available", true))
      .take(fetchCount);

    const eligible = [...explicitCandidates, ...wildcardCandidates]
      .filter((candidate) => !isExcluded(candidate))
      .toSorted((a, b) => a.lastAssignedAt - b.lastAssignedAt || (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));

    const maybeChosen = Arr.head(eligible);
    if (Option.isNone(maybeChosen)) return Option.none();
    const chosen = maybeChosen.value;
    const maybeDevice = await findDevice(ctx.db, chosen);
    if (Option.isNone(maybeDevice) || maybeDevice.value.state !== "online" || !maybeDevice.value.available) {
      await deleteEligibilityIndexes(ctx, chosen);
      continue;
    }
    const maybeHb = await findHeartbeat(ctx.db, chosen);
    if (Option.isNone(maybeHb) || maybeHb.value.expiresAt <= now) {
      await expireDeviceAndRequeue(ctx, { owner: chosen.owner, deviceId: chosen.deviceId, now });
      continue;
    }
    return maybeDevice;
  }

  return Option.none();
};

const assignTaskToBestWorker = async (
  ctx: MutationCtx,
  input: { readonly task: PoolTaskDoc; readonly now: number; readonly maybeExclude: Option.Option<OwnerDevice> },
): Promise<Option.Option<{ readonly owner: string; readonly deviceId: string; readonly claimDeadlineAt: number }>> => {
  const maybeWorker = await findEligibleWorkerForTask(ctx, {
    runnerGroup: input.task.runnerGroup,
    workflow: input.task.workflow,
    step: input.task.step,
    maybeAffinityKey: Option.fromUndefinedOr(input.task.affinityKey),
    now: input.now,
    maybeExclude: input.maybeExclude,
  });
  if (Option.isNone(maybeWorker)) return Option.none();
  const { device, claimDeadlineAt } = await assignTaskToDevice(ctx, { task: input.task, device: maybeWorker.value, now: input.now });
  return Option.some({ owner: device.owner, deviceId: device.deviceId, claimDeadlineAt });
};

const isOlderTask = (a: PoolTaskDoc, b: PoolTaskDoc): boolean =>
  a.enqueuedAt < b.enqueuedAt || (a.enqueuedAt === b.enqueuedAt && a._creationTime < b._creationTime);

/**
 * O(1) indexed queued-task selector for a newly available worker, enforcing:
 * - Soft `warmKeys` preference when the oldest eligible queued task is `< WARM_AFFINITY_STARVATION_GUARD_MS` (60s) old.
 * - Strict FIFO fallback once the oldest eligible queued task reaches `>= 60s` wait time (starvation guard).
 */
const findNextTaskForDevice = async (ctx: MutationCtx, input: { readonly device: DeviceDoc; readonly now: number }): Promise<Option.Option<PoolTaskDoc>> => {
  const { device, now } = input;
  if (device.state !== "online" || !device.available) return Option.none();

  let maybeOldestEligible = Option.none<PoolTaskDoc>();
  if (device.steps.length === 0) {
    maybeOldestEligible = Option.fromNullOr(
      await ctx.db
        .query("workerPoolTasks")
        .withIndex("by_group_status_enqueued", (q) => q.eq("runnerGroup", device.runnerGroup).eq("status", "queued"))
        .first(),
    );
  } else {
    for (const { workflow, step } of device.steps) {
      const maybeHead = Option.fromNullOr(
        await ctx.db
          .query("workerPoolTasks")
          .withIndex("by_group_status_step_enqueued", (q) =>
            q.eq("runnerGroup", device.runnerGroup).eq("status", "queued").eq("workflow", workflow).eq("step", step),
          )
          .first(),
      );
      if (Option.isSome(maybeHead) && (Option.isNone(maybeOldestEligible) || isOlderTask(maybeHead.value, maybeOldestEligible.value))) {
        maybeOldestEligible = maybeHead;
      }
    }
  }
  if (Option.isNone(maybeOldestEligible)) return Option.none();

  const oldestWaitMs = now - maybeOldestEligible.value.enqueuedAt;
  if (oldestWaitMs >= WARM_AFFINITY_STARVATION_GUARD_MS || device.warmKeys.length === 0) {
    return maybeOldestEligible;
  }

  let maybeWarmMatch = Option.none<PoolTaskDoc>();
  const warmTake = device.steps.length === 0 ? 1 : 4;
  for (const warmKey of device.warmKeys) {
    const candidates = await ctx.db
      .query("workerPoolTasks")
      .withIndex("by_group_status_affinity_enqueued", (q) => q.eq("runnerGroup", device.runnerGroup).eq("status", "queued").eq("affinityKey", warmKey))
      .take(warmTake);
    for (const candidate of candidates) {
      if (!deviceServesStep(device, candidate.workflow, candidate.step)) continue;
      if (Option.isNone(maybeWarmMatch) || isOlderTask(candidate, maybeWarmMatch.value)) {
        maybeWarmMatch = Option.some(candidate);
      }
      break;
    }
  }
  return Option.orElse(maybeWarmMatch, () => maybeOldestEligible);
};

const dispatchQueuedTasksToDevice = async (
  ctx: MutationCtx,
  input: { readonly device: DeviceDoc; readonly now: number },
): Promise<{ readonly device: DeviceDoc; readonly assignedTaskIds: Array<string> }> => {
  let current = input.device;
  const assignedTaskIds: Array<string> = [];
  while (current.state === "online" && current.available && current.activeCount < current.maxConcurrency) {
    const maybeTask = await findNextTaskForDevice(ctx, { device: current, now: input.now });
    if (Option.isNone(maybeTask)) break;
    const assigned = await assignTaskToDevice(ctx, { task: maybeTask.value, device: current, now: input.now });
    current = assigned.device;
    assignedTaskIds.push(maybeTask.value.taskId);
  }
  return { device: current, assignedTaskIds };
};

const failoverUnclaimedTask = async (ctx: MutationCtx, input: { readonly task: PoolTaskDoc; readonly now: number }): Promise<void> => {
  const { task, now } = input;
  const maybePreviousOwner = Option.all({
    owner: Option.fromUndefinedOr(task.assignedOwner),
    deviceId: Option.fromUndefinedOr(task.assignedDeviceId),
  });
  if (Option.isSome(maybePreviousOwner)) {
    await releaseDeviceSlot(ctx, maybePreviousOwner.value);
  }
  const queuedTask = await resetTaskToQueued(ctx, { task, incrementClaimTimeouts: true });
  await assignTaskToBestWorker(ctx, { task: queuedTask, now, maybeExclude: maybePreviousOwner });
};

/**
 * Registers or updates a worker device in the first-party worker pool under explicit trusted `(owner, deviceId)`
 * identity. Immediately dispatches eligible queued tasks up to `maxConcurrency`, respecting warmKeys and the 60s
 * starvation guard.
 */
export const register = mutation({
  args: workerPoolRegisterArgs.fields,
  returns: workerPoolRegisterResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const runnerGroup = requireIdentifier("runnerGroup", args.runnerGroup);
    const maybeImage = Option.map(Option.fromUndefinedOr(args.image), (image) => requireIdentifier("image", image));
    const maybeDeviceName = Option.map(Option.fromUndefinedOr(args.deviceName), (name) => requireIdentifier("deviceName", name));
    const steps = normalizeSteps(Option.fromUndefinedOr(args.steps));
    const maxConcurrency = normalizeMaxConcurrency(Option.fromUndefinedOr(args.maxConcurrency));
    const warmKeys = normalizeWarmKeys(Option.fromUndefinedOr(args.warmKeys));
    const ttlMs = normalizeTtlMs(Option.fromUndefinedOr(args.ttlMs));
    const now = Date.now();
    const expiresAt = now + ttlMs;

    // Prevent cross-owner hijacking of an active deviceId.
    const existingByDevice = await ctx.db
      .query("workerPoolDevices")
      .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
      .take(4);
    for (const row of existingByDevice) {
      if (row.owner === owner) continue;
      if (row.state !== "offline") {
        const maybeOtherHb = await findHeartbeat(ctx.db, row);
        if (Option.isSome(maybeOtherHb) && maybeOtherHb.value.expiresAt > now) {
          throw refusal("DeviceOwnedByOther", `device ${deviceId} is currently registered to another owner`);
        }
        const requeued = await expireDeviceAndRequeue(ctx, { owner: row.owner, deviceId: row.deviceId, now });
        for (const task of requeued) {
          await assignTaskToBestWorker(ctx, { task, now, maybeExclude: Option.some({ owner: row.owner, deviceId: row.deviceId }) });
        }
      }
    }

    const maybeExisting = await findDevice(ctx.db, { owner, deviceId });
    let device: DeviceDoc;
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      const activeCount = existing.state === "offline" ? 0 : existing.activeCount;
      const available = activeCount < maxConcurrency;
      const nextDoc = {
        owner,
        deviceId,
        runnerGroup,
        ...optionalField("image", maybeImage),
        steps,
        maxConcurrency,
        activeCount,
        state: "online" as const,
        available,
        warmKeys,
        ttlMs,
        lastAssignedAt: existing.lastAssignedAt,
        registeredAt: existing.registeredAt,
        ...optionalField("deviceName", maybeDeviceName),
      };
      await ctx.db.replace(existing._id, nextDoc);
      device = { ...existing, ...nextDoc };
    } else {
      const newDoc = {
        owner,
        deviceId,
        runnerGroup,
        ...optionalField("image", maybeImage),
        steps,
        maxConcurrency,
        activeCount: 0,
        state: "online" as const,
        available: true,
        warmKeys,
        ttlMs,
        lastAssignedAt: 0,
        registeredAt: now,
        ...optionalField("deviceName", maybeDeviceName),
      };
      const id = await ctx.db.insert("workerPoolDevices", newDoc);
      device = { _id: id, _creationTime: now, ...newDoc };
    }

    const maybeHb = await findHeartbeat(ctx.db, { owner, deviceId });
    if (Option.isSome(maybeHb)) {
      const needsSchedule = !maybeHb.value.expiryScheduled;
      await ctx.db.patch(maybeHb.value._id, {
        state: "online",
        ttlMs,
        heartbeatAt: now,
        expiresAt,
        expiryScheduled: true,
      });
      if (needsSchedule) {
        await ctx.scheduler.runAfter(ttlMs, internal.workerPool.expireWorker, { owner, deviceId });
      }
    } else {
      await ctx.db.insert("workerPoolHeartbeats", {
        owner,
        deviceId,
        state: "online",
        ttlMs,
        heartbeatAt: now,
        expiresAt,
        expiryScheduled: true,
      });
      await ctx.scheduler.runAfter(ttlMs, internal.workerPool.expireWorker, { owner, deviceId });
    }

    await replaceEligibilityIndexes(ctx, device);
    await replaceWarmKeyIndexes(ctx, device);

    const dispatched = await dispatchQueuedTasksToDevice(ctx, { device, now });
    return {
      owner,
      deviceId,
      runnerGroup,
      state: dispatched.device.state,
      maxConcurrency: dispatched.device.maxConcurrency,
      activeCount: dispatched.device.activeCount,
      heartbeatAt: now,
      expiresAt,
      assignedTaskIds: dispatched.assignedTaskIds,
    };
  },
});

/**
 * Isolated per-device ~60s heartbeat.
 * When `warmKeys` is omitted (standard idle heartbeat), reads and writes ONLY this device's single row in
 * `workerPoolHeartbeats` — zero reads or writes on `workerPoolDevices`, `workerPoolTasks`, or index tables, so 50+
 * concurrent idle workers experience zero OCC retries against each other or against active task dispatch.
 */
export const heartbeat = mutation({
  args: workerPoolHeartbeatArgs.fields,
  returns: workerPoolHeartbeatResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeHb = await findHeartbeat(ctx.db, { owner, deviceId });
    if (Option.isNone(maybeHb)) return { status: "notRegistered" as const };
    const hb = maybeHb.value;
    if (hb.state === "offline") return { status: "offline" as const };

    const now = Date.now();
    const ttlMs = Option.isSome(Option.fromUndefinedOr(args.ttlMs)) ? normalizeTtlMs(Option.fromUndefinedOr(args.ttlMs)) : hb.ttlMs;
    const expiresAt = now + ttlMs;
    await ctx.db.patch(hb._id, { ttlMs, heartbeatAt: now, expiresAt });

    const maybeWarmKeys = Option.fromUndefinedOr(args.warmKeys);
    if (Option.isSome(maybeWarmKeys)) {
      const normalized = normalizeWarmKeys(maybeWarmKeys);
      const maybeDevice = await findDevice(ctx.db, { owner, deviceId });
      if (Option.isSome(maybeDevice) && !sameStringList(maybeDevice.value.warmKeys, normalized)) {
        const updated: DeviceDoc = { ...maybeDevice.value, warmKeys: normalized };
        await ctx.db.patch(updated._id, { warmKeys: normalized });
        await replaceWarmKeyIndexes(ctx, updated);
      }
    }

    return { status: hb.state, heartbeatAt: now, expiresAt };
  },
});

/** Marks `(owner, deviceId)` as draining: active tasks continue to completion, no new tasks are assigned. */
export const drain = mutation({
  args: workerPoolDrainArgs.fields,
  returns: workerPoolDrainResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeDevice = await findDevice(ctx.db, { owner, deviceId });
    if (Option.isNone(maybeDevice)) return { status: "notFound" as const };
    const device = maybeDevice.value;
    const updated: DeviceDoc = { ...device, state: "draining", available: false };
    await ctx.db.patch(device._id, { state: "draining", available: false });
    const maybeHb = await findHeartbeat(ctx.db, { owner, deviceId });
    if (Option.isSome(maybeHb)) {
      await ctx.db.patch(maybeHb.value._id, { state: "draining" });
    }
    await syncDeviceAvailabilityIndexes(ctx, updated);
    return { status: "draining" as const, activeCount: device.activeCount };
  },
});

/**
 * Unregisters `(owner, deviceId)` safely with strictly bounded reads (`MAX_UNREGISTER_TASKS`).
 * Returns all assigned and running tasks to the queue and dispatches them to the next eligible workers.
 * Refuses cleanly with `UnregisterTooManyTasks` if the device holds more than `MAX_UNREGISTER_TASKS` active tasks.
 */
export const unregister = mutation({
  args: workerPoolUnregisterArgs.fields,
  returns: workerPoolUnregisterResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeDevice = await findDevice(ctx.db, { owner, deviceId });
    if (Option.isNone(maybeDevice)) return { status: "notFound" as const, releasedTasks: 0 };

    const assigned = await ctx.db
      .query("workerPoolTasks")
      .withIndex("by_assigned_owner_device_status", (q) => q.eq("assignedOwner", owner).eq("assignedDeviceId", deviceId).eq("status", "assigned"))
      .take(MAX_UNREGISTER_TASKS + 1);
    const claimed = await ctx.db
      .query("workerPoolTasks")
      .withIndex("by_assigned_owner_device_status", (q) => q.eq("assignedOwner", owner).eq("assignedDeviceId", deviceId).eq("status", "claimed"))
      .take(MAX_UNREGISTER_TASKS + 1);
    const active = [...assigned, ...claimed];
    if (active.length > MAX_UNREGISTER_TASKS) {
      throw refusal(
        "UnregisterTooManyTasks",
        `device ${deviceId} holds more than ${MAX_UNREGISTER_TASKS} active tasks; drain or complete tasks before unregistering`,
      );
    }

    await deleteEligibilityIndexes(ctx, { owner, deviceId });
    await deleteWarmKeyIndexes(ctx, { owner, deviceId });
    const maybeHb = await findHeartbeat(ctx.db, { owner, deviceId });
    if (Option.isSome(maybeHb)) await ctx.db.delete(maybeHb.value._id);
    await ctx.db.delete(maybeDevice.value._id);

    const now = Date.now();
    for (const task of active) {
      const requeued = await resetTaskToQueued(ctx, { task, incrementClaimTimeouts: false });
      await assignTaskToBestWorker(ctx, { task: requeued, now, maybeExclude: Option.none() });
    }
    return { status: "unregistered" as const, releasedTasks: active.length };
  },
});

/**
 * Reactive per-device `assignedTasks` live query strictly filtered to the authenticated caller's `(owner, deviceId)`.
 * Subscribing to this query eliminates 5s polling and cross-worker thundering-herd races.
 */
export const assignedTasks = query({
  args: workerPoolAssignedTasksArgs.fields,
  returns: workerPoolAssignedTasksResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeRunnerGroup = Option.fromUndefinedOr(args.runnerGroup);
    const rows = await ctx.db
      .query("workerPoolTasks")
      .withIndex("by_assigned_owner_device_status", (q) => q.eq("assignedOwner", owner).eq("assignedDeviceId", deviceId).eq("status", "assigned"))
      .take(MAX_ASSIGNED_TASKS_QUERY);
    return rows
      .filter((row) => Option.match(maybeRunnerGroup, { onNone: () => true, onSome: (group) => row.runnerGroup === group }))
      .map((row) => {
        const payload: unknown = row.payload;
        return {
          poolTaskId: row._id,
          taskId: row.taskId,
          runnerGroup: row.runnerGroup,
          workflow: row.workflow,
          step: row.step,
          status: "assigned" as const,
          ...optionalField("affinityKey", Option.fromUndefinedOr(row.affinityKey)),
          ...optionalField("payload", Option.fromUndefinedOr(payload)),
          enqueuedAt: row.enqueuedAt,
          assignedAt: Option.getOrElse(Option.fromUndefinedOr(row.assignedAt), () => row.enqueuedAt),
          claimDeadlineAt: Option.getOrElse(Option.fromUndefinedOr(row.claimDeadlineAt), () => row.enqueuedAt + row.claimTimeoutMs),
          assignmentGeneration: row.assignmentGeneration,
        };
      });
  },
});

/**
 * Finds an active (`queued`, `assigned`, or `claimed`) pool task for `(workflow, taskId, step)` in O(1) indexed lookups
 * so repeated admission checks never create duplicate pool tasks.
 */
const findActivePoolTask = async (
  db: DatabaseReader,
  input: { readonly workflow: string; readonly taskId: string; readonly step: string; readonly maybeDedupKey: Option.Option<string> },
): Promise<Option.Option<PoolTaskDoc>> => {
  for (const status of ["queued", "assigned"] as const) {
    const maybeWaiting = Option.fromNullOr(
      await db
        .query("workerPoolTasks")
        .withIndex("by_workflow_task_step_status", (q) =>
          q.eq("workflow", input.workflow).eq("taskId", input.taskId).eq("step", input.step).eq("status", status),
        )
        .first(),
    );
    if (Option.isSome(maybeWaiting)) return maybeWaiting;
  }
  const maybeClaimed = Option.fromNullOr(
    await db
      .query("workerPoolTasks")
      .withIndex("by_workflow_task_step_status", (q) =>
        q.eq("workflow", input.workflow).eq("taskId", input.taskId).eq("step", input.step).eq("status", "claimed"),
      )
      .first(),
  );
  if (Option.isNone(maybeClaimed)) return Option.none();
  const claimed = maybeClaimed.value;
  const maybeExistingKey = Option.fromUndefinedOr(claimed.dedupKey);
  if (Option.isSome(input.maybeDedupKey) && Option.isSome(maybeExistingKey) && input.maybeDedupKey.value !== maybeExistingKey.value) {
    // Distinct engine attempt key (e.g. self-loop or 0ms retry while the prior attempt's completeTask/failTask is still in flight).
    return Option.none();
  }
  return maybeClaimed;
};

/**
 * Enqueues a task for `(runnerGroup, workflow, step)` and performs O(1) indexed eligible-worker matching (warm first,
 * cold fallback), scheduling 20-second automatic claim-timeout failover when assigned.
 *
 * Idempotent on active `(workflow, taskId, step)` tasks (`queued`, `assigned`, or same-attempt `claimed`) so repeated
 * admission checks never create duplicate pool tasks.
 */
export const enqueueTask = mutation({
  args: workerPoolEnqueueTaskArgs.fields,
  returns: workerPoolEnqueueTaskResult,
  handler: async (ctx, args): Promise<Infer<typeof workerPoolEnqueueTaskResult>> => {
    const runnerGroup = requireIdentifier("runnerGroup", args.runnerGroup);
    const workflow = requireIdentifier("workflow", args.workflow);
    const step = requireIdentifier("step", args.step);
    const taskId = requireIdentifier("taskId", args.taskId);
    const maybeAffinityKey = Option.map(Option.fromUndefinedOr(args.affinityKey), (key) => {
      if (key.length === 0 || key.trim() !== key || key.length > MAX_AFFINITY_KEY_LEN) {
        throw refusal("InvalidWorkerPoolInput", `affinityKey must be a non-empty trimmed string of at most ${MAX_AFFINITY_KEY_LEN} characters`);
      }
      return key;
    });
    const maybeDedupKey = Option.map(Option.fromUndefinedOr(args.dedupKey), (key) => requireIdentifier("dedupKey", key));
    const claimTimeoutMs = normalizePositiveDuration("claimTimeoutMs", Option.fromUndefinedOr(args.claimTimeoutMs), DEFAULT_CLAIM_TIMEOUT_MS);
    const leaseMs = normalizePositiveDuration("leaseMs", Option.fromUndefinedOr(args.leaseMs), DEFAULT_POOL_LEASE_MS);

    const maybeExisting = await findActivePoolTask(ctx.db, { workflow, taskId, step, maybeDedupKey });
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      if (existing.status === "assigned") {
        return {
          poolTaskId: existing._id,
          status: "assigned" as const,
          ...optionalField("assignedOwner", Option.fromUndefinedOr(existing.assignedOwner)),
          ...optionalField("assignedDeviceId", Option.fromUndefinedOr(existing.assignedDeviceId)),
          ...optionalField("claimDeadlineAt", Option.fromUndefinedOr(existing.claimDeadlineAt)),
        };
      }
      if (existing.status === "claimed") {
        return {
          poolTaskId: existing._id,
          status: "claimed" as const,
          ...optionalField("assignedOwner", Option.fromUndefinedOr(existing.assignedOwner)),
          ...optionalField("assignedDeviceId", Option.fromUndefinedOr(existing.assignedDeviceId)),
        };
      }
      return { poolTaskId: existing._id, status: "queued" as const };
    }

    const now = Date.now();
    const payload: unknown = args.payload;
    const doc = {
      runnerGroup,
      workflow,
      step,
      taskId,
      ...optionalField("affinityKey", maybeAffinityKey),
      ...optionalField("payload", Option.fromUndefinedOr(payload)),
      status: "queued" as const,
      enqueuedAt: now,
      assignmentGeneration: 0,
      claimTimeoutMs,
      leaseMs,
      claimTimeouts: 0,
      ...optionalField("dedupKey", maybeDedupKey),
    };
    const id = await ctx.db.insert("workerPoolTasks", doc);
    const inserted: PoolTaskDoc = { _id: id, _creationTime: now, ...doc };
    const maybeAssigned = await assignTaskToBestWorker(ctx, { task: inserted, now, maybeExclude: Option.none() });
    if (Option.isNone(maybeAssigned)) {
      return { poolTaskId: id, status: "queued" as const };
    }
    return {
      poolTaskId: id,
      status: "assigned" as const,
      assignedOwner: maybeAssigned.value.owner,
      assignedDeviceId: maybeAssigned.value.deviceId,
      claimDeadlineAt: maybeAssigned.value.claimDeadlineAt,
    };
  },
});

/** Claims an assigned task for `(owner, deviceId)` before its 20-second claim-timeout failover deadline. */
export const claimTask = mutation({
  args: workerPoolClaimTaskArgs.fields,
  returns: workerPoolClaimTaskResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("workerPoolTasks", args.poolTaskId));
    if (Option.isNone(maybeId)) return { status: "notFound" as const };
    const maybeTask = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeTask)) return { status: "notFound" as const };
    const task = maybeTask.value;
    if (task.status !== "assigned" || !isAssignedTo(task, owner, deviceId)) {
      return { status: "notAssigned" as const };
    }
    const now = Date.now();
    if (Option.exists(Option.fromUndefinedOr(task.claimDeadlineAt), (deadline) => deadline <= now)) {
      await failoverUnclaimedTask(ctx, { task, now });
      return { status: "expired" as const };
    }
    const leaseMs = normalizePositiveDuration("leaseMs", Option.fromUndefinedOr(args.leaseMs), task.leaseMs);
    const leaseExpiresAt = now + leaseMs;
    await ctx.db.patch(task._id, {
      status: "claimed",
      claimedAt: now,
      leaseExpiresAt,
    });
    await ctx.scheduler.runAfter(leaseMs, internal.workerPool.expireLease, {
      task: task._id,
      assignmentGeneration: task.assignmentGeneration,
    });
    const payload: unknown = task.payload;
    return {
      status: "claimed" as const,
      poolTaskId: task._id,
      taskId: task.taskId,
      workflow: task.workflow,
      step: task.step,
      leaseExpiresAt,
      ...optionalField("affinityKey", Option.fromUndefinedOr(task.affinityKey)),
      ...optionalField("payload", Option.fromUndefinedOr(payload)),
    };
  },
});

/** Completes a claimed task owned by `(owner, deviceId)`, releases capacity, and dispatches the next eligible task. */
export const completeTask = mutation({
  args: workerPoolCompleteTaskArgs.fields,
  returns: workerPoolCompleteTaskResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("workerPoolTasks", args.poolTaskId));
    if (Option.isNone(maybeId)) return { status: "notFound" as const };
    const maybeTask = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeTask)) return { status: "notFound" as const };
    const task = maybeTask.value;
    if (task.status !== "claimed" || !isAssignedTo(task, owner, deviceId)) {
      return { status: "notOwned" as const };
    }
    const now = Date.now();
    await ctx.db.patch(task._id, { status: "completed", completedAt: now });

    const maybeReleased = await releaseDeviceSlot(ctx, { owner, deviceId });
    if (Option.isNone(maybeReleased)) return { status: "completed" as const };
    let device = maybeReleased.value;

    const maybeWarmKeys = Option.fromUndefinedOr(args.warmKeys);
    if (Option.isSome(maybeWarmKeys)) {
      const normalized = normalizeWarmKeys(maybeWarmKeys);
      if (!sameStringList(device.warmKeys, normalized)) {
        device = { ...device, warmKeys: normalized };
        await ctx.db.patch(device._id, { warmKeys: normalized });
        await replaceWarmKeyIndexes(ctx, device);
      }
    }

    const dispatched = await dispatchQueuedTasksToDevice(ctx, { device, now });
    return {
      status: "completed" as const,
      ...optionalField("nextAssignedTaskId", Arr.head(dispatched.assignedTaskIds)),
    };
  },
});

/** Fails or releases a task owned by `(owner, deviceId)`, frees capacity, and dispatches the next eligible task. */
export const failTask = mutation({
  args: workerPoolFailTaskArgs.fields,
  returns: workerPoolFailTaskResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("workerPoolTasks", args.poolTaskId));
    if (Option.isNone(maybeId)) return { status: "notFound" as const };
    const maybeTask = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeTask)) return { status: "notFound" as const };
    const task = maybeTask.value;
    if ((task.status !== "claimed" && task.status !== "assigned") || !isAssignedTo(task, owner, deviceId)) {
      return { status: "notOwned" as const };
    }
    const now = Date.now();
    const shouldRequeue = isTrue(Option.fromUndefinedOr(args.requeue));
    const maybeReleased = await releaseDeviceSlot(ctx, { owner, deviceId });

    if (shouldRequeue) {
      const requeued = await resetTaskToQueued(ctx, { task, incrementClaimTimeouts: false });
      await assignTaskToBestWorker(ctx, { task: requeued, now, maybeExclude: Option.some({ owner, deviceId }) });
      if (Option.isNone(maybeReleased)) return { status: "requeued" as const };
      const dispatched = await dispatchQueuedTasksToDevice(ctx, { device: maybeReleased.value, now });
      return {
        status: "requeued" as const,
        ...optionalField("nextAssignedTaskId", Arr.head(dispatched.assignedTaskIds)),
      };
    }

    await ctx.db.patch(task._id, { status: "failed", completedAt: now, error: args.error });
    if (Option.isNone(maybeReleased)) return { status: "failed" as const };
    const dispatched = await dispatchQueuedTasksToDevice(ctx, { device: maybeReleased.value, now });
    return {
      status: "failed" as const,
      ...optionalField("nextAssignedTaskId", Arr.head(dispatched.assignedTaskIds)),
    };
  },
});

/** Reads one worker's current registration and heartbeat state by explicit `(owner, deviceId)`. */
export const getWorker = query({
  args: workerPoolGetWorkerArgs.fields,
  returns: workerPoolGetWorkerResult,
  handler: async (ctx, args) => {
    const owner = requireIdentifier("owner", args.owner);
    const deviceId = requireIdentifier("deviceId", args.deviceId);
    const maybeDevice = await findDevice(ctx.db, { owner, deviceId });
    if (Option.isNone(maybeDevice)) return;
    const device = maybeDevice.value;
    const maybeHb = await findHeartbeat(ctx.db, { owner, deviceId });
    return {
      owner: device.owner,
      deviceId: device.deviceId,
      runnerGroup: device.runnerGroup,
      ...optionalField("image", Option.fromUndefinedOr(device.image)),
      steps: device.steps,
      maxConcurrency: device.maxConcurrency,
      activeCount: device.activeCount,
      state: device.state,
      available: device.available,
      warmKeys: device.warmKeys,
      heartbeatAt: Option.match(maybeHb, { onNone: () => device.registeredAt, onSome: (hb) => hb.heartbeatAt }),
      expiresAt: Option.match(maybeHb, { onNone: () => device.registeredAt + device.ttlMs, onSome: (hb) => hb.expiresAt }),
      lastAssignedAt: device.lastAssignedAt,
      ...optionalField("deviceName", Option.fromUndefinedOr(device.deviceName)),
    };
  },
});

/**
 * Scheduled 20-second automatic claim-timeout failover.
 * If the assigned worker did not claim the task before `claimDeadlineAt`, releases its slot and reassigns the task to
 * the next eligible worker (or returns it to the queue preserving `enqueuedAt`).
 */
export const expireClaim = internalMutation({
  args: { task: v.id("workerPoolTasks"), assignmentGeneration: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeTask = Option.fromNullOr(await ctx.db.get(args.task));
    if (Option.isNone(maybeTask)) return;
    const task = maybeTask.value;
    if (task.status !== "assigned" || task.assignmentGeneration !== args.assignmentGeneration) return;
    await failoverUnclaimedTask(ctx, { task, now: Date.now() });
  },
});

/** Scheduled execution lease expiry for a claimed task; returns it to queue and dispatches the next eligible worker. */
export const expireLease = internalMutation({
  args: { task: v.id("workerPoolTasks"), assignmentGeneration: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeTask = Option.fromNullOr(await ctx.db.get(args.task));
    if (Option.isNone(maybeTask)) return;
    const task = maybeTask.value;
    if (task.status !== "claimed" || task.assignmentGeneration !== args.assignmentGeneration) return;
    const maybeOwner = Option.all({
      owner: Option.fromUndefinedOr(task.assignedOwner),
      deviceId: Option.fromUndefinedOr(task.assignedDeviceId),
    });
    if (Option.isSome(maybeOwner)) {
      await releaseDeviceSlot(ctx, maybeOwner.value);
    }
    const requeued = await resetTaskToQueued(ctx, { task, incrementClaimTimeouts: false });
    await assignTaskToBestWorker(ctx, { task: requeued, now: Date.now(), maybeExclude: maybeOwner });
  },
});

/**
 * Per-device scheduled stale worker expiry (zero full table scans).
 * Reads only this device's isolated `workerPoolHeartbeats` row: if the worker heartbeated recently (`expiresAt > now`),
 * reschedules itself for `expiresAt - now` without touching `workerPoolDevices`; if stale, marks the worker offline
 * and safely requeues and re-dispatches its active tasks in bounded batches.
 */
export const expireWorker = internalMutation({
  args: { owner: v.string(), deviceId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeHb = await findHeartbeat(ctx.db, args);
    if (Option.isNone(maybeHb) || maybeHb.value.state === "offline") return;
    const now = Date.now();
    if (maybeHb.value.expiresAt > now) {
      await ctx.scheduler.runAfter(maybeHb.value.expiresAt - now, internal.workerPool.expireWorker, args);
      return;
    }
    const requeued = await expireDeviceAndRequeue(ctx, { owner: args.owner, deviceId: args.deviceId, now });
    for (const task of requeued) {
      await assignTaskToBestWorker(ctx, { task, now, maybeExclude: Option.some(args) });
    }
  },
});

export type PoolTaskId = Id<"workerPoolTasks">;
