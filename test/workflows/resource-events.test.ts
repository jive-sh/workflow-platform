import { describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import componentSchema from "../../component/schema";
import {
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  TaskSchema,
  withEventMapper,
  WORKFLOW_FUNCTIONS_DEFAULTS,
  Workflow,
  workflowAdmissionTables,
  workflowFunctions,
  type AffinityBranch,
  type DeliverResourceEventResult,
  type ResourceEventEnvelope,
  type WorkflowConnectorInventory,
} from "../../src";
import { modules } from "../component/modules";
import { jsonNull } from "../nulls";
import { PROVIDERS } from "./providers";

const noopStep = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const PrTask = TaskSchema.make({
  fields: Schema.Struct({
    repo: Schema.String,
    prNumber: Schema.Number,
    branch: Schema.String,
  }),
});

const DirectTask = TaskSchema.make({
  fields: Schema.Struct({
    title: Schema.String,
    priority: Schema.Number,
  }),
});

/** Workflow using a custom mapper attached via `withEventMapper` (matching BPMN-compiled workflows). */
const renovateBase = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "renovate",
  task: PrTask,
  endStates: ["done"],
  budgets: { agents: 0, cpu: 2 },
  resources: {
    repo: { provider: "git-host", type: "repository", permissions: ["read"] },
  },
  events: {
    prOpened: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "task",
      maybeSource: Option.some({ resource: "repo", eventTypes: ["pull_request.opened", "pull_request.reopened"] }),
    },
    manual: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    branchChanged: { ...Workflow.EVENT_DEFAULTS, kind: "change", field: "branch" },
  },
  steps: (steps) => ({ triage: steps.code(noopStep) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "prOpened" }, to: { step: "triage" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "manual" }, to: { step: "triage" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "branchChanged" }, to: { step: "triage" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "triage", endState: "done" }, to: { end: "done" } },
  ],
});

const renovate = withEventMapper(renovateBase, "prOpened", (event) => {
  if (event.payload["throwBoom"] === true) throw new Error("mapper exploded");
  if (event.payload["author"] !== "renovate[bot]") return Option.none();
  return Option.some({
    repo: event.instance,
    prNumber: event.payload["number"],
    branch: event.payload["head"],
  });
});

/** Workflow with no custom mapper — decodes `event.payload` directly against `task.fields`. */
const direct = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "direct",
  task: DirectTask,
  endStates: ["done"],
  budgets: { agents: 0, cpu: 2 },
  events: {
    ticketCreated: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "request",
      maybeSource: Option.some({ resource: "ticket", eventTypes: ["ticket.created"] }),
    },
  },
  steps: (steps) => ({ handle: steps.code(noopStep) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "ticketCreated" }, to: { step: "handle" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "handle", endState: "done" }, to: { end: "done" } },
  ],
});

const DEFAULT_OPTIONS = { bindRepo: true, registerWorkflows: true } as const;

type DeliverArgs =
  | { readonly workflow: string; readonly event: string; readonly resourceEvent: ResourceEventEnvelope }
  | { readonly workflow: string; readonly event: string; readonly resourceEvent: ResourceEventEnvelope; readonly affinityBranch: AffinityBranch };

const deliverRef = makeFunctionReference<"mutation", DeliverArgs, DeliverResourceEventResult>("workflows:deliverResourceEvent");

const startOrgServer = async (options: { readonly bindRepo: boolean; readonly registerWorkflows: boolean } = DEFAULT_OPTIONS) => {
  const { bindRepo, registerWorkflows } = options;
  const githubConnection = {
    connection: "github:g1",
    system: "github",
    types: [{ provider: "git-host", type: "repository" }],
  };
  const inventory: WorkflowConnectorInventory = {
    findAddress: (connection) =>
      connection === "github:g1" ? Option.some({ connector: { mount: "github", identity: { system: "github" } }, componentConnection: "g1" }) : Option.none(),
    findConnection: async (_ctx, connection) => (connection === "github:g1" ? Option.some(githubConnection) : Option.none()),
    connections: async () => [githubConnection],
    providing: async () => [],
    findComputeConnection: async () => Option.none(),
    inferenceAvailable: async () => false,
    findModelCapacity: async () => Option.none(),
  };
  const functions = workflowFunctions({
    ...WORKFLOW_FUNCTIONS_DEFAULTS,
    organization: "acme",
    workflowNames: ["renovate", "direct"],
    workflows: [renovate, direct],
    components: componentsGeneric(),
    workerModelResources: {},
    inventory,
    otherUses: [],
    boundCalls: PROVIDERS,
    authorizePerson: async () => ({ status: "refused", reason: "test" }),
    findResourceFunction: async () => ({ status: "refused", reason: "test" }),
  });

  const app = convexTest(defineSchema({ ...resourceTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflows.ts": () => Promise.resolve(functions),
  });
  app.registerComponent("renovate", componentSchema, modules);
  app.registerComponent("direct", componentSchema, modules);

  if (bindRepo) {
    await app.run(({ db }) =>
      db.insert("resourceBindings", {
        workflow: "renovate",
        resource: "repo",
        provider: "git-host",
        type: "repository",
        connection: "github:g1",
        instance: "jive-sh/workflow-platform",
        immutableId: "1515672628",
      }),
    );
  }
  if (registerWorkflows) {
    await app.action(makeFunctionReference<"action">("workflows:register"), {});
  }

  return {
    app,
    deliver: (args: {
      readonly workflow: string;
      readonly event: string;
      readonly resourceEvent: ResourceEventEnvelope;
      readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
    }): Promise<DeliverResourceEventResult> =>
      app.mutation(deliverRef, {
        workflow: args.workflow,
        event: args.event,
        resourceEvent: args.resourceEvent,
        ...Record.getSomes({ affinityBranch: args.maybeAffinityBranch }),
      }),
    counts: (workflow: string) => app.query(makeFunctionReference<"query">("workflows:counts"), { workflow }),
    task: (workflow: string, task: string) => app.query(makeFunctionReference<"query">("workflows:task"), { workflow, task }),
    taskStatus: (workflow: string, task: string) => app.query(makeFunctionReference<"query">("workflows:taskStatus"), { workflow, task }),
  };
};

describe("workflowFunctions.deliverResourceEvent", () => {
  const BASE_PR_EVENT: ResourceEventEnvelope = {
    provider: "git-host",
    resourceType: "repository",
    instance: "jive-sh/workflow-platform",
    eventType: "pull_request.opened",
    eventId: "gh-delivery-100",
    occurredAt: 1_700_000_000_000,
    payload: { number: 53, head: "renovate/effect-4.x", author: "renovate[bot]" },
  };

  test("decodes event.payload directly when no custom mapper is attached, and deduplicates replays", async () => {
    const server = await startOrgServer();
    const ticketEvent: ResourceEventEnvelope = {
      provider: "support",
      resourceType: "ticket",
      instance: "helpdesk/main",
      eventType: "ticket.created",
      eventId: "ticket-evt-1",
      occurredAt: 1_700_000_001_000,
      payload: { title: "Fix webhook routing", priority: 1, ignoredExtra: "stripped" },
    };

    const first = await server.deliver({ workflow: "direct", event: "ticketCreated", resourceEvent: ticketEvent, maybeAffinityBranch: Option.none() });
    expect(first).toEqual({ status: "started", taskId: expect.any(String) });
    if (first.status !== "started") throw new Error("expected started");

    const stored = await server.task("direct", first.taskId);
    expect(stored).toMatchObject({ fields: { title: "Fix webhook routing", priority: 1 } });

    const replay = await server.deliver({ workflow: "direct", event: "ticketCreated", resourceEvent: ticketEvent, maybeAffinityBranch: Option.none() });
    expect(replay).toEqual({ status: "duplicate", taskId: first.taskId });

    const second = await server.deliver({
      workflow: "direct",
      event: "ticketCreated",
      resourceEvent: { ...ticketEvent, eventId: "ticket-evt-2", payload: { title: "Second ticket", priority: 2 } },
      maybeAffinityBranch: Option.none(),
    });
    expect(second).toEqual({ status: "started", taskId: expect.any(String) });
    if (second.status !== "started") throw new Error("expected started");
    expect(second.taskId).not.toBe(first.taskId);

    const counts = await server.counts("direct");
    expect(counts).toMatchObject({ lines: [{ tasks: 2 }, { tasks: 0 }] });
  });

  test("runs custom event mapper: starts on Option.some, ignores on Option.none without inserting tasks or deliveries, and deduplicates replays", async () => {
    const server = await startOrgServer();

    // Non-Renovate PR -> mapper returns Option.none() -> { status: "ignored" } and zero tasks created.
    const ignored = await server.deliver({
      workflow: "renovate",
      event: "prOpened",
      resourceEvent: { ...BASE_PR_EVENT, eventId: "gh-human-pr", payload: { number: 12, head: "feat/manual", author: "alex" } },
      maybeAffinityBranch: Option.none(),
    });
    expect(ignored).toEqual({ status: "ignored" });
    expect(await server.counts("renovate")).toMatchObject({ lines: [{ tasks: 0 }, { tasks: 0 }, { tasks: 0 }, { tasks: 0 }] });

    // Re-sending the same eventId with a matching Renovate payload starts a task (ignored did NOT record a delivery receipt!).
    const started = await server.deliver({
      workflow: "renovate",
      event: "prOpened",
      resourceEvent: { ...BASE_PR_EVENT, eventId: "gh-human-pr" },
      maybeAffinityBranch: Option.some({ repo: "jive-sh/workflow-platform", branch: "renovate/effect-4.x" }),
    });
    expect(started).toEqual({ status: "started", taskId: expect.any(String) });
    if (started.status !== "started") throw new Error("expected started");

    expect(await server.task("renovate", started.taskId)).toMatchObject({
      fields: { repo: "jive-sh/workflow-platform", prNumber: 53, branch: "renovate/effect-4.x" },
      affinityBranch: { repo: "jive-sh/workflow-platform", branch: "renovate/effect-4.x" },
    });

    // Replay returns duplicate with the exact same taskId and leaves total queued tasks at 1.
    const duplicate = await server.deliver({
      workflow: "renovate",
      event: "prOpened",
      resourceEvent: { ...BASE_PR_EVENT, eventId: "gh-human-pr" },
      maybeAffinityBranch: Option.none(),
    });
    expect(duplicate).toEqual({ status: "duplicate", taskId: started.taskId });
    expect(await server.counts("renovate")).toMatchObject({
      lines: [
        { line: "event.prOpened>step.triage", tasks: 1 },
        { line: "event.manual>step.triage", tasks: 0 },
        { line: "event.branchChanged>step.triage", tasks: 0 },
        { line: "step.triage.done>end.done", tasks: 0 },
      ],
    });
  });

  test("returns { status: 'refused', reason } cleanly without throwing for unknown workflows, mismatched events, invalid schemas, mapper errors, unbound resources, or unregistered components", async () => {
    const server = await startOrgServer();
    const deliverPr = (workflow: string, event: string, resourceEvent: ResourceEventEnvelope) =>
      server.deliver({ workflow, event, resourceEvent, maybeAffinityBranch: Option.none() });

    expect(await deliverPr("missing", "prOpened", BASE_PR_EVENT)).toEqual({
      status: "refused",
      reason: "workflow missing is not installed in this organization",
    });

    expect(await deliverPr("renovate", "nope", BASE_PR_EVENT)).toEqual({
      status: "refused",
      reason: "workflow renovate has no event nope",
    });

    expect(await deliverPr("renovate", "branchChanged", BASE_PR_EVENT)).toEqual({
      status: "refused",
      reason: "event branchChanged of renovate is a change event, not a task or request start event",
    });

    expect(await deliverPr("renovate", "manual", BASE_PR_EVENT)).toEqual({
      status: "refused",
      reason: "event manual of renovate has no resource event source",
    });

    expect(await deliverPr("renovate", "prOpened", { ...BASE_PR_EVENT, eventType: "pull_request.closed" })).toEqual({
      status: "refused",
      reason: "event prOpened of renovate does not accept resource event type pull_request.closed",
    });

    expect(await deliverPr("renovate", "prOpened", { ...BASE_PR_EVENT, provider: "other", resourceType: "issue" })).toEqual({
      status: "refused",
      reason: "event prOpened of renovate expects git-host repository events, not other issue",
    });

    // Schema-invalid mapped fields
    expect(
      await deliverPr("renovate", "prOpened", {
        ...BASE_PR_EVENT,
        payload: { number: "not-a-number", head: "renovate/deps", author: "renovate[bot]" },
      }),
    ).toEqual({
      status: "refused",
      reason: expect.stringContaining("fields of a renovate task are invalid"),
    });

    // Schema-invalid direct payload
    expect(
      await deliverPr("direct", "ticketCreated", {
        provider: "support",
        resourceType: "ticket",
        instance: "helpdesk/main",
        eventType: "ticket.created",
        eventId: "bad-ticket",
        occurredAt: 1_700_000_001_000,
        payload: { title: "Missing priority" },
      }),
    ).toEqual({
      status: "refused",
      reason: expect.stringContaining("fields of a direct task are invalid"),
    });

    // Throwing event mapper
    expect(await deliverPr("renovate", "prOpened", { ...BASE_PR_EVENT, payload: { throwBoom: true } })).toEqual({
      status: "refused",
      reason: "event mapper for renovate.prOpened failed: mapper exploded",
    });

    // Empty eventId
    expect(await deliverPr("renovate", "prOpened", { ...BASE_PR_EVENT, eventId: "  " })).toEqual({
      status: "refused",
      reason: "resourceEvent.eventId must be a non-empty string",
    });

    // Unbound declared resource
    const unboundServer = await startOrgServer({ bindRepo: false, registerWorkflows: true });
    expect(await unboundServer.deliver({ workflow: "renovate", event: "prOpened", resourceEvent: BASE_PR_EVENT, maybeAffinityBranch: Option.none() })).toEqual({
      status: "refused",
      reason: expect.stringContaining("resource repo of renovate is unbound"),
    });

    // Unregistered workflow component
    const unregisteredServer = await startOrgServer({ bindRepo: true, registerWorkflows: false });
    expect(
      await unregisteredServer.deliver({ workflow: "renovate", event: "prOpened", resourceEvent: BASE_PR_EVENT, maybeAffinityBranch: Option.none() }),
    ).toEqual({
      status: "refused",
      reason: expect.stringContaining("WorkflowNotRegistered"),
    });
  });

  test("delivers resource events to a pre-6.1.0 workflow definition without an eventMappers property at runtime", async () => {
    const legacyDirect = { ...direct };
    Reflect.deleteProperty(legacyDirect, "eventMappers");
    const inventory: WorkflowConnectorInventory = {
      findAddress: () => Option.none(),
      findConnection: async () => Option.none(),
      connections: async () => [],
      providing: async () => [],
      findComputeConnection: async () => Option.none(),
      inferenceAvailable: async () => false,
      findModelCapacity: async () => Option.none(),
    };
    const functions = workflowFunctions({
      ...WORKFLOW_FUNCTIONS_DEFAULTS,
      organization: "acme",
      workflowNames: ["direct"],
      workflows: [legacyDirect],
      components: componentsGeneric(),
      workerModelResources: {},
      inventory,
      otherUses: [],
      boundCalls: PROVIDERS,
      authorizePerson: async () => ({ status: "refused", reason: "test" }),
      findResourceFunction: async () => ({ status: "refused", reason: "test" }),
    });
    const app = convexTest(defineSchema({ ...resourceTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflows.ts": () => Promise.resolve(functions),
    });
    app.registerComponent("direct", componentSchema, modules);
    await app.action(makeFunctionReference<"action">("workflows:register"), {});

    const result = await app.mutation(deliverRef, {
      workflow: "direct",
      event: "ticketCreated",
      resourceEvent: {
        provider: "support",
        resourceType: "ticket",
        instance: "helpdesk/main",
        eventType: "ticket.created",
        eventId: "legacy-evt-1",
        occurredAt: 1_700_000_002_000,
        payload: { title: "Legacy package event", priority: 3 },
      },
    });
    expect(result).toEqual({ status: "started", taskId: expect.any(String) });
  });
});

describe("workflowFunctions.taskStatus", () => {
  test("answers where a task is from its component's status, and null for an id that is no task", async () => {
    const server = await startOrgServer();
    const started = await server.deliver({
      workflow: "direct",
      event: "ticketCreated",
      resourceEvent: {
        provider: "support",
        resourceType: "ticket",
        instance: "helpdesk/main",
        eventType: "ticket.created",
        eventId: "status-evt-1",
        occurredAt: 1_700_000_003_000,
        payload: { title: "Where is it", priority: 1 },
      },
      maybeAffinityBranch: Option.none(),
    });
    if (started.status !== "started") throw new Error("expected started");
    expect(await server.taskStatus("direct", started.taskId)).toEqual({ state: "queued", step: "handle" });
    expect(await server.taskStatus("direct", "no-such-task")).toEqual(jsonNull);
  });
});
