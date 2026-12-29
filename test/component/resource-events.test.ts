import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import { api } from "../../component/_generated/api";
import schema from "../../component/schema";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import { found, nth } from "../present";
import { modules } from "./modules";

const WORKFLOW = "pr-triage";
const START = Date.parse("2026-12-29T00:00:00Z");

const graph: WorkflowGraph = {
  name: WORKFLOW,
  resources: {
    repo: { provider: "git-host", type: "repository", permissions: ["read"] },
  },
  events: [
    { id: "prOpened", kind: "task", source: { resource: "repo", eventTypes: ["pull_request.opened"] } },
    { id: "prUpdated", kind: "request", source: { resource: "repo", eventTypes: ["pull_request.synchronize"] } },
    { id: "manual", kind: "task" },
    { id: "branchChanged", kind: "change", field: "branch" },
  ],
  steps: [{ id: "triage", kind: "code", endStates: ["done"] }],
  endStates: ["done"],
  lines: (
    [
      { from: { event: "prOpened" }, to: { step: "triage" } },
      { from: { event: "prUpdated" }, to: { step: "triage" } },
      { from: { event: "manual" }, to: { step: "triage" } },
      { from: { event: "branchChanged" }, to: { step: "triage" } },
      { from: { step: "triage", endState: "done" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 4 },
};

afterEach(() => {
  setSystemTime();
});

const makeBackend = () => convexTest(schema, modules);

describe("component events.deliverResourceEvent", () => {
  test("starts a task on a sourced event, deduplicates replays atomically, and creates separate tasks for distinct eventIds or events", async () => {
    setSystemTime(new Date(START));
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph });

    const first = await backend.mutation(api.events.deliverResourceEvent, {
      workflow: WORKFLOW,
      event: "prOpened",
      eventId: "delivery-1",
      fields: { repo: "jive-sh/workflow-platform", prNumber: 53, branch: "feat/events" },
      occurredAt: START - 5_000,
      affinityBranch: { repo: "jive-sh/workflow-platform", branch: "feat/events" },
    });
    expect(first.status).toBe("started");

    // Replaying the exact same (workflow, event, eventId) returns duplicate with the original taskId and creates no second task.
    const replay = await backend.mutation(api.events.deliverResourceEvent, {
      workflow: WORKFLOW,
      event: "prOpened",
      eventId: "delivery-1",
      fields: { repo: "jive-sh/workflow-platform", prNumber: 999, branch: "ignored-replay" },
      occurredAt: START + 1_000,
    });
    expect(replay).toEqual({ status: "duplicate", taskId: first.taskId });

    const task = await found(backend.query(api.tasks.get, { task: first.taskId }));
    expect(task.fields).toEqual({ repo: "jive-sh/workflow-platform", prNumber: 53, branch: "feat/events" });
    expect(Option.fromUndefinedOr(task.affinityBranch)).toEqual(Option.some({ repo: "jive-sh/workflow-platform", branch: "feat/events" }));
    expect(task.places).toEqual([{ startedBy: "prOpened", place: `line:${lineIdOf({ from: { event: "prOpened" }, to: { step: "triage" } })}` }]);

    const countsAfterReplay = await backend.query(api.workflows.counts, { workflow: WORKFLOW });
    const prOpenedLine = lineIdOf({ from: { event: "prOpened" }, to: { step: "triage" } });
    expect(
      Option.map(
        Arr.findFirst(countsAfterReplay.lines, (line) => line.line === prOpenedLine),
        (line) => line.tasks,
      ),
    ).toEqual(Option.some(1));

    // A different eventId on the same start event creates a second task.
    const second = await backend.mutation(api.events.deliverResourceEvent, {
      workflow: WORKFLOW,
      event: "prOpened",
      eventId: "delivery-2",
      fields: { repo: "jive-sh/workflow-platform", prNumber: 54, branch: "feat/other" },
    });
    expect(second.status).toBe("started");
    expect(second.taskId).not.toBe(first.taskId);

    // The same eventId on a different sourced request event creates its own task.
    const onRequestEvent = await backend.mutation(api.events.deliverResourceEvent, {
      workflow: WORKFLOW,
      event: "prUpdated",
      eventId: "delivery-1",
      fields: { repo: "jive-sh/workflow-platform", prNumber: 53, branch: "feat/events" },
    });
    expect(onRequestEvent.status).toBe("started");
    expect(onRequestEvent.taskId).not.toBe(first.taskId);

    // Verify delivery receipts recorded and cleaned up on workflow removal.
    const receipts = await backend.run(({ db }) =>
      db
        .query("resourceEventDeliveries")
        .withIndex("by_workflow_event_id", (q) => q.eq("workflow", WORKFLOW))
        .take(16),
    );
    expect(receipts).toHaveLength(3);
    expect(nth(receipts, 0)).toMatchObject({
      workflow: WORKFLOW,
      event: "prOpened",
      eventId: "delivery-1",
      taskId: first.taskId,
      deliveredAt: START,
      occurredAt: START - 5_000,
    });

    await backend.mutation(api.workflows.remove, { workflow: WORKFLOW });
    const remaining = await backend.run(({ db }) =>
      db
        .query("resourceEventDeliveries")
        .withIndex("by_workflow_event_id", (q) => q.eq("workflow", WORKFLOW))
        .take(16),
    );
    expect(remaining).toEqual([]);
  });

  test("refuses unregistered workflows, unknown/non-start/unsourced events, and malformed event metadata", async () => {
    const backend = makeBackend();
    await expect(
      backend.mutation(api.events.deliverResourceEvent, {
        workflow: "missing",
        event: "prOpened",
        eventId: "d-1",
        fields: {},
      }),
    ).rejects.toMatchObject({ data: { tag: "WorkflowNotRegistered" } });

    await backend.mutation(api.workflows.register, { graph });

    await expect(
      backend.mutation(api.events.deliverResourceEvent, {
        workflow: WORKFLOW,
        event: "unknown",
        eventId: "d-1",
        fields: {},
      }),
    ).rejects.toMatchObject({ data: { tag: "UnknownEvent" } });

    await expect(
      backend.mutation(api.events.deliverResourceEvent, {
        workflow: WORKFLOW,
        event: "branchChanged",
        eventId: "d-1",
        fields: {},
      }),
    ).rejects.toMatchObject({ data: { tag: "UnknownEvent" } });

    await expect(
      backend.mutation(api.events.deliverResourceEvent, {
        workflow: WORKFLOW,
        event: "manual",
        eventId: "d-1",
        fields: {},
      }),
    ).rejects.toMatchObject({ data: { tag: "InvalidResourceEvent" } });

    await expect(
      backend.mutation(api.events.deliverResourceEvent, {
        workflow: WORKFLOW,
        event: "prOpened",
        eventId: "   ",
        fields: {},
      }),
    ).rejects.toMatchObject({ data: { tag: "InvalidResourceEvent" } });

    await expect(
      backend.mutation(api.events.deliverResourceEvent, {
        workflow: WORKFLOW,
        event: "prOpened",
        eventId: "d-2",
        fields: {},
        occurredAt: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toMatchObject({ data: { tag: "InvalidResourceEvent" } });
  });
});
