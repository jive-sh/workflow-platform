import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { actionGeneric, makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import { api, internal } from "../../component/_generated/api";
import schema from "../../component/schema";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import {
  buildStepTelemetryMetrics,
  clampDurationMs,
  classifyWorkerTelemetry,
  stepTelemetryEventValidator,
  WORKFLOW_STEP_DURATION_METRIC,
  WORKFLOW_STEP_RUNS_METRIC,
  WORKFLOW_STEP_WAIT_DURATION_METRIC,
  WORKFLOW_STEP_WAITS_METRIC,
  WORKFLOW_TELEMETRY_NAMESPACE,
  type StepTelemetryEvent,
  type StepTelemetryMetricBatch,
} from "../../src/workflows/telemetry";
import { found } from "../present";
import { modules } from "../component/modules";
import { SERVER, start } from "./workflow-server";
import { componentsGeneric, defineSchema } from "convex/server";
import {
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  WORKFLOW_FUNCTIONS_DEFAULTS,
  workflowAdmissionTables,
  workflowFunctions,
  type WorkflowConnectorInventory,
} from "../../src";
import { PROVIDERS } from "./providers";
import { review, tally } from "./workflow-server";

const BASE_TIME = Date.UTC(2026, 11, 28, 12, 0, 0);

afterEach(() => {
  setSystemTime();
});

describe("buildStepTelemetryMetrics", () => {
  test("builds queue wait histogram and counter with bounded worker_kind/device/model attributes", () => {
    const batch = buildStepTelemetryMetrics({
      organization: "jive-sh",
      event: {
        kind: "wait",
        workflow: "skill-refinement",
        stepId: "draft",
        stepKind: "agent",
        waitKind: "queue",
        outcome: "started",
        timestamp: BASE_TIME,
        waitMs: 4_250.4,
        worker: "macbook-pro",
        model: "claude-sonnet-4-6",
      },
    });
    expect(batch.namespace).toBe(WORKFLOW_TELEMETRY_NAMESPACE);
    expect(batch.workflow).toBe("skill-refinement");
    expect(batch.metrics).toEqual([
      {
        name: WORKFLOW_STEP_WAIT_DURATION_METRIC,
        unit: "ms",
        samples: [
          {
            timestamp: BASE_TIME,
            value: 4_250,
            kind: "histogram",
            attributes: {
              organization: "jive-sh",
              workflow: "skill-refinement",
              step_id: "draft",
              wait_kind: "queue",
              outcome: "started",
              step_kind: "agent",
              worker_kind: "managed",
              device: "macbook-pro",
              model: "claude-sonnet-4-6",
            },
          },
        ],
      },
      {
        name: WORKFLOW_STEP_WAITS_METRIC,
        unit: "1",
        samples: [
          {
            timestamp: BASE_TIME,
            value: 1,
            kind: "counter",
            attributes: {
              organization: "jive-sh",
              workflow: "skill-refinement",
              step_id: "draft",
              wait_kind: "queue",
              outcome: "started",
              step_kind: "agent",
              worker_kind: "managed",
              device: "macbook-pro",
              model: "claude-sonnet-4-6",
            },
          },
        ],
      },
    ]);
  });

  test("builds external input wait metrics tagged with wait_kind=input and input_event", () => {
    const batch = buildStepTelemetryMetrics({
      organization: "jive-sh",
      event: {
        kind: "wait",
        workflow: "review-flow",
        stepId: "apply",
        stepKind: "code",
        waitKind: "input",
        outcome: "resumed",
        timestamp: BASE_TIME + 90_000,
        waitMs: 90_000,
        inputEvent: "approval_received",
      },
    });
    const firstMetric = Option.getOrThrow(Arr.head(batch.metrics));
    expect(firstMetric.name).toBe(WORKFLOW_STEP_WAIT_DURATION_METRIC);
    expect(Option.getOrThrow(Arr.head(firstMetric.samples))).toEqual({
      timestamp: BASE_TIME + 90_000,
      value: 90_000,
      kind: "histogram",
      attributes: {
        organization: "jive-sh",
        workflow: "review-flow",
        step_id: "apply",
        wait_kind: "input",
        outcome: "resumed",
        step_kind: "code",
        input_event: "approval_received",
      },
    });
  });

  test("builds execution duration and run count metrics with attempt_kind and collapses ephemeral compute worker IDs", () => {
    const batch = buildStepTelemetryMetrics({
      organization: "jive-sh",
      event: {
        kind: "execution",
        workflow: "ci-checks",
        stepId: "compile",
        stepKind: "code",
        outcome: "completed",
        endState: "ok",
        timestamp: BASE_TIME + 12_000,
        durationMs: 11_480,
        call: 2,
        worker: "compute:pool-us-east/ephemeral-9f21a7c4-1111",
        model: "gpt-5.4",
      },
    });
    expect(batch.metrics).toEqual([
      {
        name: WORKFLOW_STEP_DURATION_METRIC,
        unit: "ms",
        samples: [
          {
            timestamp: BASE_TIME + 12_000,
            value: 11_480,
            kind: "histogram",
            attributes: {
              organization: "jive-sh",
              workflow: "ci-checks",
              step_id: "compile",
              step_kind: "code",
              outcome: "completed",
              attempt_kind: "retry",
              end_state: "ok",
              worker_kind: "compute",
              device: "compute",
              model: "gpt-5.4",
            },
          },
        ],
      },
      {
        name: WORKFLOW_STEP_RUNS_METRIC,
        unit: "1",
        samples: [
          {
            timestamp: BASE_TIME + 12_000,
            value: 1,
            kind: "counter",
            attributes: {
              organization: "jive-sh",
              workflow: "ci-checks",
              step_id: "compile",
              step_kind: "code",
              outcome: "completed",
              attempt_kind: "retry",
              end_state: "ok",
              worker_kind: "compute",
              device: "compute",
              model: "gpt-5.4",
            },
          },
        ],
      },
    ]);
  });

  test("clamps negative/non-finite durations and handles absent/empty workers", () => {
    expect(clampDurationMs(-250)).toBe(0);
    expect(clampDurationMs(Number.NaN)).toBe(0);
    expect(clampDurationMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(classifyWorkerTelemetry(Option.none())).toEqual({
      maybeWorkerKind: Option.none(),
      maybeDevice: Option.none(),
    });
    expect(classifyWorkerTelemetry(Option.some("   "))).toEqual({
      maybeWorkerKind: Option.none(),
      maybeDevice: Option.none(),
    });
    expect(classifyWorkerTelemetry(Option.some("compute:pool/abc"))).toEqual({
      maybeWorkerKind: Option.some("compute"),
      maybeDevice: Option.some("compute"),
    });
  });
});

describe("component step lifecycle telemetry hooks", () => {
  const line = (from: Parameters<typeof lineIdOf>[0]["from"], to: Parameters<typeof lineIdOf>[0]["to"]) => ({
    id: lineIdOf({ from, to }),
    from,
    to,
  });

  const graph: WorkflowGraph = {
    name: "telemetry_flow",
    events: [
      { id: "arrive", kind: "task" },
      {
        id: "human_replied",
        kind: "change",
        field: "approved",
        resumes: "awaiting_human",
      },
    ],
    steps: [
      {
        id: "draft",
        kind: "agent",
        endStates: ["needs_human", "done", "gave_up"],
        retries: { limit: 4, delayMs: 2_000, giveUp: "gave_up" },
      },
      {
        id: "review_human",
        kind: "code",
        activity: {
          title: "Human Review",
          description: "Waits for human confirmation",
          kind: "human",
        },
        endStates: ["approved"],
      },
    ],
    endStates: ["awaiting_human", "finished", "failed", "retracted"],
    lines: [
      line({ event: "arrive" }, { step: "draft" }),
      line({ step: "draft", endState: "needs_human" }, { end: "awaiting_human" }),
      line({ step: "draft", endState: "done" }, { end: "finished" }),
      line({ step: "draft", endState: "gave_up" }, { end: "failed" }),
      line({ event: "human_replied" }, { step: "review_human" }),
      line({ step: "review_human", endState: "approved" }, { end: "finished" }),
    ],
    budgets: { agents: 2, cpu: 2 },
  };

  const setupComponent = async (registered: WorkflowGraph = graph) => {
    const events: Array<StepTelemetryEvent> = [];
    const workforceModule = {
      startSubWorkflowTasks: mutationGeneric({
        args: { parent: v.any(), workflow: v.string(), entries: v.any() },
        handler: async () => {},
      }),
      subWorkflowTaskEnded: mutationGeneric({
        args: {
          parent: v.any(),
          task: v.string(),
          workflow: v.string(),
          endState: v.string(),
          fields: v.any(),
        },
        handler: async () => {},
      }),
      emitStepTelemetry: actionGeneric({
        args: { event: stepTelemetryEventValidator },
        handler: async (_ctx, { event }) => {
          events.push(event);
        },
      }),
    };
    const backend = convexTest(schema, {
      ...modules,
      "./workforce.ts": async () => workforceModule,
    });
    await backend.mutation(api.workflows.register, {
      graph: registered,
      hooks: {
        startSubWorkflowTasks: "workforce:startSubWorkflowTasks",
        subWorkflowTaskEnded: "workforce:subWorkflowTaskEnded",
        emitStepTelemetry: "workforce:emitStepTelemetry",
      },
    });
    return { backend, events };
  };

  test("records accurate queue wait, execution duration, external input wait, and human step wait", async () => {
    let now = BASE_TIME;
    setSystemTime(new Date(now));
    const advance = (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    };

    const { backend, events } = await setupComponent();
    const task = await backend.mutation(api.tasks.create, {
      workflow: graph.name,
      fields: { approved: false },
    });

    // Task waits 5,000ms in queue before worker claims "draft".
    advance(5_000);
    const takenDraft = await found(
      backend.mutation(api.worker.take, {
        worker: "dev-laptop",
        steps: [{ workflow: graph.name, step: "draft" }],
        leaseMs: 60_000,
      }),
    );

    // Worker executes "draft" for 12,500ms and parks task at resumable end "awaiting_human".
    advance(12_500);
    await backend.mutation(api.worker.complete, {
      run: takenDraft.run,
      workflow: graph.name,
      endState: "needs_human",
      measurements: {
        spend: {
          fresh: 100,
          cacheWrite: 0,
          cacheRead: 0,
          output: 50,
          requests: 1,
          costUsd: 0.01,
          compiles: 0,
        },
        used: {
          ownCpuSeconds: 0.2,
          childCpuSeconds: 0,
          peakMemoryMb: 32,
          filesWritten: 0,
        },
        agent: "anthropic/claude-sonnet-4-6",
        files: [],
        transcripts: [],
      },
    });

    // Task waits 45,000ms at "awaiting_human" for external/human input updating `approved`.
    advance(45_000);
    await backend.mutation(api.tasks.setFields, {
      task,
      fields: { approved: true },
    });

    // Task then waits 3,000ms in front of human step "review_human" before being claimed.
    advance(3_000);
    const takenHuman = await found(
      backend.mutation(api.worker.take, {
        worker: "compute:pool-a/w-123",
        steps: [{ workflow: graph.name, step: "review_human" }],
        leaseMs: 60_000,
      }),
    );

    // Human step completes after 7,000ms.
    advance(7_000);
    await backend.mutation(api.worker.complete, {
      run: takenHuman.run,
      workflow: graph.name,
      endState: "approved",
    });

    await backend.finishAllScheduledFunctions(() => {});

    expect(events).toEqual([
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        waitKind: "queue",
        outcome: "started",
        timestamp: BASE_TIME + 5_000,
        waitMs: 5_000,
        worker: "dev-laptop",
      },
      {
        kind: "execution",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        outcome: "completed",
        endState: "needs_human",
        timestamp: BASE_TIME + 17_500,
        durationMs: 12_500,
        call: 1,
        worker: "dev-laptop",
        model: "anthropic/claude-sonnet-4-6",
      },
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "review_human",
        stepKind: "code",
        waitKind: "input",
        outcome: "resumed",
        timestamp: BASE_TIME + 62_500,
        waitMs: 45_000,
        inputEvent: "human_replied",
      },
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "review_human",
        stepKind: "code",
        waitKind: "input",
        outcome: "started",
        timestamp: BASE_TIME + 65_500,
        waitMs: 3_000,
        worker: "compute:pool-a/w-123",
      },
      {
        kind: "execution",
        workflow: graph.name,
        stepId: "review_human",
        stepKind: "code",
        outcome: "completed",
        endState: "approved",
        timestamp: BASE_TIME + 72_500,
        durationMs: 7_000,
        call: 1,
        worker: "compute:pool-a/w-123",
      },
    ]);
  });

  test("records failure, retry wait (without double-counting initial queue wait), outside_failed, and lease_expired", async () => {
    let now = BASE_TIME;
    setSystemTime(new Date(now));
    const advance = (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    };

    const { backend, events } = await setupComponent();
    await backend.mutation(api.tasks.create, {
      workflow: graph.name,
      fields: { approved: false },
    });

    // Initial queue wait: 4,000ms
    advance(4_000);
    const run1 = await found(
      backend.mutation(api.worker.take, {
        worker: "dev-laptop",
        steps: [{ workflow: graph.name, step: "draft" }],
        leaseMs: 10_000,
      }),
    );

    // Attempt 1 fails after 3,000ms -> retry delay is 2,000ms
    advance(3_000);
    await backend.mutation(api.worker.fail, {
      run: run1.run,
      error: "transient error",
    });

    // Retry waits 2,500ms (2,000ms backoff + 500ms ready queue) since attempt 1 ended
    advance(2_500);
    const run2 = await found(
      backend.mutation(api.worker.take, {
        worker: "dev-laptop",
        steps: [{ workflow: graph.name, step: "draft" }],
        leaseMs: 10_000,
      }),
    );

    // Attempt 2 fails with outside service unavailable after 1,500ms
    advance(1_500);
    await backend.mutation(api.worker.fail, {
      run: run2.run,
      error: "429 rate limited",
      outside: {
        service: "anthropic",
        reason: "rate limit",
        retryAt: now + 3_000,
      },
    });

    // Attempt 3 claimed after 3,500ms retry wait
    advance(3_500);
    const run3 = await found(
      backend.mutation(api.worker.take, {
        worker: "dev-laptop",
        steps: [{ workflow: graph.name, step: "draft" }],
        leaseMs: 10_000,
      }),
    );

    // Attempt 3 expires its 10,000ms lease
    advance(10_000);
    await backend.mutation(internal.worker.expireLease, { run: run3.run });

    await backend.finishAllScheduledFunctions(() => {});

    expect(events).toEqual([
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        waitKind: "queue",
        outcome: "started",
        timestamp: BASE_TIME + 4_000,
        waitMs: 4_000,
        worker: "dev-laptop",
      },
      {
        kind: "execution",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        outcome: "failed",
        timestamp: BASE_TIME + 7_000,
        durationMs: 3_000,
        call: 1,
        worker: "dev-laptop",
      },
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        waitKind: "retry",
        outcome: "started",
        timestamp: BASE_TIME + 9_500,
        waitMs: 2_500,
        worker: "dev-laptop",
      },
      {
        kind: "execution",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        outcome: "outside_failed",
        timestamp: BASE_TIME + 11_000,
        durationMs: 1_500,
        call: 2,
        worker: "dev-laptop",
      },
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        waitKind: "retry",
        outcome: "started",
        timestamp: BASE_TIME + 14_500,
        waitMs: 3_500,
        worker: "dev-laptop",
      },
      {
        kind: "execution",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        outcome: "lease_expired",
        timestamp: BASE_TIME + 24_500,
        durationMs: 10_000,
        call: 3,
        worker: "dev-laptop",
      },
    ]);
  });

  test("records withdrawn wait time when retracted from queue and withdrawn execution outcome when retracted mid-step", async () => {
    let now = BASE_TIME;
    setSystemTime(new Date(now));
    const advance = (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    };

    const { backend, events } = await setupComponent();
    const queuedTask = await backend.mutation(api.tasks.create, {
      workflow: graph.name,
      fields: { approved: false },
    });
    advance(1_000);
    const runningTask = await backend.mutation(api.tasks.create, {
      workflow: graph.name,
      fields: { approved: false },
    });

    // Withdraw queuedTask after 8,000ms wait (at BASE_TIME + 8,000).
    advance(7_000);
    await backend.mutation(api.tasks.withdraw, {
      task: queuedTask,
      endState: "retracted",
      note: "sent by mistake",
    });

    // Take runningTask after 8,000ms wait (created at BASE_TIME + 1,000, taken at BASE_TIME + 9,000), withdraw it mid-step, then complete after 3,000ms.
    advance(1_000);
    const taken = await found(
      backend.mutation(api.worker.take, {
        worker: "dev-laptop",
        steps: [{ workflow: graph.name, step: "draft" }],
        leaseMs: 60_000,
      }),
    );
    expect(taken.task.id).toBe(runningTask);
    await backend.mutation(api.tasks.withdraw, {
      task: runningTask,
      endState: "retracted",
      note: "no longer needed",
    });
    advance(3_000);
    await backend.mutation(api.worker.complete, {
      run: taken.run,
      workflow: graph.name,
      endState: "done",
    });

    await backend.finishAllScheduledFunctions(() => {});

    expect(events).toEqual([
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        waitKind: "queue",
        outcome: "withdrawn",
        timestamp: BASE_TIME + 8_000,
        waitMs: 8_000,
      },
      {
        kind: "wait",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        waitKind: "queue",
        outcome: "started",
        timestamp: BASE_TIME + 9_000,
        waitMs: 8_000,
        worker: "dev-laptop",
      },
      {
        kind: "execution",
        workflow: graph.name,
        stepId: "draft",
        stepKind: "agent",
        outcome: "withdrawn",
        timestamp: BASE_TIME + 12_000,
        durationMs: 3_000,
        call: 1,
        worker: "dev-laptop",
      },
    ]);
  });

  test("records sub-workflow step wait and execution duration across child completion", async () => {
    let now = BASE_TIME;
    setSystemTime(new Date(now));
    const advance = (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    };

    const parentGraph: WorkflowGraph = {
      name: "parent_flow",
      events: [{ id: "arrive", kind: "task" }],
      steps: [
        {
          id: "run_child",
          kind: "workflow",
          workflow: { name: "child_flow" },
          endStates: ["done"],
        },
      ],
      endStates: ["done"],
      lines: [line({ event: "arrive" }, { step: "run_child" }), line({ step: "run_child", endState: "done" }, { end: "done" })],
      budgets: { agents: 0, cpu: 1 },
    };

    const events: Array<StepTelemetryEvent> = [];
    const startedChildren: Array<{
      readonly flow: string;
      readonly entryIndex: number;
    }> = [];
    const recordSubWorkflowRef = makeFunctionReference<"mutation">("tasks:recordSubWorkflowTask");
    const subWorkflowEndedRef = makeFunctionReference<"mutation">("tasks:subWorkflowTaskEnded");
    const backend = convexTest(schema, {
      ...modules,
      "./workforce.ts": async () => ({
        startSubWorkflowTasks: mutationGeneric({
          args: {
            parent: v.object({
              workflow: v.string(),
              step: v.string(),
              task: v.string(),
              flow: v.string(),
            }),
            workflow: v.string(),
            entries: v.array(
              v.object({
                entryIndex: v.number(),
                fields: v.any(),
                files: v.any(),
              }),
            ),
          },
          handler: async (ctx, args) => {
            for (const entry of args.entries) {
              startedChildren.push({
                flow: args.parent.flow,
                entryIndex: entry.entryIndex,
              });
              await ctx.runMutation(recordSubWorkflowRef, {
                flow: args.parent.flow,
                entryIndex: entry.entryIndex,
                task: "child-task-1",
              });
            }
          },
        }),
        subWorkflowTaskEnded: mutationGeneric({
          args: {
            parent: v.any(),
            task: v.string(),
            workflow: v.string(),
            endState: v.string(),
            fields: v.any(),
          },
          handler: async () => {},
        }),
        emitStepTelemetry: actionGeneric({
          args: { event: stepTelemetryEventValidator },
          handler: async (_ctx, { event }) => {
            events.push(event);
          },
        }),
      }),
    });

    await backend.mutation(api.workflows.register, {
      graph: parentGraph,
      hooks: {
        startSubWorkflowTasks: "workforce:startSubWorkflowTasks",
        subWorkflowTaskEnded: "workforce:subWorkflowTaskEnded",
        emitStepTelemetry: "workforce:emitStepTelemetry",
      },
    });

    await backend.mutation(api.tasks.create, {
      workflow: parentGraph.name,
      fields: {},
    });
    await backend.finishAllScheduledFunctions(() => {});
    expect(startedChildren).toHaveLength(1);

    // Child finishes 9,000ms after sub-workflow step started.
    advance(9_000);
    const child = Option.getOrThrow(Arr.head(startedChildren));
    await backend.mutation(subWorkflowEndedRef, {
      flow: child.flow,
      entryIndex: child.entryIndex,
      endState: "done",
      fields: {},
      task: "child-task-1",
      workflow: "child_flow",
    });
    await backend.finishAllScheduledFunctions(() => {});

    expect(events).toEqual([
      {
        kind: "wait",
        workflow: parentGraph.name,
        stepId: "run_child",
        stepKind: "workflow",
        waitKind: "queue",
        outcome: "started",
        timestamp: BASE_TIME,
        waitMs: 0,
      },
      {
        kind: "execution",
        workflow: parentGraph.name,
        stepId: "run_child",
        stepKind: "workflow",
        outcome: "completed",
        endState: "done",
        timestamp: BASE_TIME + 9_000,
        durationMs: 9_000,
        call: 1,
      },
    ]);
  });
});

describe("workflowFunctions emitStepTelemetry action", () => {
  test("forwards metrics to maybeEmitStepTelemetry and fails open when the observability sink throws", async () => {
    const received: Array<StepTelemetryMetricBatch> = [];
    let shouldFail = false;

    const baseServer = await start(SERVER);
    const emitRef = makeFunctionReference<"action">("workflows:emitStepTelemetry");
    expect(
      await baseServer.act("emitStepTelemetry", {
        event: {
          kind: "wait",
          workflow: "review",
          stepId: "write",
          stepKind: "code",
          waitKind: "queue",
          outcome: "started",
          timestamp: BASE_TIME,
          waitMs: 1_200,
        },
      }),
    ).toBeNull();

    const emptyInventory: WorkflowConnectorInventory = {
      findAddress: () => Option.none(),
      findConnection: async () => Option.none(),
      connections: async () => [],
      providing: async () => [],
      findComputeConnection: async () => Option.none(),
      allow: async () => {},
      inferenceAvailable: async () => false,
      findModelCapacity: async () => Option.none(),
    };
    const wired = workflowFunctions({
      ...WORKFLOW_FUNCTIONS_DEFAULTS,
      organization: "acme",
      workflowNames: ["review", "tally"],
      workflows: [review, tally],
      components: componentsGeneric(),
      inventory: emptyInventory,
      otherUses: [],
      boundCalls: PROVIDERS,
      workerModelResources: {},
      authorizePerson: async () => ({ status: "allowed" }),
      findResourceFunction: async () => ({ status: "refused", reason: "none" }),
      maybeEmitStepTelemetry: Option.some(async (_ctx, batch) => {
        if (shouldFail) throw new Error("observability backend unreachable (503)");
        received.push(batch);
      }),
    });
    const hostSchema = defineSchema({
      ...resourceTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...computeLauncherTables,
    });
    const host = convexTest(hostSchema, {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/workflows.ts": async () => wired,
    });

    await host.action(emitRef, {
      event: {
        kind: "execution",
        workflow: "review",
        stepId: "write",
        stepKind: "code",
        outcome: "completed",
        endState: "done",
        timestamp: BASE_TIME + 5_000,
        durationMs: 5_000,
        call: 1,
        worker: "dev-box",
      },
    });
    expect(received).toHaveLength(1);
    expect(Option.getOrThrow(Arr.head(received)).metrics.map((m) => m.name)).toEqual([WORKFLOW_STEP_DURATION_METRIC, WORKFLOW_STEP_RUNS_METRIC]);

    // Fail-open: sink throws, action still resolves cleanly with null and never fails the workflow.
    shouldFail = true;
    await expect(
      host.action(emitRef, {
        event: {
          kind: "wait",
          workflow: "review",
          stepId: "write",
          stepKind: "code",
          waitKind: "queue",
          outcome: "started",
          timestamp: BASE_TIME + 6_000,
          waitMs: 500,
        },
      }),
    ).resolves.toBeNull();
    expect(received).toHaveLength(1);
  });
});
