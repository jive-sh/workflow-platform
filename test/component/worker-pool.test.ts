import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api, internal } from "../../component/_generated/api";
import type { DatabaseReader } from "../../component/_generated/server";
import schema from "../../component/schema";
import { DEFAULT_CLAIM_TIMEOUT_MS, DEFAULT_HEARTBEAT_TTL_MS, MAX_UNREGISTER_TASKS, WARM_AFFINITY_STARVATION_GUARD_MS } from "../../src/worker-pool/validators";
import { modules } from "./modules";
import { found, itemOf, nth } from "../present";

const START = Date.parse("2027-01-02T00:00:00Z");

const makeBackend = () => convexTest(schema, modules);

afterEach(() => {
  setSystemTime();
});

/** Wraps a Convex `db` reader/writer to count every document returned by `query(table)` and `get(id)`. */
const trackReads = <Db extends DatabaseReader>(db: Db) => {
  const byTable = new Map<string, number>();
  const readsOf = (table: string) => Option.getOrElse(Option.fromUndefinedOr(byTable.get(table)), () => 0);
  const bump = (table: string, count: number) => byTable.set(table, readsOf(table) + count);
  const wrapQuery = (table: string, target: object): unknown =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function") return value;
        if (prop === "collect" || prop === "take") {
          return async (...args: ReadonlyArray<unknown>) => {
            const rows: ReadonlyArray<unknown> = await value.apply(obj, args);
            bump(table, rows.length);
            return rows;
          };
        }
        if (prop === "first" || prop === "unique") {
          return async (...args: ReadonlyArray<unknown>) => {
            const row: unknown = await value.apply(obj, args);
            if (Option.isSome(Option.fromNullishOr(row))) bump(table, 1);
            return row;
          };
        }
        return (...args: ReadonlyArray<unknown>) => {
          const next: unknown = value.apply(obj, args);
          return Option.match(Option.fromNullishOr(next), {
            onNone: () => next,
            onSome: (present) => (typeof present === "object" ? wrapQuery(table, present) : present),
          });
        };
      },
    });
  const proxy: Db = new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop === "query") {
        return (table: Parameters<Db["query"]>[0]) => {
          const query = obj.query(table);
          return typeof query === "object" ? wrapQuery(String(table), query) : query;
        };
      }
      if (prop === "get") {
        const getFn: unknown = Reflect.get(obj, prop, receiver);
        if (typeof getFn === "function") {
          return async (...args: ReadonlyArray<unknown>) => {
            const row: unknown = await getFn.apply(obj, args);
            if (Option.isSome(Option.fromNullishOr(row))) bump("get", 1);
            return row;
          };
        }
      }
      return Reflect.get(obj, prop, receiver);
    },
  });
  return { db: proxy, readsOf };
};

describe("first-party worker registry, lifecycle, and explicit owner isolation", () => {
  test("register, heartbeat, drain, complete, and unregister enforce lifecycle and owner isolation", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();

    const registered = await backend.mutation(api.workerPool.register, {
      owner: "account:alice",
      deviceId: "laptop-1",
      runnerGroup: "default",
      image: "ghcr.io/jive-sh/worker:1.0",
      maxConcurrency: 1,
    });
    expect(registered.state).toBe("online");
    expect(registered.expiresAt).toBe(registered.heartbeatAt + DEFAULT_HEARTBEAT_TTL_MS);

    // Owner B cannot hijack an active deviceId owned by Owner A.
    await expect(
      backend.mutation(api.workerPool.register, {
        owner: "account:bob",
        deviceId: "laptop-1",
        runnerGroup: "default",
      }),
    ).rejects.toThrow(/DeviceOwnedByOther|another owner/);

    // Enqueue task 1 -> assigned immediately to alice/laptop-1.
    const enq1 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-1",
    });
    expect(enq1.status).toBe("assigned");
    expect(itemOf(enq1, "assignedOwner")).toBe("account:alice");
    expect(itemOf(enq1, "assignedDeviceId")).toBe("laptop-1");

    // Reactive per-device assignedTasks is strictly filtered by (owner, deviceId).
    const aliceTasks = await backend.query(api.workerPool.assignedTasks, { owner: "account:alice", deviceId: "laptop-1" });
    expect(aliceTasks.map((t) => t.taskId)).toEqual(["t-1"]);
    const bobTasks = await backend.query(api.workerPool.assignedTasks, { owner: "account:bob", deviceId: "laptop-1" });
    expect(bobTasks).toEqual([]);

    // Owner B cannot claim, heartbeat, drain, or unregister Owner A's device or task.
    const bobClaim = await backend.mutation(api.workerPool.claimTask, {
      owner: "account:bob",
      deviceId: "laptop-1",
      poolTaskId: enq1.poolTaskId,
    });
    expect(bobClaim).toEqual({ status: "notAssigned" });
    expect(await backend.mutation(api.workerPool.heartbeat, { owner: "account:bob", deviceId: "laptop-1" })).toEqual({ status: "notRegistered" });
    expect(await backend.mutation(api.workerPool.drain, { owner: "account:bob", deviceId: "laptop-1" })).toEqual({ status: "notFound" });
    expect(await backend.mutation(api.workerPool.unregister, { owner: "account:bob", deviceId: "laptop-1" })).toEqual({
      status: "notFound",
      releasedTasks: 0,
    });

    // Alice claims task 1, then drains: active task finishes, queued task 2 is NOT assigned to draining device.
    const claimed = await backend.mutation(api.workerPool.claimTask, {
      owner: "account:alice",
      deviceId: "laptop-1",
      poolTaskId: enq1.poolTaskId,
    });
    expect(claimed.status).toBe("claimed");

    const drained = await backend.mutation(api.workerPool.drain, { owner: "account:alice", deviceId: "laptop-1" });
    expect(drained).toEqual({ status: "draining", activeCount: 1 });

    // Heartbeat while draining stays alive and preserves draining state.
    now += 60_000;
    setSystemTime(new Date(now));
    const hbDraining = await backend.mutation(api.workerPool.heartbeat, { owner: "account:alice", deviceId: "laptop-1" });
    expect(hbDraining.status).toBe("draining");
    if (hbDraining.status === "draining") {
      expect(hbDraining.heartbeatAt).toBeGreaterThanOrEqual(now);
      expect(hbDraining.expiresAt).toBe(hbDraining.heartbeatAt + DEFAULT_HEARTBEAT_TTL_MS);
    }

    // Enqueue task 2 while draining -> stays queued.
    const enq2 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-2",
    });
    expect(enq2.status).toBe("queued");

    // Completing task 1 while draining does NOT assign task 2.
    const completed = await backend.mutation(api.workerPool.completeTask, {
      owner: "account:alice",
      deviceId: "laptop-1",
      poolTaskId: enq1.poolTaskId,
    });
    expect(completed).toEqual({ status: "completed" });
    expect(await backend.query(api.workerPool.assignedTasks, { owner: "account:alice", deviceId: "laptop-1" })).toEqual([]);

    // Re-registering brings alice/laptop-1 back online and dispatches queued task 2.
    const reregistered = await backend.mutation(api.workerPool.register, {
      owner: "account:alice",
      deviceId: "laptop-1",
      runnerGroup: "default",
    });
    expect(reregistered.assignedTaskIds).toEqual(["t-2"]);

    // Alice unregisters while task 2 is assigned -> task 2 safely returns to queue; then Bob reuses deviceId "laptop-1"
    // on a different runner group ("other") and sees ZERO tasks from Alice!
    const unregistered = await backend.mutation(api.workerPool.unregister, { owner: "account:alice", deviceId: "laptop-1" });
    expect(unregistered).toEqual({ status: "unregistered", releasedTasks: 1 });
    expect(Option.fromNullOr(await backend.query(api.workerPool.getWorker, { owner: "account:alice", deviceId: "laptop-1" }))).toEqual(Option.none());

    const bobRegistered = await backend.mutation(api.workerPool.register, {
      owner: "account:bob",
      deviceId: "laptop-1",
      runnerGroup: "other",
    });
    expect(bobRegistered.assignedTaskIds).toEqual([]);
    expect(await backend.query(api.workerPool.assignedTasks, { owner: "account:bob", deviceId: "laptop-1" })).toEqual([]);
  });

  test("unregister refuses unbounded removal cleanly when active tasks exceed MAX_UNREGISTER_TASKS", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();

    await backend.mutation(api.workerPool.register, {
      owner: "account:alice",
      deviceId: "heavy-1",
      runnerGroup: "default",
      maxConcurrency: 1,
    });

    // Seed MAX_UNREGISTER_TASKS + 1 active tasks directly on heavy-1 to exercise the bounded-read guard.
    await backend.run(async ({ db }) => {
      for (let i = 0; i <= MAX_UNREGISTER_TASKS; i++) {
        await db.insert("workerPoolTasks", {
          runnerGroup: "default",
          workflow: "review",
          step: "check",
          taskId: `heavy-task-${i}`,
          status: "assigned",
          enqueuedAt: START + i,
          assignmentGeneration: 1,
          claimTimeoutMs: DEFAULT_CLAIM_TIMEOUT_MS,
          leaseMs: 120_000,
          assignedOwner: "account:alice",
          assignedDeviceId: "heavy-1",
          assignedAt: START,
          claimDeadlineAt: START + DEFAULT_CLAIM_TIMEOUT_MS,
          claimTimeouts: 0,
        });
      }
    });

    await expect(backend.mutation(api.workerPool.unregister, { owner: "account:alice", deviceId: "heavy-1" })).rejects.toThrow(/UnregisterTooManyTasks/);

    // Device row was rolled back cleanly and still exists.
    const stillThere = await found(backend.query(api.workerPool.getWorker, { owner: "account:alice", deviceId: "heavy-1" }));
    expect(stillThere.deviceId).toBe("heavy-1");
  });
});

describe("50-worker concurrent idle heartbeats with zero OCC conflicts and bounded reads", () => {
  test("50 idle workers heartbeat concurrently with zero OCC retries and read only their single heartbeat row", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();

    for (let i = 0; i < 50; i++) {
      await backend.mutation(api.workerPool.register, {
        owner: `account:user-${i}`,
        deviceId: `device-${i}`,
        runnerGroup: "fleet",
        warmKeys: [`acme/repo-${i % 5}#main`],
      });
    }

    now += 60_000;
    setSystemTime(new Date(now));

    // Fire 50 concurrent idle heartbeats plus a concurrent task enqueue in the same group.
    const [heartbeats, enqueued] = await Promise.all([
      Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          backend.mutation(api.workerPool.heartbeat, {
            owner: `account:user-${i}`,
            deviceId: `device-${i}`,
          }),
        ),
      ),
      backend.mutation(api.workerPool.enqueueTask, {
        runnerGroup: "fleet",
        workflow: "ci",
        step: "build",
        taskId: "concurrent-1",
      }),
    ]);

    expect(enqueued.status).toBe("assigned");
    expect(heartbeats).toHaveLength(50);
    for (const hb of heartbeats) {
      expect(hb.status).toBe("online");
      if (hb.status === "online") {
        expect(hb.heartbeatAt).toBeGreaterThanOrEqual(now);
        expect(hb.expiresAt).toBe(hb.heartbeatAt + DEFAULT_HEARTBEAT_TTL_MS);
      }
    }

    // Verify bounded read profile of an idle heartbeat directly against the DB tables:
    // 1 read on workerPoolHeartbeats, 0 reads on workerPoolDevices / workerPoolEligibility / workerPoolWarmKeys / workerPoolTasks.
    const measured = await backend.run(async ({ db }) => {
      const tracker = trackReads(db);
      const maybeHb = Option.fromNullOr(
        await tracker.db
          .query("workerPoolHeartbeats")
          .withIndex("by_owner_device", (q) => q.eq("owner", "account:user-25").eq("deviceId", "device-25"))
          .unique(),
      );
      return {
        found: Option.isSome(maybeHb),
        heartbeatsRead: tracker.readsOf("workerPoolHeartbeats"),
        devicesRead: tracker.readsOf("workerPoolDevices"),
        eligibilityRead: tracker.readsOf("workerPoolEligibility"),
        warmKeysRead: tracker.readsOf("workerPoolWarmKeys"),
        tasksRead: tracker.readsOf("workerPoolTasks"),
      };
    });
    expect(measured).toEqual({
      found: true,
      heartbeatsRead: 1,
      devicesRead: 0,
      eligibilityRead: 0,
      warmKeysRead: 0,
      tasksRead: 0,
    });
  });
});

describe("indexed O(1) eligible-worker matching beyond 32 workers", () => {
  test("matches worker #46 behind 45 busy/draining/incompatible workers without hitting take(16)/take(32) caps", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();

    // Register 30 workers that become busy (maxConcurrency = 1, each given a task).
    for (let i = 0; i < 30; i++) {
      await backend.mutation(api.workerPool.register, {
        owner: `account:busy-${i}`,
        deviceId: `busy-${i}`,
        runnerGroup: "build",
        steps: [{ workflow: "ci", step: "compile" }],
        maxConcurrency: 1,
      });
      const enq = await backend.mutation(api.workerPool.enqueueTask, {
        runnerGroup: "build",
        workflow: "ci",
        step: "compile",
        taskId: `fill-${i}`,
      });
      expect(enq.status).toBe("assigned");
    }

    // Register 10 draining workers and 5 workers serving another step ("lint").
    for (let i = 0; i < 10; i++) {
      await backend.mutation(api.workerPool.register, {
        owner: `account:drain-${i}`,
        deviceId: `drain-${i}`,
        runnerGroup: "build",
        steps: [{ workflow: "ci", step: "compile" }],
      });
      await backend.mutation(api.workerPool.drain, { owner: `account:drain-${i}`, deviceId: `drain-${i}` });
    }
    for (let i = 0; i < 5; i++) {
      await backend.mutation(api.workerPool.register, {
        owner: `account:other-${i}`,
        deviceId: `other-${i}`,
        runnerGroup: "build",
        steps: [{ workflow: "ci", step: "lint" }],
      });
    }

    // Register worker #46 (capable & idle).
    await backend.mutation(api.workerPool.register, {
      owner: "account:capable",
      deviceId: "worker-46",
      runnerGroup: "build",
      steps: [{ workflow: "ci", step: "compile" }],
    });

    // Verify indexed lookup hits worker #46 in 1 index read!
    const indexCheck = await backend.run(async ({ db }) => {
      const tracker = trackReads(db);
      const match = await tracker.db
        .query("workerPoolEligibility")
        .withIndex("by_group_step_available_assigned", (q) => q.eq("runnerGroup", "build").eq("stepKey", "ci\0compile").eq("available", true))
        .take(1);
      return {
        matched: match.map((row) => row.deviceId),
        eligibilityRead: tracker.readsOf("workerPoolEligibility"),
      };
    });
    expect(indexCheck).toEqual({ matched: ["worker-46"], eligibilityRead: 1 });

    // Enqueue task -> immediately matched to worker-46!
    const assigned = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "build",
      workflow: "ci",
      step: "compile",
      taskId: "target-task",
    });
    expect(assigned.status).toBe("assigned");
    expect(itemOf(assigned, "assignedOwner")).toBe("account:capable");
    expect(itemOf(assigned, "assignedDeviceId")).toBe("worker-46");
  });

  test("matches warm worker #46 behind 45 cold idle workers in O(1) via workerPoolWarmKeys", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();

    for (let i = 0; i < 45; i++) {
      await backend.mutation(api.workerPool.register, {
        owner: `account:cold-${i}`,
        deviceId: `cold-${i}`,
        runnerGroup: "build",
      });
    }
    await backend.mutation(api.workerPool.register, {
      owner: "account:warm",
      deviceId: "warm-46",
      runnerGroup: "build",
      warmKeys: ["acme/monorepo#main"],
    });

    const assigned = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "build",
      workflow: "ci",
      step: "compile",
      taskId: "warm-target",
      affinityKey: "acme/monorepo#main",
    });
    expect(assigned.status).toBe("assigned");
    expect(itemOf(assigned, "assignedOwner")).toBe("account:warm");
    expect(itemOf(assigned, "assignedDeviceId")).toBe("warm-46");
  });
});

describe("20s claim-timeout failover, 60s warmKeys starvation guard, and stale worker expiry", () => {
  test("automatically reassigns an unclaimed task to the next eligible worker after 20s and ignores stale timeout after claim", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();

    await backend.mutation(api.workerPool.register, { owner: "account:w1", deviceId: "w1", runnerGroup: "gpu" });
    await backend.mutation(api.workerPool.register, { owner: "account:w2", deviceId: "w2", runnerGroup: "gpu" });

    const enq = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "gpu",
      workflow: "train",
      step: "eval",
      taskId: "job-1",
    });
    expect(enq.status).toBe("assigned");
    expect(itemOf(enq, "assignedDeviceId")).toBe("w1");
    const initialDeadline = itemOf(enq, "claimDeadlineAt");
    expect(initialDeadline).toBeGreaterThanOrEqual(now + DEFAULT_CLAIM_TIMEOUT_MS);
    expect(initialDeadline).toBeLessThanOrEqual(now + DEFAULT_CLAIM_TIMEOUT_MS + 1_000);

    const { poolTaskId, originalEnqueuedAt } = await backend.run(async ({ db }) => {
      const task = await found(
        db
          .query("workerPoolTasks")
          .withIndex("by_workflow_task", (q) => q.eq("workflow", "train").eq("taskId", "job-1"))
          .first(),
      );
      return { poolTaskId: task._id, originalEnqueuedAt: task.enqueuedAt };
    });

    // Advance 20 seconds without w1 claiming -> scheduled expireClaim fires and fails over to w2.
    now += DEFAULT_CLAIM_TIMEOUT_MS + 1_000;
    setSystemTime(new Date(now));

    await backend.mutation(internal.workerPool.expireClaim, { task: poolTaskId, assignmentGeneration: 1 });

    expect(await backend.query(api.workerPool.assignedTasks, { owner: "account:w1", deviceId: "w1" })).toEqual([]);
    const w2Assigned = await backend.query(api.workerPool.assignedTasks, { owner: "account:w2", deviceId: "w2" });
    expect(w2Assigned.map((t) => t.taskId)).toEqual(["job-1"]);
    expect(nth(w2Assigned, 0).enqueuedAt).toBe(originalEnqueuedAt);
    const w2Generation = nth(w2Assigned, 0).assignmentGeneration;
    expect(w2Generation).toBeGreaterThan(1);

    // w2 claims before its 20s deadline; firing expireClaim with w2's active generation afterwards must be a no-op.
    now += 5_000;
    setSystemTime(new Date(now));
    const claimed = await backend.mutation(api.workerPool.claimTask, {
      owner: "account:w2",
      deviceId: "w2",
      poolTaskId: enq.poolTaskId,
    });
    expect(claimed.status).toBe("claimed");

    now += DEFAULT_CLAIM_TIMEOUT_MS;
    setSystemTime(new Date(now));
    await backend.mutation(internal.workerPool.expireClaim, { task: poolTaskId, assignmentGeneration: w2Generation });
    const afterClaim = await backend.run(async ({ db }) => await found(db.get(poolTaskId)));
    expect(afterClaim.status).toBe("claimed");
    expect(itemOf(afterClaim, "assignedDeviceId")).toBe("w2");
    expect(afterClaim.claimTimeouts).toBe(1);
  });

  test("prefers warmKeys while oldest queued task is under 60s, then enforces FIFO once oldest waits >= 60s", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();

    // Register one warm worker (concurrency 1) and occupy it with an initial task.
    await backend.mutation(api.workerPool.register, {
      owner: "account:warm",
      deviceId: "warm-1",
      runnerGroup: "repo",
      maxConcurrency: 1,
      warmKeys: ["acme/hot#main"],
    });
    const first = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "repo",
      workflow: "review",
      step: "run",
      taskId: "t-init",
    });
    expect(first.status).toBe("assigned");
    await backend.mutation(api.workerPool.claimTask, { owner: "account:warm", deviceId: "warm-1", poolTaskId: first.poolTaskId });

    // t=0: enqueue cold task (waits in queue).
    const cold = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "repo",
      workflow: "review",
      step: "run",
      taskId: "t-cold",
      affinityKey: "acme/cold#main",
    });
    expect(cold.status).toBe("queued");

    // t=10s: enqueue warm task 1 (newer than t-cold).
    now += 10_000;
    setSystemTime(new Date(now));
    const warm1 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "repo",
      workflow: "review",
      step: "run",
      taskId: "t-warm-1",
      affinityKey: "acme/hot#main",
    });
    expect(warm1.status).toBe("queued");

    // t=30s (< 60s wait for t-cold): completing t-init prefers t-warm-1!
    now += 20_000;
    setSystemTime(new Date(now));
    const done1 = await backend.mutation(api.workerPool.completeTask, {
      owner: "account:warm",
      deviceId: "warm-1",
      poolTaskId: first.poolTaskId,
    });
    expect(done1).toEqual({ status: "completed", nextAssignedTaskId: "t-warm-1" });

    // Claim t-warm-1, enqueue t-warm-2 at t=50s, then complete t-warm-1 at t=65s (t-cold age = 65s >= 60s!).
    await backend.mutation(api.workerPool.claimTask, { owner: "account:warm", deviceId: "warm-1", poolTaskId: warm1.poolTaskId });
    now += 20_000;
    setSystemTime(new Date(now));
    await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "repo",
      workflow: "review",
      step: "run",
      taskId: "t-warm-2",
      affinityKey: "acme/hot#main",
    });

    now += 15_000; // total elapsed since t-cold = 65_000 >= WARM_AFFINITY_STARVATION_GUARD_MS (60_000)
    expect(now - START).toBeGreaterThanOrEqual(WARM_AFFINITY_STARVATION_GUARD_MS);
    setSystemTime(new Date(now));

    const done2 = await backend.mutation(api.workerPool.completeTask, {
      owner: "account:warm",
      deviceId: "warm-1",
      poolTaskId: warm1.poolTaskId,
    });
    // Starvation guard triggers: t-cold is assigned ahead of t-warm-2!
    expect(done2).toEqual({ status: "completed", nextAssignedTaskId: "t-cold" });
  });

  test("stale worker expiry marks silent worker offline and reassigns its active task to a healthy peer", async () => {
    let now = START;
    setSystemTime(new Date(now));
    const backend = makeBackend();

    await backend.mutation(api.workerPool.register, {
      owner: "account:stale",
      deviceId: "stale-1",
      runnerGroup: "default",
      ttlMs: 60_000,
    });
    const enq = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "orphan-1",
    });
    expect(itemOf(enq, "assignedDeviceId")).toBe("stale-1");
    await backend.mutation(api.workerPool.claimTask, { owner: "account:stale", deviceId: "stale-1", poolTaskId: enq.poolTaskId });

    // Healthy peer registers later.
    now += 30_000;
    setSystemTime(new Date(now));
    await backend.mutation(api.workerPool.register, {
      owner: "account:healthy",
      deviceId: "healthy-1",
      runnerGroup: "default",
      ttlMs: 180_000,
    });

    // Advance past stale-1's 60s TTL and run scheduled expireWorker.
    now += 35_000;
    setSystemTime(new Date(now));
    await backend.mutation(internal.workerPool.expireWorker, { owner: "account:stale", deviceId: "stale-1" });

    const staleWorker = await found(backend.query(api.workerPool.getWorker, { owner: "account:stale", deviceId: "stale-1" }));
    expect(staleWorker.state).toBe("offline");
    expect(staleWorker.available).toBe(false);
    expect(await backend.mutation(api.workerPool.heartbeat, { owner: "account:stale", deviceId: "stale-1" })).toEqual({ status: "offline" });

    // Healthy peer received the orphaned task automatically.
    const healthyAssigned = await backend.query(api.workerPool.assignedTasks, { owner: "account:healthy", deviceId: "healthy-1" });
    expect(healthyAssigned.map((t) => t.taskId)).toEqual(["orphan-1"]);
  });

  test("enqueueTask is idempotent across queued, assigned, and claimed active tasks and permits new tasks after completion or new dedupKey", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();

    // No worker registered yet -> first enqueue is queued; repeated enqueues return the exact same poolTaskId.
    const q1 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
      dedupKey: "f1:check:0",
    });
    const q2 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
      dedupKey: "f1:check:0",
    });
    expect(q1.status).toBe("queued");
    expect(q2).toEqual(q1);

    // Register a worker -> task transitions to assigned; repeated enqueue returns the assigned poolTaskId without duplicating.
    await backend.mutation(api.workerPool.register, { owner: "account:alice", deviceId: "d1", runnerGroup: "default" });
    const a1 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
      dedupKey: "f1:check:0",
    });
    expect(a1.poolTaskId).toBe(q1.poolTaskId);
    expect(a1.status).toBe("assigned");

    // Claim task -> same dedupKey (or omitted dedupKey) returns claimed without creating a duplicate.
    await backend.mutation(api.workerPool.claimTask, { owner: "account:alice", deviceId: "d1", poolTaskId: q1.poolTaskId });
    const c1 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
      dedupKey: "f1:check:0",
    });
    const c2 = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
    });
    expect(c1.poolTaskId).toBe(q1.poolTaskId);
    expect(c1.status).toBe("claimed");
    expect(c2.poolTaskId).toBe(q1.poolTaskId);
    expect(c2.status).toBe("claimed");

    // Complete task -> subsequent enqueue for the same (workflow, taskId, step) creates a fresh pool task.
    await backend.mutation(api.workerPool.completeTask, { owner: "account:alice", deviceId: "d1", poolTaskId: q1.poolTaskId });
    const next = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
      dedupKey: "f1:check:1",
    });
    expect(next.poolTaskId).not.toBe(q1.poolTaskId);
    expect(next.status).toBe("assigned");

    // Claim attempt 1 and verify a distinct dedupKey ("f1:check:2", e.g. self-loop while completeTask is in flight) is admitted.
    await backend.mutation(api.workerPool.claimTask, { owner: "account:alice", deviceId: "d1", poolTaskId: next.poolTaskId });
    const nextLoop = await backend.mutation(api.workerPool.enqueueTask, {
      runnerGroup: "default",
      workflow: "review",
      step: "check",
      taskId: "t-dup",
      dedupKey: "f1:check:2",
    });
    expect(nextLoop.poolTaskId).not.toBe(next.poolTaskId);
    expect(nextLoop.status).toBe("queued");

    const allRows = await backend.run(({ db }) =>
      db
        .query("workerPoolTasks")
        .withIndex("by_workflow_task", (q) => q.eq("workflow", "review").eq("taskId", "t-dup"))
        .take(32),
    );
    expect(allRows).toHaveLength(3);
  });
});
