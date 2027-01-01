import { sessionOf, testCredential } from "../sessions";
import { describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Record, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import {
  AgentRunner,
  TaskSchema,
  WORKFLOW_VIEW_DEFAULTS,
  Workflow,
  installWorkflows,
  proposalFunctions,
  proposalTables,
  recordSpendingReading,
  refuseWorkflowListsThatDiffer,
  spendingLimitTables,
  spendingReadArgs,
  workflowAdmissionTables,
  workflowViewFunctions,
  type AuthorizeWorkflowPerson,
  type WorkflowComponentApi,
} from "../../src";
import { jsonNull } from "../nulls";

/** Pin that the generated component API structurally satisfies `WorkflowComponentApi`. */
const checkComponentApi = (api: ComponentApi): WorkflowComponentApi => api;

test("generated ComponentApi structurally satisfies WorkflowComponentApi", () => {
  expect(typeof checkComponentApi).toBe("function");
});

const ORGANIZATION = "acme";
const NULL = jsonNull;

const person = (subject: string, role: "owner" | "member", organization = ORGANIZATION) => ({
  subject,
  issuer: "https://jive.sh",
  tokenIdentifier: `https://jive.sh|${subject}`,
  organization,
  role,
  kind: "person",
});
const owner = person("owner-1", "owner");
const member = person("member-1", "member");
const outsider = person("stranger-1", "owner", "other-org");
const workerIdentity = { subject: "laptop", issuer: "https://jive.sh", tokenIdentifier: "https://jive.sh|laptop", organization: ORGANIZATION, kind: "worker" };
const ciJobIdentity = { subject: "repo:acme/app", issuer: "https://token.actions.githubusercontent.com", tokenIdentifier: "gh|1", kind: "job" };

const STRANGERS: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "an anonymous caller", maybeIdentity: Option.none() },
  { name: "an owner of another organization", maybeIdentity: Option.some(outsider) },
  { name: "a worker", maybeIdentity: Option.some(workerIdentity) },
];
const JOBS: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "a CI job", maybeIdentity: Option.some(ciJobIdentity) },
];
const NOT_OWNERS = [...STRANGERS, ...JOBS, { name: "a member", maybeIdentity: Option.some<object>(member) }];

const IdentitySchema = Schema.Struct({
  organization: Schema.String,
  kind: Schema.Literal("person"),
  role: Schema.Literals(["owner", "member"]),
});
const decodePerson = Schema.decodeUnknownOption(IdentitySchema);

const authorizePerson: AuthorizeWorkflowPerson = async (_ctx, { ownerOnly, sessionToken }) => {
  const maybeIdentity = sessionOf(sessionToken);
  const maybePerson = Option.flatMap(maybeIdentity, (identity) => decodePerson(identity));
  const allowed = Option.exists(maybePerson, (caller) => caller.organization === ORGANIZATION && (!ownerOnly || caller.role === "owner"));
  if (allowed) return { status: "allowed" };
  return {
    status: "refused",
    reason: ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.",
  };
};

/** What a member sees of the organization's workflows, and what an owner sets, over components that record what they are asked. */
const define = (name: string) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      work: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });
const review = define("review");
const plain = define("plain");
/** A workflow whose agent takes one of the models a connector has, so only the organization knows which are free. */
const writing = {
  ...review,
  name: "writing",
  graph: {
    ...review.graph,
    name: "writing",
    resources: { model: { provider: "agentic", type: "generative-inference", permissions: ["generate"] } },
    steps: review.graph.steps.map((step) => ({
      ...step,
      kind: "agent" as const,
      access: { services: [AgentRunner.AgentRunner.key], resources: ["model"] },
    })),
    modelGroups: {},
  },
};

const CODE_RUN = { call: 1, step: "work", startedAt: 1, transcripts: [] };
const RUN = { ...CODE_RUN, modelChoice: { model: "opus", connector: "Claude", resource: "private" } };
const RUN_LIMIT = { inProgress: 2, limit: 3, overridden: true, per: NULL };
const lineTo = (step: string) => Option.getOrThrow(Arr.findFirst(review.graph.lines, ({ to }) => "step" in to && to.step === step)).id;
const SOURCE = { name: "jive-agentic-workflow-review", version: "1.2.0" };
const COUNTS = {
  lines: [
    { line: lineTo("work"), tasks: 7 },
    { line: "step.work.done>end.done", tasks: 100 },
  ],
  steps: [
    { step: "work", tasks: 2 },
    { step: "check", tasks: 3 },
  ],
  ends: [{ end: "done", tasks: 9 }],
  budgets: [{ kind: "cpu", used: 1, limit: 1 }],
  runLimit: RUN_LIMIT,
};
const ANSWERS: Readonly<Record<string, unknown>> = {
  "workflows.get": { graph: review.graph, version: "v1", package: SOURCE },
  "workflows.counts": COUNTS,
  "workflows.overview": { version: "v1", package: SOURCE, counts: COUNTS },
  "steps.activityRuntime": { asOf: 5, steps: {}, edges: {} },
  "steps.activityNow": { steps: {}, edges: {} },
  "steps.activityFinished": { asOf: 5, steps: {}, edges: {} },
  "steps.stepStats": { runs: 4 },
  "steps.stepRuns": { page: [RUN, CODE_RUN], isDone: true, continueCursor: "" },
  "places.tasksAt": { page: [], isDone: true, continueCursor: "" },
  "tasks.get": { id: "t1", stepRuns: [RUN] },
  "tasks.list": { page: [{ id: "t1", fields: { name: "a" }, at: { manual: "work" } }], isDone: true, continueCursor: "" },
  "tasks.notesPage": { page: [{ workflow: "review", note: "moved by hand to step work, from end:done", at: 3 }], isDone: true, continueCursor: "" },
  "tasks.moveTo": { status: "running", step: "work" },
  "own.createTask": "t9",
};

interface Call {
  readonly workflow: string;
  readonly name: string;
  readonly args: unknown;
}
const start = (changed: Readonly<Record<string, unknown>> = {}, workflows = [review, plain, writing]) => {
  const calls: Array<Call> = [];
  const answers = { ...ANSWERS, ...changed };
  const app = convexTest(defineSchema({ ...workflowAdmissionTables, ...spendingLimitTables, ...proposalTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflowView.ts": () =>
      Promise.resolve(workflowViewFunctions({ ...WORKFLOW_VIEW_DEFAULTS, workflows, components: componentsGeneric(), authorizePerson })),
    "./convex/proposals.ts": () => Promise.resolve(proposalFunctions({ authorizePerson })),
    "./convex/workflows.ts": () =>
      Promise.resolve({
        ...Object.fromEntries(
          ["counts", "modelGroups"].map((name) => [
            name,
            queryGeneric((_ctx, args) => {
              calls.push({ workflow: "the organization", name, args });
              return Option.getOrElse(Record.get(answers, `own.${name}`), () => NULL);
            }),
          ]),
        ),
        createTask: mutationGeneric((_ctx, args) => {
          calls.push({ workflow: "the organization", name: "createTask", args });
          return Option.getOrElse(Record.get(answers, "own.createTask"), () => NULL);
        }),
      }),
  });
  for (const { name: workflow } of workflows) {
    const answering = (module: string, name: string) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
      calls.push({ workflow, name: `${module}.${name}`, args });
      return Option.getOrElse(Record.get(answers, `${module}.${name}`), () => NULL);
    };
    const reads = (module: string, ...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, queryGeneric(answering(module, name))]));
    const writes = (module: string, ...names: ReadonlyArray<string>) =>
      Object.fromEntries(names.map((name) => [name, mutationGeneric(answering(module, name))]));
    app.registerComponent(workflow, defineSchema({}), {
      [`./${workflow}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${workflow}/workflows.ts`]: () =>
        Promise.resolve({ ...reads("workflows", "get", "counts", "overview"), ...writes("workflows", "setPaused", "setRunLimit", "setBudgets") }),
      [`./${workflow}/steps.ts`]: () => Promise.resolve(reads("steps", "activityNow", "activityFinished", "activityRuntime", "stepStats", "stepRuns")),
      [`./${workflow}/places.ts`]: () => Promise.resolve(reads("places", "tasksAt")),
      [`./${workflow}/tasks.ts`]: () => Promise.resolve({ ...reads("tasks", "get", "list", "notesPage"), ...writes("tasks", "moveTo") }),
    });
  }
  const as = (maybeIdentity: Option.Option<object>) => {
    const credential = testCredential(maybeIdentity);
    return {
      read: (name: string, args: object = {}): Promise<unknown> =>
        app.query(makeFunctionReference<"query">(name.includes(":") ? name : `workflowView:${name}`), {
          ...args,
          ...(name === "proposals:put" || name === "proposals:remove" ? {} : credential),
        }),
      set: (name: string, args: object): Promise<unknown> =>
        app.mutation(makeFunctionReference<"mutation">(name.includes(":") ? name : `workflowView:${name}`), {
          ...args,
          ...(name === "proposals:put" || name === "proposals:remove" ? {} : credential),
        }),
    };
  };
  return { app, calls, as, member: as(Option.some(member)), owner: as(Option.some(owner)) };
};
const refused = (tag: string) => ({ data: expect.objectContaining({ tag }) });
const page = { paginationOpts: { numItems: 20, cursor: NULL } };

describe("a member", () => {
  test.each([
    { name: "workflow", args: { workflow: "review" }, asks: "workflows.get" },
    { name: "counts", args: { workflow: "review" }, asks: "workflows.counts" },
    { name: "activityRuntime", args: { workflow: "review", asOf: 1_798_000_000_000 }, asks: "steps.activityRuntime" },
    { name: "activityNow", args: { workflow: "review" }, asks: "steps.activityNow" },
    { name: "activityFinished", args: { workflow: "review", asOf: 1_798_000_000_000 }, asks: "steps.activityFinished" },
    { name: "tasksAt", args: { workflow: "review", place: { inFrontOf: "work" }, ...page }, asks: "places.tasksAt" },
    { name: "stepStats", args: { workflow: "review", step: "work", since: 1, until: 2 }, asks: "steps.stepStats" },
  ])("reads $name of a workflow from its component, as the dashboard asks", async ({ name, args, asks }) => {
    const { member: caller, calls } = start();
    expect(await caller.read(name, args)).toEqual(Option.getOrThrow(Record.get(ANSWERS, asks)));
    expect(calls).toEqual([{ workflow: "review", name: asks, args }]);
  });

  const shown = { ...CODE_RUN, modelChoice: { model: "opus", connector: "Claude" } };
  test("sees which model a run used and on which connector, never the resource it was bound to", async () => {
    const { member: caller, calls } = start();
    expect(await caller.read("stepRuns", { workflow: "review", step: "work", ...page })).toEqual({ page: [shown, CODE_RUN], isDone: true, continueCursor: "" });
    expect(await caller.read("task", { workflow: "review", task: "t1" })).toEqual({ id: "t1", stepRuns: [shown] });
    expect(calls).toEqual([
      { workflow: "review", name: "steps.stepRuns", args: { workflow: "review", step: "work", ...page } },
      { workflow: "review", name: "tasks.get", args: { task: "t1" } },
    ]);
  });

  test("is told of a task that isn't there", async () => {
    expect(await start({ "tasks.get": NULL }).member.read("task", { workflow: "review", task: "gone" })).toEqual(NULL);
  });

  test("sees each installed workflow, with the tasks waiting on its lines apart from those that ended", async () => {
    const seen = {
      version: "v1",
      package: SOURCE,
      queued: 7,
      inSteps: 5,
      ends: [{ end: "done", tasks: 9 }],
      budgets: [{ kind: "cpu", used: 1, limit: 1 }],
      runLimit: RUN_LIMIT,
    };
    const { member: caller, calls } = start();
    expect(await caller.read("list")).toEqual([
      { name: "review", usesAgents: false, usesCode: true, registered: seen },
      { name: "plain", usesAgents: false, usesCode: true, registered: seen },
      { name: "writing", usesAgents: true, usesCode: false, registered: seen },
    ]);
    // One question to each workflow's component, with the graph this app installs, so it reads no graph to answer.
    expect(calls).toEqual(
      [review, plain, writing].map(({ name, graph }) => ({ workflow: name, name: "workflows.overview", args: { workflow: name, installed: graph } })),
    );
    const older = start({ "workflows.overview": { version: "v1", counts: { lines: [], steps: [], ends: [], budgets: [] } } }, [review]);
    expect(await older.member.read("list")).toEqual([
      { name: "review", usesAgents: false, usesCode: true, registered: { version: "v1", queued: 0, inSteps: 0, ends: [], budgets: [] } },
    ]);
    const early = start({ "workflows.overview": NULL }, [review]);
    expect(await early.member.read("list")).toEqual([{ name: "review", usesAgents: false, usesCode: true, registered: NULL }]);
    expect(early.calls.map(({ name }) => name)).toEqual(["workflows.overview"]);
  });

  test("sees a workflow that uses models as the organization reads it, which knows its connectors' accounts", async () => {
    const modelGroups = { writer: [{ model: "opus" }] };
    const { member: caller, calls } = start({ "own.counts": { lines: ["own"] }, "own.modelGroups": modelGroups });
    expect(await caller.read("counts", { workflow: "writing" })).toEqual({ lines: ["own"] });
    expect(await caller.read("activityRuntime", { workflow: "writing", asOf: 5 })).toEqual({ asOf: 5, steps: {}, edges: {}, modelGroups });
    expect(calls).toEqual([
      { workflow: "the organization", name: "counts", args: { workflow: "writing" } },
      { workflow: "writing", name: "steps.activityRuntime", args: { workflow: "writing", asOf: 5 } },
      { workflow: "the organization", name: "modelGroups", args: { workflow: "writing", sessionToken: expect.stringMatching(/^jive_org_/) } },
    ]);
    expect(await start().member.read("activityRuntime", { workflow: "writing", asOf: 5 })).toEqual({ asOf: 5, steps: {}, edges: {} });
    const unregistered = start({ "steps.activityRuntime": NULL, "own.modelGroups": modelGroups });
    expect(await unregistered.member.read("activityRuntime", { workflow: "writing", asOf: 5 })).toEqual(NULL);
    expect(unregistered.calls).toHaveLength(1);
  });

  test("follows a workflow's tasks now with its model groups' routing, and reads its history without", async () => {
    const modelGroups = { writer: [{ model: "opus" }] };
    const { member: caller, calls } = start({ "own.modelGroups": modelGroups });
    expect(await caller.read("activityNow", { workflow: "writing" })).toEqual({ steps: {}, edges: {}, modelGroups });
    expect(await caller.read("activityFinished", { workflow: "writing", asOf: 5 })).toEqual({ asOf: 5, steps: {}, edges: {} });
    expect(calls).toEqual([
      { workflow: "writing", name: "steps.activityNow", args: { workflow: "writing" } },
      { workflow: "the organization", name: "modelGroups", args: { workflow: "writing", sessionToken: expect.stringMatching(/^jive_org_/) } },
      { workflow: "writing", name: "steps.activityFinished", args: { workflow: "writing", asOf: 5 } },
    ]);
    expect(await start().member.read("activityNow", { workflow: "review" })).toEqual({ steps: {}, edges: {} });
  });

  test.each([
    { name: "workflow", args: {} },
    { name: "counts", args: {} },
    { name: "activityRuntime", args: { asOf: 1 } },
    { name: "activityNow", args: {} },
    { name: "activityFinished", args: { asOf: 1 } },
    { name: "task", args: { task: "t1" } },
  ])("reads no $name of a workflow the organization doesn't install", async ({ name, args }) => {
    const { member: caller, calls } = start();
    await expect(caller.read(name, { workflow: "other", ...args })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    expect(calls).toEqual([]);
  });
});

test.each([...STRANGERS, ...JOBS])("$name reads nothing", async ({ maybeIdentity }) => {
  const { as, calls } = start();
  const caller = as(maybeIdentity);
  const reads: ReadonlyArray<readonly [string, object]> = [
    ["list", {}],
    ["workflow", { workflow: "review" }],
    ["activityRuntime", { workflow: "review", asOf: 1 }],
    ["activityNow", { workflow: "review" }],
    ["activityFinished", { workflow: "review", asOf: 1 }],
    ["counts", { workflow: "review" }],
    ["tasksAt", { workflow: "review", place: { step: "work" }, ...page }],
    ["stepStats", { workflow: "review", step: "work", since: 0 }],
    ["stepRuns", { workflow: "review", step: "work", ...page }],
    ["task", { workflow: "review", task: "t1" }],
    ["workflowPause", {}],
    ["spendingLimit", {}],
    ["proposals:list", { workflow: "review" }],
    ["proposals:get", { workflow: "review", ref: "pull/1" }],
  ];
  for (const [name, args] of reads) await expect(caller.read(name, args)).rejects.toMatchObject(refused("WorkflowAccessRefused"));
  expect(calls).toEqual([]);
});

describe("an owner", () => {
  test.each([
    { name: "setRunLimit", args: { workflow: "review", limit: 3 } },
    { name: "setRunLimit", args: { workflow: "review", limit: NULL } },
    { name: "setBudgets", args: { workflow: "review", budgets: { agents: 2, cpu: 0 } } },
  ])("sets a workflow's own limits: $name $args", async ({ name, args }) => {
    const { owner: caller, calls } = start();
    expect(await caller.set(name, args)).toEqual(NULL);
    expect(calls).toEqual([{ workflow: "review", name: `workflows.${name}`, args }]);
  });

  test.each([
    { agents: -1, cpu: 1 },
    { agents: 1, cpu: -1 },
    { agents: 1, cpu: 1.5 },
    { agents: 0.5, cpu: 1 },
  ])("sets no budget that isn't a whole number from 0: %p", async (budgets) => {
    const { owner: caller, calls } = start();
    await expect(caller.set("setBudgets", { workflow: "review", budgets })).rejects.toMatchObject(refused("InvalidBudgets"));
    expect(calls).toEqual([]);
  });

  test("stops every workflow at once and lets them go on, which every member sees", async () => {
    const { app, owner: caller, member: other, calls } = start();
    const row = () => app.run(({ db }) => db.query("workflowAdmission").withIndex("by_creation_time").take(256));
    expect(await other.read("workflowPause")).toBe(false);
    await caller.set("setWorkflowPause", { paused: false });
    expect(await row()).toEqual([]);
    for (const paused of [true, true, false]) {
      expect(await caller.set("setWorkflowPause", { paused })).toEqual(NULL);
      expect(await other.read("workflowPause")).toBe(paused);
      expect(await row()).toMatchObject([{ paused }]);
      expect(calls.slice(-3)).toEqual(
        ["review", "plain", "writing"].map((workflow) => ({ workflow, name: "workflows.setPaused", args: { workflow, paused } })),
      );
    }
  });

  test("sets what the organization may spend, which every member sees", async () => {
    const { app, owner: caller, member: other } = start();
    expect(await other.read("spendingLimit")).toEqual({ limit: NULL, reading: NULL, failedSince: NULL, holds: false });
    for (const limit of [95, 80]) {
      expect(await caller.set("setSpendingLimit", { limit })).toEqual(NULL);
      expect(await other.read("spendingLimit")).toEqual({ limit: { limit, setAt: expect.any(Number) }, reading: NULL, failedSince: NULL, holds: false });
    }
    expect(await app.run(({ db }) => db.query("spendingLimit").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test.each([{ limit: -1 }, { limit: Number.NaN }, { limit: Number.POSITIVE_INFINITY }])("sets no spending limit of $limit", async ({ limit }) => {
    const { app, owner: caller } = start();
    await expect(caller.set("setSpendingLimit", { limit })).rejects.toMatchObject(refused("InvalidSpendingLimit"));
    expect(await app.run(({ db }) => db.query("spendingLimit").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("sets nothing of a workflow the organization doesn't install", async () => {
    const { owner: caller, calls } = start();
    await expect(caller.set("setRunLimit", { workflow: "other", limit: 1 })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(caller.set("setBudgets", { workflow: "other", budgets: { agents: 1, cpu: 1 } })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    expect(calls).toEqual([]);
  });
});

test.each([...NOT_OWNERS])("$name sets nothing", async ({ maybeIdentity }) => {
  const { app, as, calls } = start();
  const caller = as(maybeIdentity);
  for (const [name, args] of [
    ["setWorkflowPause", { paused: true }],
    ["setRunLimit", { workflow: "review", limit: 1 }],
    ["setBudgets", { workflow: "review", budgets: { agents: 1, cpu: 1 } }],
    ["setSpendingLimit", { limit: 1 }],
  ] as const) {
    await expect(caller.set(name, args)).rejects.toMatchObject(refused("WorkflowAccessRefused"));
  }
  expect(calls).toEqual([]);
  expect(
    await app.run(async ({ db }) => [
      ...(await db.query("workflowAdmission").withIndex("by_creation_time").take(256)),
      ...(await db.query("spendingLimit").withIndex("by_creation_time").take(256)),
    ]),
  ).toEqual([]);
});

describe("what the organization has spent", () => {
  type Read = (typeof spendingReadArgs.read)["type"];
  const good = (used: number, readAt: number): Read => ({ kind: "read", reading: { used, readAt } });
  const failed = (at: number): Read => ({ kind: "failed", failure: { error: "the usage endpoint answered 500", at } });
  const after = async (...reads: ReadonlyArray<Read>) => {
    const { app, owner: caller, member: other } = start();
    await caller.set("setSpendingLimit", { limit: 50 });
    for (const read of reads) await app.run((ctx) => recordSpendingReading(ctx, { read }));
    expect(await app.run(({ db }) => db.query("spendingLimit").withIndex("by_creation_time").take(256))).toHaveLength(1);
    return await other.read("spendingLimit");
  };

  test("holds the agent steps back at the limit, by the newest good reading", async () => {
    expect(await after(good(60, 1))).toMatchObject({ limit: { limit: 50 }, reading: { used: 60, readAt: 1 }, failedSince: NULL, holds: true });
    expect(await after(good(60, 1), good(10, 2))).toMatchObject({ reading: { used: 10 }, holds: false });
  });

  test("is judged by a new limit too", async () => {
    const { app, owner: caller, member: other } = start();
    await app.run((ctx) => recordSpendingReading(ctx, { read: good(60, 1) }));
    for (const [limit, holds] of [
      [50, true],
      [70, false],
    ] as const) {
      await caller.set("setSpendingLimit", { limit });
      expect(await other.read("spendingLimit")).toMatchObject({ limit: { limit }, reading: { used: 60 }, holds });
    }
  });

  test("goes on holding them when a read fails, and says since when", async () => {
    expect(await after(good(60, 1), failed(2))).toMatchObject({ reading: { used: 60 }, failedSince: { at: 2 }, holds: true });
    expect(await after(good(60, 1), failed(2), good(10, 3))).toMatchObject({ reading: { used: 10 }, failedSince: NULL, holds: false });
  });

  test("is changed by nothing older than the newest good reading", async () => {
    expect(await after(good(60, 5), good(10, 4), failed(3))).toMatchObject({ reading: { used: 60, readAt: 5 }, failedSince: NULL, holds: true });
    expect(await after(good(60, 5), good(10, 5))).toMatchObject({ reading: { used: 10 } });
  });

  test("is kept before anyone sets a limit", async () => {
    const { app, member: other } = start();
    await app.run((ctx) => recordSpendingReading(ctx, { read: failed(1) }));
    await app.run((ctx) => recordSpendingReading(ctx, { read: good(60, 2) }));
    expect(await other.read("spendingLimit")).toMatchObject({ limit: NULL, reading: { used: 60 }, failedSince: NULL, holds: false });
  });
});

describe("a proposed version of a workflow", () => {
  const graph = { ...review.graph, endStates: [...review.graph.endStates, "skipped"] };
  const proposal = { workflow: "review", ref: "pull/12", title: "Skip some", source: "https://github.com/acme/review/pull/12", graph };
  const asDeployment = (server: ReturnType<typeof start>) => server.as(Option.none());

  test("is put by the deployment, and replaced under the same ref", async () => {
    const server = start();
    expect(await asDeployment(server).set("proposals:put", proposal)).toEqual(NULL);
    const first = Option.getOrThrow(Arr.head(await server.app.run(({ db }) => db.query("workflowProposals").withIndex("by_creation_time").take(256))));
    await asDeployment(server).set("proposals:put", { ...proposal, title: "Skip some items" });
    const rows = await server.app.run(({ db }) => db.query("workflowProposals").withIndex("by_creation_time").take(256));
    expect(rows).toMatchObject([{ title: "Skip some items", createdAt: first.createdAt }]);
    expect(await server.member.read("proposals:get", { workflow: "review", ref: "pull/12" })).toEqual({
      ...proposal,
      title: "Skip some items",
      updatedAt: expect.any(Number),
    });
    expect(await server.member.read("proposals:get", { workflow: "review", ref: "pull/13" })).toEqual(NULL);
    expect(await server.member.read("proposals:get", { workflow: "plain", ref: "pull/12" })).toEqual(NULL);
  });

  test("is listed with its workflow's others, the newest first, without its graph", async () => {
    const server = start();
    const { graph: _graph, ...summary } = proposal;
    await server.app.run(async ({ db }) => {
      for (const [ref, updatedAt] of [
        ["pull/1", 1],
        ["pull/3", 3],
        ["pull/2", 2],
      ] as const) {
        await db.insert("workflowProposals", { ...proposal, ref, createdAt: 0, updatedAt });
      }
      await db.insert("workflowProposals", { ...proposal, workflow: "plain", createdAt: 0, updatedAt: 9 });
    });
    expect(await server.member.read("proposals:list", { workflow: "review" })).toEqual(
      [3, 2, 1].map((one) => ({ ...summary, ref: `pull/${one}`, updatedAt: one })),
    );
  });

  test("is removed by the deployment, alone", async () => {
    const server = start();
    for (const ref of ["pull/1", "pull/2"]) await asDeployment(server).set("proposals:put", { ...proposal, ref });
    for (const ref of ["pull/1", "pull/1"]) expect(await asDeployment(server).set("proposals:remove", { workflow: "review", ref })).toEqual(NULL);
    expect(await server.member.read("proposals:list", { workflow: "review" })).toMatchObject([{ ref: "pull/2" }]);
  });

  test.each([
    {
      name: "a graph the platform wouldn't run",
      wrong: { graph: { ...graph, lines: [...graph.lines, { id: "event.arrive>step.missing", from: { event: "arrive" }, to: { step: "missing" } }] } },
    },
    { name: "another workflow's graph", wrong: { workflow: "plain" } },
    { name: "a ref with a space", wrong: { ref: "my branch" } },
    { name: "a ref over two lines", wrong: { ref: "a\nb" } },
    { name: "no ref", wrong: { ref: "" } },
    { name: "a ref of 201 characters", wrong: { ref: "r".repeat(201) } },
  ])("isn't stored with $name", async ({ wrong }) => {
    const server = start();
    await expect(asDeployment(server).set("proposals:put", { ...proposal, ...wrong })).rejects.toMatchObject(refused("ProposalRefused"));
    expect(await server.app.run(({ db }) => db.query("workflowProposals").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("is written by the deployment's own key alone", () => {
    const { put, remove } = proposalFunctions({ authorizePerson });
    for (const written of [put, remove]) {
      const flags = new Map(Object.entries(written));
      expect(Option.contains(Option.fromUndefinedOr(flags.get("isInternal")), true)).toBe(true);
      expect(Option.contains(Option.fromUndefinedOr(flags.get("isPublic")), true)).toBe(false);
    }
  });
});

test("a workflow without a component can't be read, nor one listed twice or mismatched", () => {
  const thrown = (make: () => unknown): unknown => {
    try {
      return make();
    } catch (error) {
      return error;
    }
  };
  expect(thrown(() => workflowViewFunctions({ ...WORKFLOW_VIEW_DEFAULTS, workflows: [review], components: {}, authorizePerson }))).toMatchObject(
    refused("WorkflowNotInstalled"),
  );
  expect(
    thrown(() => workflowViewFunctions({ ...WORKFLOW_VIEW_DEFAULTS, workflows: [review, review], components: componentsGeneric(), authorizePerson })),
  ).toMatchObject(refused("WorkflowListedTwice"));
  expect(thrown(() => refuseWorkflowListsThatDiffer({ workflowNames: ["review"], workflows: [plain] }))).toMatchObject(refused("WorkflowListsDiffer"));

  const mounted: Array<string> = [];
  installWorkflows({ app: { use: (_component, { name }) => mounted.push(name) }, component: { id: "wp" }, workflowNames: ["review", "plain"] });
  expect(mounted).toEqual(["review", "plain"]);
  expect(thrown(() => installWorkflows({ app: { use: () => {} }, component: { id: "wp" }, workflowNames: ["review", "review"] }))).toMatchObject(
    refused("WorkflowListedTwice"),
  );
});

describe("a workflow's tasks, notes, new tasks and moves", () => {
  test("a member reads a workflow's tasks and one task's notes from its own component, a page at a time", async () => {
    const { member: caller, calls } = start();
    expect(await caller.read("tasks", { workflow: "review", ...page })).toEqual(Option.getOrThrow(Record.get(ANSWERS, "tasks.list")));
    expect(await caller.read("taskNotes", { workflow: "review", task: "t1", ...page })).toEqual(Option.getOrThrow(Record.get(ANSWERS, "tasks.notesPage")));
    expect(calls).toEqual([
      { workflow: "review", name: "tasks.list", args: { workflow: "review", ...page } },
      { workflow: "review", name: "tasks.notesPage", args: { workflow: "review", task: "t1", ...page } },
    ]);
    // A task no note page knows, there or anywhere, reads as none: the component answers for its own workflow only.
    expect(await start({ "tasks.notesPage": NULL }).member.read("taskNotes", { workflow: "review", task: "elsewhere", ...page })).toEqual(NULL);
  });

  test("an owner moves a task through the workflow's component, and its answer comes back as it is", async () => {
    const { owner: caller, calls } = start();
    expect(await caller.set("moveTaskTo", { workflow: "review", task: "t1", step: "work" })).toEqual({ status: "running", step: "work" });
    expect(calls).toEqual([{ workflow: "review", name: "tasks.moveTo", args: { workflow: "review", task: "t1", step: "work" } }]);
  });

  test("an owner creates a task through the organization's own createTask, with the workflow's one task event", async () => {
    const { owner: caller, calls } = start();
    expect(await caller.set("createTask", { workflow: "review", fields: { name: "a" } })).toEqual({ task: "t9" });
    expect(await caller.set("createTask", { workflow: "review", fields: { name: "b" }, event: "arrive" })).toEqual({ task: "t9" });
    expect(calls).toEqual([
      { workflow: "the organization", name: "createTask", args: { workflow: "review", event: "arrive", fields: { name: "a" } } },
      { workflow: "the organization", name: "createTask", args: { workflow: "review", event: "arrive", fields: { name: "b" } } },
    ]);
  });

  test("a task of a workflow with several task events needs its event named, and the error names them", async () => {
    const twice = {
      ...review,
      name: "twice",
      graph: { ...review.graph, name: "twice", events: [...review.graph.events, { id: "second", kind: "task" as const }] },
    };
    const { owner: caller, calls } = start({}, [review, twice]);
    await expect(caller.set("createTask", { workflow: "twice", fields: { name: "a" } })).rejects.toMatchObject({
      data: { tag: "EventNeeded", message: "workflow twice has 2 task events, so name the event to create the task through: one of arrive, second" },
    });
    expect(calls).toEqual([]);
  });

  test.each(NOT_OWNERS)("$name neither creates nor moves a task", async ({ maybeIdentity }) => {
    const { as, calls } = start();
    const caller = as(maybeIdentity);
    await expect(caller.set("createTask", { workflow: "review", fields: { name: "a" } })).rejects.toMatchObject(refused("WorkflowAccessRefused"));
    await expect(caller.set("moveTaskTo", { workflow: "review", task: "t1", step: "work" })).rejects.toMatchObject(refused("WorkflowAccessRefused"));
    expect(calls).toEqual([]);
  });

  test.each([...STRANGERS, ...JOBS])("$name reads no tasks and no notes", async ({ maybeIdentity }) => {
    const { as, calls } = start();
    const caller = as(maybeIdentity);
    await expect(caller.read("tasks", { workflow: "review", ...page })).rejects.toMatchObject(refused("WorkflowAccessRefused"));
    await expect(caller.read("taskNotes", { workflow: "review", task: "t1", ...page })).rejects.toMatchObject(refused("WorkflowAccessRefused"));
    expect(calls).toEqual([]);
  });

  test("a workflow the organization doesn't install has no tasks to list, create or move", async () => {
    const { owner: caller, calls } = start();
    await expect(caller.read("tasks", { workflow: "other", ...page })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(caller.set("createTask", { workflow: "other", fields: {} })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(caller.set("moveTaskTo", { workflow: "other", task: "t1", step: "work" })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    expect(calls).toEqual([]);
  });
});
