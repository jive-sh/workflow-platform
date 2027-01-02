import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import componentSchema from "../../component/schema";
import { WORKER_POOL_DEFAULTS, computeLauncherTables, workerOwnerOf, workerPoolFunctions, workerTables, type WorkerPoolComponentRefs } from "../../src";
import { modules as componentModules } from "../component/modules";
import { workflowOf } from "../components";
import { authorizeWorkerFor, testCredential } from "../sessions";
import { nth } from "../present";

const ORGANIZATION = "acme";
const START = Date.parse("2027-01-02T00:00:00Z");

/** Pin that the generated component's `workerPool` surface structurally satisfies `WorkerPoolComponentRefs`. */
const checkPoolRefs = (pool: ComponentApi["workerPool"]): WorkerPoolComponentRefs => pool;

const laptopIdentity = {
  issuer: "https://api.jive.sh",
  subject: "alice",
  organization: ORGANIZATION,
  purpose: "work",
  device: "macbook-1",
  deviceName: "Alice MacBook",
  workflows: ["review"],
};

const computeIdentity = {
  issuer: "https://acme.convex.site",
  subject: "compute:pool/vm-1",
  organization: ORGANIZATION,
  purpose: "work",
  device: "compute:pool/vm-1",
  deviceName: "compute worker pool/vm-1",
  workflows: ["review"],
};

afterEach(() => {
  setSystemTime();
});

const AssignedTaskSummary = Schema.Struct({
  poolTaskId: Schema.String,
  taskId: Schema.String,
  runnerGroup: Schema.String,
});

const startHost = async () => {
  const poolComponent = workflowOf(componentsGeneric(), "workerPoolComponent");
  const hostFunctions = workerPoolFunctions({
    ...WORKER_POOL_DEFAULTS,
    organization: ORGANIZATION,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor("review")),
    maybeWorkerWorkflows: Option.some({ work: ["review"], intake: ["review"] }),
    pool: poolComponent.workerPool,
  });

  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workerPool.ts": () => Promise.resolve(hostFunctions),
  });
  app.registerComponent<ComponentApi>("workerPoolComponent", componentSchema, componentModules);
  return { app, hostFunctions };
};

describe("workerPoolFunctions factory-hook wrapper", () => {
  test("generated ComponentApi.workerPool structurally satisfies WorkerPoolComponentRefs", () => {
    expect(typeof checkPoolRefs).toBe("function");
    expect(
      workerOwnerOf(ORGANIZATION, {
        device: "macbook-1",
        deviceName: "Alice MacBook",
        workflows: ["review"],
        issuedBy: "session",
        maybeAccount: Option.some("alice"),
      }),
    ).toBe("account:alice");
    expect(
      workerOwnerOf(ORGANIZATION, {
        device: "compute:pool/vm-1",
        deviceName: "compute:pool/vm-1",
        workflows: ["review"],
        issuedBy: "session",
        maybeAccount: Option.none(),
      }),
    ).toBe("compute:acme");
  });

  test("routes register, heartbeat, drain, unregister, and assignedTasks through org session and launch-bound auth hooks", async () => {
    setSystemTime(new Date(START));
    const { app } = await startHost();

    // Seed a live compute launch for compute:pool/vm-1.
    await app.run(async ({ db }) => {
      await db.insert("computeLaunches", {
        worker: "pool/vm-1",
        workflow: "review",
        holder: "workflow:review",
        connection: "c1",
        resource: "machines",
        step: "check",
        state: "running",
        startedAt: START,
        deadline: START + 600_000,
      });
    });

    const { sessionToken: laptopToken } = testCredential(Option.some(laptopIdentity));
    const { sessionToken: computeToken } = testCredential(Option.some(computeIdentity));
    const { sessionToken: unknownToken } = testCredential(Option.none());

    // Unauthenticated callers fail closed on every public endpoint.
    await expect(
      app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
        sessionToken: unknownToken,
        runnerGroup: "default",
      }),
    ).rejects.toThrow(/WorkerRefused/);
    await expect(
      app.query(makeFunctionReference<"query">("workerPool:assignedTasks"), {
        sessionToken: unknownToken,
      }),
    ).rejects.toThrow(/WorkerRefused/);

    // Workflow allowlist is enforced: registering a disallowed workflow is refused.
    await expect(
      app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
        sessionToken: laptopToken,
        runnerGroup: "default",
        steps: [{ workflow: "secret", step: "steal" }],
      }),
    ).rejects.toThrow(/WorkerRefused/);

    // Register both the synced org session laptop and the launch-bound compute worker.
    const laptopReg = await app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
      sessionToken: laptopToken,
      runnerGroup: "laptops",
      steps: [{ workflow: "review", step: "check" }],
      warmKeys: ["acme/app#main"],
    });
    expect(laptopReg).toEqual(expect.objectContaining({ owner: "account:alice", deviceId: "macbook-1", runnerGroup: "laptops", state: "online" }));

    const computeReg = await app.mutation(makeFunctionReference<"mutation">("workerPool:register"), {
      sessionToken: computeToken,
      runnerGroup: "cloud-do",
      steps: [{ workflow: "review", step: "check" }],
    });
    expect(computeReg).toEqual(expect.objectContaining({ owner: "compute:acme", deviceId: "compute:pool/vm-1", runnerGroup: "cloud-do", state: "online" }));

    // Internal engine enqueue dispatches to the matching runnerGroup; reactive assignedTasks isolates each device.
    await app.mutation(makeFunctionReference<"mutation">("workerPool:enqueueTask"), {
      runnerGroup: "laptops",
      workflow: "review",
      step: "check",
      taskId: "task-laptop-1",
    });
    const laptopAssigned = Schema.decodeUnknownSync(Schema.Array(AssignedTaskSummary))(
      await app.query(makeFunctionReference<"query">("workerPool:assignedTasks"), {
        sessionToken: laptopToken,
      }),
    );
    const computeAssigned = await app.query(makeFunctionReference<"query">("workerPool:assignedTasks"), {
      sessionToken: computeToken,
    });
    expect(computeAssigned).toEqual([]);

    const firstAssigned = nth(laptopAssigned, 0);
    expect(firstAssigned.taskId).toBe("task-laptop-1");
    expect(firstAssigned.runnerGroup).toBe("laptops");

    // Heartbeat, claim, drain, complete, and unregister flow through the factory hooks.
    const hb = await app.mutation(makeFunctionReference<"mutation">("workerPool:heartbeat"), { sessionToken: laptopToken });
    expect(hb).toEqual(expect.objectContaining({ status: "online" }));

    const drained = await app.mutation(makeFunctionReference<"mutation">("workerPool:drain"), { sessionToken: laptopToken });
    expect(drained).toEqual({ status: "draining", activeCount: 1 });

    const unregistered = await app.mutation(makeFunctionReference<"mutation">("workerPool:unregister"), { sessionToken: laptopToken });
    expect(unregistered).toEqual({ status: "unregistered", releasedTasks: 1 });
  });
});
