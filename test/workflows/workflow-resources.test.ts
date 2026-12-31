import { describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Record, Schema, Struct } from "effect";
import {
  AgentRunner,
  MODEL_BINDING_DEFAULTS,
  OrganizationModels,
  OrganizationResources,
  TaskSchema,
  Workflow,
  WorkflowDeclarations,
  boundCallResolver,
  computeLauncherTables,
  installedWorkflowsOf,
  machineLaunchUses,
  permittedOffers,
  resourceTables,
  type ActivityModelBinding,
  type ConnectorAddress,
  type ConnectorConnection,
  type ConnectorGrant,
  type ModelConnectorInventory,
  type ModelReport,
  type ResourceConnectorInventory,
  type ResourceDataModel,
  type ResourceReads,
  type ResourceWrites,
} from "../../src";
import { jsonNull, nulls } from "../nulls";
import { PROVIDERS } from "./providers";

const ORGANIZATION = "acme";
const NULL = jsonNull;
const SHARE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OTHER_SHARE = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const base = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review",
  maybePackage: Option.some({ name: "review-workflow", version: "1.0.0" }),
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 1, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    write: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
    check: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
  ],
});

type Resources = Readonly<Record<string, { readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>>;
const RESOURCES: Resources = {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
  data: { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
  code: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
  opus: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  spare: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  judge: { provider: "classifier", type: "classifier", permissions: ["classify"] },
};
const OPUS_DECLARED = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
const WRITER = {
  writer: {
    kind: "agent" as const,
    choices: [
      { resource: "opus", model: "big" },
      { resource: "spare", model: "small" },
    ],
  },
};
const JUDGING = { judging: { kind: "decision" as const, choices: [{ resource: "judge", model: "jev" }] } };

const bound = (resource: keyof typeof RESOURCES, connection: string, instance: string, more: object = {}) => {
  const { provider, type } = Option.getOrThrow(Record.get(RESOURCES, resource));
  return { workflow: "review", resource, provider, type, connection, instance, ...more };
};
const BOUND = {
  machines: bound("machines", "compute:c1", "pool"),
  data: bound("data", "compute:c1", "pool/data"),
  code: bound("code", "github:g1", "acme/app"),
  opus: bound("opus", "models:a1", "one"),
  spare: bound("spare", "models:a1", "two"),
  judge: bound("judge", "models:a1", "jev"),
};
const OPUS = { connection: "models:a1", provider: "agentic", type: "generative-inference", instance: "one" };

interface Server {
  readonly resources: Resources;
  readonly lists: ReadonlyArray<string>;
  readonly maybeGroup: Option.Option<string>;
  readonly groups: Readonly<
    Record<string, { readonly kind: "agent" | "decision"; readonly choices: ReadonlyArray<{ readonly resource: string; readonly model: string }> }>
  >;
  readonly bindings: ReadonlyArray<object>;
  readonly computeSystem: string;
  readonly preparation: ReadonlyArray<object>;
  readonly launches: ReadonlyArray<object>;
  readonly runs: Readonly<Record<string, object>>;
  readonly recent: ReadonlyArray<object>;
  readonly claims: ReadonlyArray<object>;
  readonly capacity: (input: {
    readonly instance: string;
    readonly maybeModel: Option.Option<string>;
  }) => Pick<ActivityModelBinding, "available" | "maybeWindows" | "maybePlan">;
  readonly provides: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
  readonly workerModels: ReadonlyArray<string>;
  /** Whether the organization's providers name the permissions they pin, as those defined with 0.11.0 of their abstract do. */
  readonly providersPin: boolean;
}
const SERVER: Server = {
  resources: RESOURCES,
  lists: Object.keys(RESOURCES),
  maybeGroup: Option.none(),
  groups: {},
  bindings: Object.values(BOUND),
  computeSystem: "digitalocean",
  preparation: [{ organization: ORGANIZATION, mount: "compute", active: true, workerScopedPool: "pool" }],
  launches: [],
  runs: {},
  recent: [],
  claims: [],
  capacity: () => ({ ...MODEL_BINDING_DEFAULTS, available: true }),
  provides: [
    { provider: "agentic", type: "generative-inference" },
    { provider: "classifier", type: "classifier" },
  ],
  workerModels: [],
  providersPin: true,
};
const WRITING: Server = { ...SERVER, maybeGroup: Option.some("writer"), groups: { ...WRITER, ...JUDGING }, lists: ["opus", "spare"] };

const canonicalizeGitHost = (declared: { readonly provider: string; readonly type: string }, instance: string): string =>
  declared.provider === "git-host" && declared.type === "repository" ? instance.toLowerCase() : instance;
const { pinnedPermissionsOf } = boundCallResolver(PROVIDERS);

interface RecordedGrant {
  readonly connection: string;
  readonly holder: string;
  readonly grants: ReadonlyArray<ConnectorGrant>;
}

const start = async (server: Server) => {
  const allowCalls: Array<RecordedGrant> = [];
  const graph = {
    ...base.graph,
    resources: Record.map(server.resources, (declared) => ({ ...declared, permissions: [...declared.permissions] })),
    modelGroups: Record.map(server.groups, (group) => ({ ...group, choices: [...group.choices] })),
    steps: base.graph.steps.map((step) =>
      step.id === "write" && Option.isSome(server.maybeGroup)
        ? {
            ...step,
            kind: "agent" as const,
            modelGroup: server.maybeGroup.value,
            access: { services: [AgentRunner.AgentRunner.key], resources: [...server.lists] },
          }
        : { ...step, access: { services: [], resources: step.id === "write" ? [...server.lists] : [] } },
    ),
  };
  const { byName } = installedWorkflowsOf({ workflows: [{ ...base, graph }], components: componentsGeneric() });
  const declarations = new WorkflowDeclarations(byName, { review: [...server.workerModels] });

  const connectors: Readonly<
    Record<
      string,
      {
        readonly system: string;
        readonly connections: ReadonlyArray<string>;
        readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
      }
    >
  > = {
    compute: {
      system: server.computeSystem,
      connections: ["c1", "c2"],
      types: [
        { provider: "compute", type: "worker" },
        { provider: "compute", type: "filesystem" },
      ],
    },
    github: { system: "github", connections: ["g1", "g2"], types: [{ provider: "git-host", type: "repository" }] },
    models: { system: "claude", connections: ["a1", "a2"], types: server.provides },
  };

  const findAddress = (connection: string): Option.Option<ConnectorAddress> => {
    const separator = connection.indexOf(":");
    if (separator <= 0 || separator === connection.length - 1) return Option.none();
    const mount = connection.slice(0, separator);
    return Option.map(Record.get(connectors, mount), ({ system }) => ({
      connector: { mount, identity: { system } },
      componentConnection: connection.slice(separator + 1),
    }));
  };

  const inventory: ResourceConnectorInventory & ModelConnectorInventory = {
    findAddress,
    findConnection: async (_ctx, connection): Promise<Option.Option<ConnectorConnection>> =>
      Option.flatMap(findAddress(connection), ({ connector: { mount, identity }, componentConnection }) =>
        Option.flatMap(Record.get(connectors, mount), ({ connections, types }) =>
          connections.includes(componentConnection) ? Option.some({ connection, system: identity.system, types }) : Option.none(),
        ),
      ),
    findComputeConnection: async (_ctx, connection, type) =>
      Option.flatMap(findAddress(connection), ({ connector: { mount }, componentConnection }) =>
        mount === "compute" && ["c1", "c2"].includes(componentConnection) && (type === "worker" || type === "filesystem")
          ? Option.some({ mount, providerAccountId: "team", permissions: type === "worker" ? ["run"] : ["mount", "administer"] })
          : Option.none(),
      ),
    allow: async (_ctx, input) => {
      allowCalls.push(input);
    },
    inferenceAvailable: async (_ctx, { instance }) => server.capacity({ instance, maybeModel: Option.none() }).available,
    findModelCapacity: async (_ctx, { instance }, _holder, model) => {
      const capacity = server.capacity({ instance, maybeModel: Option.some(model) });
      return Option.some({ ...MODEL_BINDING_DEFAULTS, icon: "claude", connector: "The claude", ...capacity });
    },
  };

  const orgResources = new OrganizationResources(
    declarations,
    inventory,
    [machineLaunchUses],
    canonicalizeGitHost,
    server.providersPin ? pinnedPermissionsOf : () => [],
  );
  const orgModels = new OrganizationModels(declarations, inventory);

  const schema = defineSchema({ ...resourceTables, ...computeLauncherTables });
  const app = convexTest(schema, { "./convex/_generated/api.ts": () => Promise.resolve({}) });
  app.registerComponent("review", defineSchema({}), {
    "./review/_generated/api.ts": () => Promise.resolve({}),
    "./review/worker.ts": () =>
      Promise.resolve({
        runOf: queryGeneric((_ctx, args: Readonly<Record<string, unknown>>) => Option.getOrElse(Record.get(server.runs, String(args["run"])), () => NULL)),
      }),
    "./review/steps.ts": () =>
      Promise.resolve({
        recentRuns: queryGeneric((_ctx, args: Readonly<Record<string, unknown>>) => (args["step"] === "write" ? [...server.recent] : [])),
      }),
  });

  await app.run(async ({ db }) => {
    for (const row of server.bindings) await db.insert("resourceBindings", { ...BOUND.code, ...row });
    for (const row of server.preparation) await db.insert("computePreparation", { organization: ORGANIZATION, mount: "compute", active: true, ...row });
    for (const row of server.claims) {
      await db.insert("modelRunClaims", { workflow: "review", run: "r1", resource: "opus", connection: "models:a1", instance: "one", binding: OPUS, ...row });
    }
    for (const row of server.launches) {
      await db.insert("computeLaunches", {
        worker: "pool/w1",
        workflow: "review",
        holder: "workflow:review",
        connection: "c1",
        resource: "machines",
        state: "running",
        startedAt: 0,
        deadline: 0,
        ...row,
      });
    }
  });

  const runRead = <T>(fn: (ctx: ResourceReads) => Promise<T>): Promise<T> => app.run((ctx) => fn(ctx));
  const runWrite = <T>(fn: (ctx: ResourceWrites) => Promise<T>): Promise<T> => app.run((ctx) => fn(ctx));
  const rows = async () =>
    (await app.run(({ db }) => db.query("resourceBindings").withIndex("by_creation_time").take(256))).map(({ _id, _creationTime, ...row }) => row);
  const grantsOn = (connection: string) =>
    Option.map(
      Arr.findLast(allowCalls, (entry) => entry.connection === connection),
      ({ holder, grants }) => ({ holder, grants }),
    );
  return { app, allowCalls, orgResources, orgModels, runRead, runWrite, rows, grantsOn };
};

const grant = (resourceType: string, instance: string, permission: string, maybeImmutableId: Option.Option<string> = Option.none()): ConnectorGrant => ({
  resourceType,
  instance,
  permission,
  maybeImmutableId,
});
const given = (...grants: ReadonlyArray<ConnectorGrant>) => Option.some({ holder: "workflow:review", grants });
const refused = (tag: string, message: string) => ({ data: { tag, message: expect.stringContaining(message) } });

describe("a binding", () => {
  const stateOf = async (server: Server, resource: string) => {
    const { orgResources, runRead } = await start(server);
    const list = await runRead((ctx) => orgResources.requirementsWithUse(ctx, "review"));
    return Arr.findFirst(list, ({ name }) => name === resource);
  };
  const only = (row: object): Server => ({ ...SERVER, bindings: [row] });
  const compute = "the compute resource is unavailable on the organization's connection";

  test("holds while its connection provides what the workflow declares", async () => {
    for (const [resource, { connection, provider, type, instance }] of Object.entries(BOUND)) {
      expect(await stateOf(SERVER, resource)).toEqual(
        Option.some(expect.objectContaining({ status: "bound", binding: { connection, provider, type, instance } })),
      );
    }
    expect(await stateOf(only({ ...BOUND.data, immutableId: SHARE }), "data")).toEqual(
      Option.some(expect.objectContaining({ status: "bound", binding: expect.objectContaining({ immutableId: SHARE }) })),
    );
  });

  test.each([
    { name: "nothing is bound", server: { ...SERVER, bindings: [] }, resource: "code", reason: "the organization bound it to nothing" },
    {
      name: "it was bound as another type",
      server: only({ ...BOUND.code, provider: "agentic", type: "generative-inference" }),
      resource: "code",
      reason: "it is bound as a agentic generative-inference, and the workflow now declares a git-host repository",
    },
    {
      name: "its connection has ended",
      server: only({ ...BOUND.code, connection: "github:gone" }),
      resource: "code",
      reason: "its connection github:gone is no longer one of the organization's",
    },
    {
      name: "its connector no longer provides it",
      server: { ...only(BOUND.judge), provides: [{ provider: "agentic", type: "generative-inference" }] },
      resource: "judge",
      reason: "its connection models:a1 (claude) no longer provides a classifier classifier",
    },
    { name: "compute was never prepared", server: { ...SERVER, preparation: [] }, resource: "machines", reason: compute },
    {
      name: "compute is prepared on another connector",
      server: { ...SERVER, preparation: [{ mount: "otherCompute", workerScopedPool: "pool" }] },
      resource: "machines",
      reason: compute,
    },
    { name: "the machines are of another pool", server: only({ ...BOUND.machines, instance: "other" }), resource: "machines", reason: compute },
    { name: "the filesystem is in another pool", server: only({ ...BOUND.data, instance: "other/data" }), resource: "data", reason: compute },
    {
      name: "nobody may run the machines",
      server: { ...SERVER, resources: { ...RESOURCES, machines: { provider: "compute", type: "worker", permissions: [] } } },
      resource: "machines",
      reason: compute,
    },
    {
      name: "it asks for a permission the account doesn't have",
      server: { ...SERVER, resources: { ...RESOURCES, data: { provider: "compute", type: "filesystem", permissions: ["own"] } } },
      resource: "data",
      reason: compute,
    },
    {
      name: "it is pinned on a connector that knows no pins",
      server: { ...only({ ...BOUND.data, immutableId: SHARE }), computeSystem: "aws" },
      resource: "data",
      reason: "the installed connector does not support the filesystem mount pin",
    },
  ])("doesn't hold when $name", async ({ server, resource, reason }) => {
    expect(await stateOf(server, resource)).toEqual(Option.some(expect.objectContaining({ status: "unbound", reason })));
  });

  test("may be in any pool where the organization keeps to none", async () => {
    expect(await stateOf({ ...only({ ...BOUND.machines, instance: "other" }), preparation: [{}] }, "machines")).toEqual(
      Option.some(expect.objectContaining({ status: "bound" })),
    );
  });

  test("says how the resource was last used, by a run or machine launch that has ended", async () => {
    const useOf = async (server: Server, resource: string) =>
      Option.flatMap(await stateOf(server, resource), (one) => (one.status === "bound" ? Option.some(one.use) : Option.none()));
    const run = (status: string, more: object) => ({ status, ...more });
    expect(await useOf(SERVER, "code")).toEqual(Option.some({ status: "unused" }));
    const recent = [
      run("running", { endedAt: 9 }),
      run("running", {}),
      run("failed", { endedAt: 5, error: "boom" }),
      run("ended", { endedAt: 3, endState: "done" }),
    ];
    expect(await useOf({ ...SERVER, recent }, "code")).toEqual(Option.some({ status: "failed", at: 5, by: "step", name: "write", reason: "boom" }));
    expect(await useOf({ ...SERVER, recent: recent.slice(3) }, "code")).toEqual(Option.some({ status: "worked", at: 3, step: "write", endState: "done" }));
    const chosen = [
      run("ended", { endedAt: 7, endState: "done", modelChoice: { resource: "spare", model: "small", connector: "The claude" } }),
      run("ended", { endedAt: 6, endState: "done", modelChoice: { resource: "opus", model: "big", connector: "The claude" } }),
    ];
    expect(await useOf({ ...WRITING, recent: chosen }, "opus")).toEqual(Option.some({ status: "worked", at: 6, step: "write", endState: "done" }));
    expect(await useOf({ ...WRITING, recent: chosen }, "spare")).toEqual(Option.some({ status: "worked", at: 7, step: "write", endState: "done" }));
    expect(
      await useOf(
        {
          ...SERVER,
          recent: [run("ended", { endedAt: 3, endState: "done" })],
          launches: [{ worker: "pool/fail-1", state: "ended", endedAt: 8, result: "failed", exitCode: 2 }],
        },
        "machines",
      ),
    ).toEqual(Option.some({ status: "failed", at: 8, by: "machine", name: "pool/fail-1", reason: "failed (exit 2)" }));
  });
});

const READER = { provider: "git-host", type: "repository", permissions: ["read"] };
const machines = { resource: "machines", connection: "compute:c1", instance: "pool" };
/** A binding that `bind` refuses on its own, before it writes anything, and why. */
const REFUSED_BINDINGS = [
  {
    name: "a workflow that isn't installed",
    args: { ...machines, workflow: "gone" },
    tag: "WorkflowNotRegistered",
    message: "workflow gone is not installed",
  },
  { name: "a resource it doesn't declare", args: { ...machines, resource: "gone" }, tag: "ResourceNotDeclared", message: "review declares no resource gone" },
  {
    name: "a connection that isn't the organization's",
    args: { ...machines, connection: "compute:c9" },
    tag: "ConnectionNotTheOrganizations",
    message: "compute:c9 is not one of the organization's connections",
  },
  {
    name: "a connection of another type",
    args: { ...machines, connection: "github:g1" },
    tag: "ResourceTypeMismatch",
    message: "github:g1 (github) provides git-host repository",
  },
  { name: "every instance", args: { ...machines, instance: "*" }, tag: "ResourceInstanceInvalid", message: "never to every one" },
  { name: "no instance", args: { ...machines, instance: " " }, tag: "ResourceInstanceInvalid", message: "never to none" },
  { name: "another pool", args: { ...machines, instance: "other" }, tag: "ResourceInstanceInvalid", message: "unavailable on this connection" },
  {
    name: "a pin on what is no mount",
    args: { ...machines, immutableId: SHARE },
    tag: "ResourcePinInvalid",
    message: "resource machines of review declares no permission its provider pins to an immutable id",
  },
  {
    name: "a mount pin that is no plain text",
    args: { resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: "1/2" },
    tag: "ResourcePinInvalid",
    message: "resource data of review is pinned to an immutable id that is no plain text",
  },
  {
    name: "a pin on a repository read only",
    args: { resource: "reader", connection: "github:g1", instance: "acme/app", immutableId: "11" },
    tag: "ResourcePinInvalid",
    message: "resource reader of review declares no permission its provider pins to an immutable id",
  },
  {
    name: "a repository pin that is no plain text",
    args: { resource: "code", connection: "github:g1", instance: "acme/app", immutableId: "1/2" },
    tag: "ResourcePinInvalid",
    message: "resource code of review is pinned to an immutable id that is no plain text",
  },
];

describe("binding a resource", () => {
  test("grants the workflow what it declares of all it is bound to on that connection, and nothing more", async () => {
    const { orgResources, runWrite, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.data] });
    await runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" }));
    expect(grantsOn("compute:c1")).toEqual(
      given(grant("worker", "pool", "run"), grant("filesystem", "pool/data", "mount"), grant("filesystem", "pool/data", "administer")),
    );
    expect(await rows()).toEqual([BOUND.data, BOUND.machines]);
  });

  test.each([
    { name: "is on another connection", row: { ...BOUND.data, connection: "compute:c2" } },
    { name: "is in another pool", row: { ...BOUND.data, instance: "other/data" } },
    { name: "is no longer what the workflow declares", row: { ...BOUND.data, type: "volume" } },
  ])("grants nothing for another of its bindings that $name", async ({ row }) => {
    const { orgResources, runWrite, grantsOn } = await start({ ...SERVER, bindings: [row] });
    await runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" }));
    expect(grantsOn("compute:c1")).toEqual(given(grant("worker", "pool", "run")));
  });

  test("grants nothing for a model that was bound as something else", async () => {
    const { orgResources, runWrite, grantsOn } = await start({ ...SERVER, bindings: [{ ...BOUND.spare, provider: "classifier", type: "classifier" }] });
    await runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "opus", connection: "models:a1", instance: "one" }));
    expect(grantsOn("models:a1")).toEqual(given(grant("generative-inference", "one", "generate")));
  });

  test("pins a mount to its share, and only the mount", async () => {
    const { orgResources, runWrite, grantsOn } = await start({ ...SERVER, bindings: [] });
    await runWrite((ctx) =>
      orgResources.bind(ctx, { workflow: "review", resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: SHARE }),
    );
    expect(grantsOn("compute:c1")).toEqual(
      given(grant("filesystem", "pool/data", "mount", Option.some(SHARE)), grant("filesystem", "pool/data", "administer")),
    );
  });

  test("pins a mount to any plain id, which its connector compares with the share, and only on a connector that compares pins", async () => {
    const { orgResources, runWrite, grantsOn } = await start({ ...SERVER, bindings: [] });
    await runWrite((ctx) =>
      orgResources.bind(ctx, { workflow: "review", resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: "x" }),
    );
    expect(grantsOn("compute:c1")).toEqual(given(grant("filesystem", "pool/data", "mount", Option.some("x")), grant("filesystem", "pool/data", "administer")));
    const elsewhere = await start({ ...SERVER, computeSystem: "aws", bindings: [] });
    await expect(
      elsewhere.runWrite((ctx) =>
        elsewhere.orgResources.bind(ctx, { workflow: "review", resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: SHARE }),
      ),
    ).rejects.toMatchObject(refused("ResourcePinInvalid", "The installed connector does not support the filesystem mount pin."));
    expect(elsewhere.allowCalls).toEqual([]);
  });

  test("pins a repository's source writes to the id it is bound with, and leaves its reads on its name", async () => {
    const { orgResources, runWrite, grantsOn, rows } = await start({ ...SERVER, bindings: [] });
    await runWrite((ctx) =>
      orgResources.bind(ctx, { workflow: "review", resource: "code", connection: "github:g1", instance: "Acme/App", immutableId: "1515672628" }),
    );
    expect(grantsOn("github:g1")).toEqual(
      given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source", Option.some("1515672628"))),
    );
    expect(await rows()).toEqual([{ ...BOUND.code, immutableId: "1515672628" }]);
    await runWrite((ctx) => orgResources.moveBindings(ctx, { from: "github:g1", to: "github:g2" }));
    expect(grantsOn("github:g2")).toEqual(
      given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source", Option.some("1515672628"))),
    );
  });

  test("keeps a mount pinned that was bound before pins came from the provider, without a migration", async () => {
    const { orgResources, runRead, runWrite, grantsOn } = await start({ ...SERVER, bindings: [{ ...BOUND.data, immutableId: SHARE }] });
    const requirements = await runRead((ctx) => orgResources.requirementsFor(ctx, "review"));
    expect(Arr.findFirst(requirements, ({ name }) => name === "data")).toEqual(
      Option.some(expect.objectContaining({ status: "bound", binding: { ...Struct.omit(BOUND.data, ["workflow", "resource"]), immutableId: SHARE } })),
    );
    await runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" }));
    expect(grantsOn("compute:c1")).toEqual(
      given(grant("worker", "pool", "run"), grant("filesystem", "pool/data", "mount", Option.some(SHARE)), grant("filesystem", "pool/data", "administer")),
    );
  });

  test("is refused, granting nothing, where a mount is pinned and the organization's providers name no pins", async () => {
    const { orgResources, runWrite, allowCalls } = await start({ ...SERVER, providersPin: false, bindings: [{ ...BOUND.data, immutableId: SHARE }] });
    await expect(
      runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" })),
    ).rejects.toMatchObject(refused("ResourcePinInvalid", "Resource data of review is pinned to an immutable id, and its provider pins none"));
    expect(allowCalls).toEqual([]);
  });

  test("is refused where two resources pin one repository to different ids", async () => {
    const { orgResources, runWrite } = await start({
      ...SERVER,
      resources: { ...RESOURCES, mirror: { provider: "git-host", type: "repository", permissions: ["write-source"] } },
      bindings: [{ ...BOUND.code, immutableId: "11" }],
    });
    await expect(
      runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "mirror", connection: "github:g1", instance: "acme/app", immutableId: "12" })),
    ).rejects.toMatchObject(refused("ResourcePinConflict", "Bindings that pin acme/app on github:g1 must agree on its immutable ID."));
  });

  test("takes the grant away from the connection it was bound to before", async () => {
    const { orgResources, runWrite, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.code] });
    await runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "code", connection: "github:g2", instance: "Acme/App" }));
    expect(grantsOn("github:g2")).toEqual(given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source")));
    expect(grantsOn("github:g1")).toEqual(given());
    expect(await rows()).toEqual([{ ...BOUND.code, connection: "github:g2" }]);
    await runWrite((ctx) => orgResources.unbind(ctx, { workflow: "review", resource: "code" }));
    expect(grantsOn("github:g2")).toEqual(given());
    expect(await rows()).toEqual([]);
  });

  test.each(REFUSED_BINDINGS)("is refused for $name, and grants nothing", async ({ args, tag, message }) => {
    const { orgResources, runWrite, allowCalls, rows } = await start({ ...SERVER, resources: { ...RESOURCES, reader: READER }, bindings: [] });
    await expect(runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", ...args }))).rejects.toMatchObject(refused(tag, message));
    expect(allowCalls).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test("is refused for a model the workflow's own worker provides", async () => {
    const { orgResources, runWrite, allowCalls } = await start({ ...WRITING, bindings: [], workerModels: ["opus"] });
    await expect(
      runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "opus", connection: "models:a1", instance: "one" })),
    ).rejects.toMatchObject(refused("ResourceTypeMismatch", "Worker-provided models cannot be bound to a connector."));
    expect(allowCalls).toEqual([]);
  });

  test("is refused where two mounts of one share pin different ones", async () => {
    const { orgResources, runWrite } = await start({
      ...SERVER,
      resources: { ...RESOURCES, twin: { provider: "compute", type: "filesystem", permissions: ["mount"] } },
      bindings: [{ ...BOUND.data, immutableId: SHARE }],
    });
    for (const pin of [{}, { immutableId: OTHER_SHARE }]) {
      await expect(
        runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", resource: "twin", connection: "compute:c1", instance: "pool/data", ...pin })),
      ).rejects.toMatchObject(refused("ResourcePinConflict", "must agree on its immutable ID"));
    }
    await runWrite((ctx) =>
      orgResources.bind(ctx, { workflow: "review", resource: "twin", connection: "compute:c1", instance: "pool/data", immutableId: SHARE }),
    );
  });

  test("waits for a machine that was started before machines kept receipts, and for no other", async () => {
    const bind = async (launch: object) => {
      const { orgResources, runWrite } = await start({ ...SERVER, launches: [launch] });
      return runWrite((ctx) => orgResources.bind(ctx, { workflow: "review", ...machines }));
    };
    for (const state of ["starting", "running"]) await expect(bind({ state })).rejects.toMatchObject(refused("ComputeDrainRequired", "Drain legacy workers"));
    for (const other of [{ state: "ended" }, { holder: "workflow:other" }, { connection: "c2" }, { workflow: "other" }]) await bind(other);
  });
});

describe("binding a workflow's resources together, as a deploy does", () => {
  const MIRROR = { provider: "git-host", type: "repository", permissions: ["write-source"] };
  const DOCS = { provider: "git-host", type: "repository", permissions: ["read", "write-source"] };
  const PINNED_CODE = { resource: "code", connection: "github:g1", instance: "acme/app", immutableId: "11" };
  /** A binding that holds, of a resource no refused binding in REFUSED_BINDINGS names. */
  const HOLDING = { resource: "judge", connection: "models:a1", instance: "jev" };

  test("pins two resources of one repository to the id the deploy read, where both were stored without it", async () => {
    const { orgResources, runWrite, grantsOn, rows } = await start({
      ...SERVER,
      resources: { ...RESOURCES, mirror: MIRROR },
      bindings: [BOUND.code, { ...BOUND.code, resource: "mirror" }],
    });
    await runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings: [PINNED_CODE, { ...PINNED_CODE, resource: "mirror" }] }));
    expect(grantsOn("github:g1")).toEqual(
      given(
        grant("repository", "acme/app", "read"),
        grant("repository", "acme/app", "write-source", Option.some("11")),
        grant("repository", "acme/app", "write-source", Option.some("11")),
      ),
    );
    expect(await rows()).toEqual([
      { ...BOUND.code, immutableId: "11" },
      { ...BOUND.code, resource: "mirror", immutableId: "11" },
    ]);
  });

  test.each([
    { order: "the repository that keeps its pin first", reversed: false },
    { order: "the one that lost it first", reversed: true },
  ])("unpins a repository a release no longer writes to, binding $order", async ({ reversed }) => {
    const { orgResources, runWrite, grantsOn, rows } = await start({
      ...SERVER,
      resources: { ...RESOURCES, code: READER, docs: DOCS },
      bindings: [{ ...BOUND.code, immutableId: "11" }],
    });
    const bindings = [
      { resource: "docs", connection: "github:g1", instance: "acme/docs", immutableId: "12" },
      { resource: "code", connection: "github:g1", instance: "acme/app" },
    ];
    await runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings: reversed ? bindings.toReversed() : bindings }));
    expect(grantsOn("github:g1")).toEqual(
      given(
        grant("repository", "acme/app", "read"),
        grant("repository", "acme/docs", "read"),
        grant("repository", "acme/docs", "write-source", Option.some("12")),
      ),
    );
    expect(await rows()).toEqual([BOUND.code, { ...BOUND.code, resource: "docs", instance: "acme/docs", immutableId: "12" }]);
  });

  test.each(REFUSED_BINDINGS)("is refused for $name after a binding that holds, writing no row and no grant", async ({ args, tag, message }) => {
    const { orgResources, runWrite, allowCalls, rows } = await start({ ...SERVER, resources: { ...RESOURCES, reader: READER }, bindings: [BOUND.opus] });
    const { workflow, ...refusedBinding } = { workflow: "review", ...args };
    await expect(runWrite((ctx) => orgResources.bindAll(ctx, { workflow, bindings: [HOLDING, refusedBinding] }))).rejects.toMatchObject(refused(tag, message));
    expect(allowCalls).toEqual([]);
    expect(await rows()).toEqual([BOUND.opus]);
  });

  test.each([
    {
      name: "two of the bindings pin one repository to different ids",
      stored: [],
      bindings: [PINNED_CODE, { ...PINNED_CODE, resource: "mirror", immutableId: "12" }],
      tag: "ResourcePinConflict",
      message: "Bindings that pin acme/app on github:g1 must agree on its immutable ID.",
    },
    {
      name: "a binding the deploy leaves pins its repository to another id",
      stored: [{ ...BOUND.code, resource: "mirror", immutableId: "12" }],
      bindings: [PINNED_CODE],
      tag: "ResourcePinConflict",
      message: "Bindings that pin acme/app on github:g1 must agree on its immutable ID.",
    },
    {
      name: "a binding the deploy leaves is pinned where its provider pins nothing it declares",
      stored: [{ ...BOUND.code, resource: "reader", immutableId: "12" }],
      bindings: [PINNED_CODE],
      tag: "ResourcePinInvalid",
      message: "Resource reader of review is pinned to an immutable id, and its provider pins none",
    },
    {
      name: "the same resource is bound twice",
      stored: [],
      bindings: [PINNED_CODE, { ...PINNED_CODE, connection: "github:g2" }],
      tag: "ResourceBoundTwice",
      message: "resource code of review is bound twice in one deploy",
    },
  ])("is refused where $name, writing no row and no grant", async ({ stored, bindings, tag, message }) => {
    const { orgResources, runWrite, allowCalls, rows } = await start({
      ...SERVER,
      resources: { ...RESOURCES, mirror: MIRROR, reader: READER },
      bindings: [BOUND.opus, ...stored],
    });
    await expect(runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings }))).rejects.toMatchObject(refused(tag, message));
    expect(allowCalls).toEqual([]);
    expect(await rows()).toEqual([BOUND.opus, ...stored]);
  });

  test("waits for a machine started before machines kept receipts, writing no row and no grant", async () => {
    const { orgResources, runWrite, allowCalls, rows } = await start({ ...SERVER, bindings: [], launches: [{ state: "running" }] });
    await expect(runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings: [PINNED_CODE, machines] }))).rejects.toMatchObject(
      refused("ComputeDrainRequired", "Drain legacy workers"),
    );
    expect(allowCalls).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  test("is refused, writing no row and no grant, where a connection's grants would pass what a connector holds", async () => {
    const wide = { provider: "agentic", type: "generative-inference", permissions: Array.from({ length: 8192 }, (_, n) => `p${n}`) };
    const { orgResources, runWrite, allowCalls, rows } = await start({ ...SERVER, resources: { ...RESOURCES, wide }, bindings: [BOUND.opus] });
    await expect(
      runWrite((ctx) =>
        orgResources.bindAll(ctx, { workflow: "review", bindings: [PINNED_CODE, { resource: "wide", connection: "models:a1", instance: "three" }] }),
      ),
    ).rejects.toThrow("Too many connector grants to replace safely");
    expect(allowCalls).toEqual([]);
    expect(await rows()).toEqual([BOUND.opus]);
  });

  test("grants only what the finished bindings declare, and nothing for one no longer declared as it was bound", async () => {
    const { orgResources, runWrite, grantsOn } = await start({
      ...SERVER,
      bindings: [
        { ...BOUND.code, resource: "gone" },
        { ...BOUND.code, resource: "judge" },
      ],
    });
    await runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings: [PINNED_CODE] }));
    expect(grantsOn("github:g1")).toEqual(given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source", Option.some("11"))));
  });

  test("takes the grants away from a connection a resource left, and leaves other connections alone", async () => {
    const { orgResources, runWrite, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.code, BOUND.opus] });
    await runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings: [{ ...PINNED_CODE, connection: "github:g2" }] }));
    expect(grantsOn("github:g2")).toEqual(given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source", Option.some("11"))));
    expect(grantsOn("github:g1")).toEqual(given());
    expect(grantsOn("models:a1")).toEqual(Option.none());
    expect(await rows()).toEqual([{ ...BOUND.code, connection: "github:g2", immutableId: "11" }, BOUND.opus]);
  });

  test("writes nothing for a workflow the deploy binds nothing of", async () => {
    const { orgResources, runWrite, allowCalls, rows } = await start(SERVER);
    const before = await rows();
    await runWrite((ctx) => orgResources.bindAll(ctx, { workflow: "review", bindings: [] }));
    expect(allowCalls).toEqual([]);
    expect(await rows()).toEqual(before);
  });
});

describe("a replaced connection", () => {
  test("takes its bindings along, with their grants, and no other connection's", async () => {
    const { orgResources, runWrite, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.code, BOUND.opus] });
    expect(await runWrite((ctx) => orgResources.moveBindings(ctx, { from: "github:g1", to: "github:g2" }))).toBe(1);
    expect(await rows()).toEqual([{ ...BOUND.code, connection: "github:g2" }, BOUND.opus]);
    expect(grantsOn("github:g2")).toEqual(given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source")));
    expect(grantsOn("github:g1")).toEqual(given());
    expect(grantsOn("models:a1")).toEqual(Option.none());
  });

  test("takes a binding along that the workflow no longer declares, granting nothing for it", async () => {
    const left = { ...BOUND.data, resource: "gone" };
    const { orgResources, runWrite, grantsOn, rows } = await start({ ...SERVER, bindings: [left, { ...BOUND.code, provider: "agentic" }] });
    expect(await runWrite((ctx) => orgResources.moveBindings(ctx, { from: "compute:c1", to: "compute:c2" }))).toBe(1);
    expect(await runWrite((ctx) => orgResources.moveBindings(ctx, { from: "github:g1", to: "github:g2" }))).toBe(1);
    expect(await rows()).toEqual([
      { ...left, connection: "compute:c2" },
      { ...BOUND.code, provider: "agentic", connection: "github:g2" },
    ]);
    expect([grantsOn("compute:c1"), grantsOn("compute:c2"), grantsOn("github:g1"), grantsOn("github:g2")]).toEqual([
      given(),
      Option.none(),
      Option.none(),
      Option.none(),
    ]);
  });

  test("revokes stale compute grants on reconcileComputeBindings", async () => {
    const { orgResources, runWrite, grantsOn } = await start({
      ...SERVER,
      resources: { code: Option.getOrThrow(Record.get(RESOURCES, "code")) },
      lists: ["code"],
      bindings: [BOUND.machines],
    });
    await runWrite((ctx) => orgResources.reconcileComputeBindings(ctx, "review"));
    expect(grantsOn("compute:c1")).toEqual(given());
  });

  test("revokes stale compute grants on a connection only bindings past the first 512 name", async () => {
    // Bindings the workflow no longer declares, as a removed declaration leaves them: 600 on c1, then one on c2.
    const stale = Array.from({ length: 601 }, (_, n) => ({ ...BOUND.machines, resource: `gone${n}`, connection: n === 600 ? "compute:c2" : "compute:c1" }));
    const { orgResources, runWrite, grantsOn } = await start({
      ...SERVER,
      resources: { code: Option.getOrThrow(Record.get(RESOURCES, "code")) },
      lists: ["code"],
      bindings: stale,
    });
    await runWrite((ctx) => orgResources.reconcileComputeBindings(ctx, "review"));
    expect([grantsOn("compute:c1"), grantsOn("compute:c2")]).toEqual([given(), given()]);
  });
});

describe("what a workflow can't start without", () => {
  const unbound = async (server: Server) => {
    const { orgResources, runRead } = await start(server);
    return (await runRead((ctx) => orgResources.unbound(ctx))).map(({ resource }) => resource);
  };

  test("is each resource that isn't bound, but no model another may stand in for or its worker provides", async () => {
    expect(await unbound({ ...SERVER, bindings: [BOUND.code] })).toEqual(["machines", "data", "opus", "spare", "judge"]);
    expect(await unbound({ ...WRITING, resources: { opus: OPUS_DECLARED, spare: OPUS_DECLARED }, bindings: [] })).toEqual([]);
    expect(await unbound({ ...WRITING, lists: ["opus", "spare", "judge"], bindings: [BOUND.machines, BOUND.data, BOUND.code] })).toEqual(["judge"]);
    expect(
      await unbound({ ...WRITING, lists: ["opus", "spare", "judge"], bindings: [BOUND.machines, BOUND.data, BOUND.code], workerModels: ["judge"] }),
    ).toEqual([]);
  });
});

describe("the resource a run calls", () => {
  const ofRun = async (server: Server, resource: string, step = "write") => {
    const { orgResources, runRead } = await start(server);
    return runRead((ctx) => orgResources.ofRun(ctx, { workflow: "review", step, resource }));
  };
  const no = (reason: string) => ({ status: "refused" as const, reason: expect.stringContaining(reason) });

  test("is one its step lists and the organization bound", async () => {
    const { workflow: _workflow, resource: _resource, ...code } = BOUND.code;
    expect(await ofRun(SERVER, "code")).toEqual({ status: "bound", bound: code });
  });

  test.each([
    { name: "one its step doesn't list", server: { ...SERVER, lists: ["opus"] }, resource: "code", reason: "does not list the resource code in its access" },
    { name: "one the workflow doesn't declare", server: { ...SERVER, lists: ["gone"] }, resource: "gone", reason: "review declares no resource gone" },
    { name: "the machines it runs on", server: SERVER, resource: "machines", reason: "is the machines the step runs on" },
    { name: "one that isn't bound", server: { ...SERVER, bindings: [] }, resource: "code", reason: "is unbound: the organization bound it to nothing" },
    {
      name: "a model its worker provides",
      server: { ...WRITING, workerModels: ["opus"] },
      resource: "opus",
      reason: "A worker-provided model has no connector operations.",
    },
  ])("is never $name", async ({ server, resource, reason }) => {
    expect(await ofRun(server, resource)).toEqual(no(reason));
  });

  test("is refused for a step the workflow doesn't have", async () => {
    expect(await ofRun(SERVER, "code", "gone")).toEqual(no("review has no step gone"));
  });
});

describe("the model a run takes", () => {
  const ready: Server = { ...WRITING, resources: { opus: OPUS_DECLARED, spare: OPUS_DECLARED }, groups: WRITER, bindings: [BOUND.opus, BOUND.spare] };

  test("selects the first model of a group with room whose account no live run holds", async () => {
    const pick = async (server: Server) => {
      const { orgModels, orgResources, runRead } = await start(server);
      return runRead(async (ctx) => {
        const boundResources = await orgResources.boundAmong(ctx, "review", ["opus", "spare"]);
        return orgModels.selectModel(ctx, "review", WRITER.writer, boundResources, Option.none());
      });
    };
    expect(await pick(ready)).toEqual(
      Option.some(
        expect.objectContaining({
          resource: "opus",
          connection: "models:a1",
          instance: "one",
          maybeChoice: Option.some({ resource: "opus", model: "big", connector: "The claude" }),
        }),
      ),
    );
    expect(await pick({ ...ready, capacity: ({ instance }) => ({ ...MODEL_BINDING_DEFAULTS, available: instance !== "one" }) })).toEqual(
      Option.some(expect.objectContaining({ resource: "spare", maybeChoice: Option.some({ resource: "spare", model: "small", connector: "The claude" }) })),
    );
    const held = { ...ready, claims: [{ run: "r1" }], runs: { r1: { status: "running" } } };
    expect(await pick(held)).toEqual(
      Option.some(expect.objectContaining({ resource: "spare", maybeChoice: Option.some({ resource: "spare", model: "small", connector: "The claude" }) })),
    );
    const maybeEnded = await pick({ ...held, runs: { r1: { status: "ended" } } });
    expect(maybeEnded).toEqual(Option.some(expect.objectContaining({ resource: "opus", maybePrevious: Option.some(expect.any(String)) })));
  });

  test.each([
    { name: "may not generate", server: { ...ready, resources: { opus: { ...OPUS_DECLARED, permissions: [] }, spare: OPUS_DECLARED } } },
    { name: "isn't bound", server: { ...ready, bindings: [BOUND.spare] } },
    {
      name: "is bound elsewhere than it was declared",
      server: { ...ready, bindings: [{ ...BOUND.opus, provider: "classifier", type: "classifier" }, BOUND.spare] },
    },
  ])("skips an ineligible choice that $name", async ({ server }) => {
    const { orgModels, orgResources, runRead } = await start(server);
    const maybeSelected = await runRead(async (ctx) =>
      orgModels.selectModel(ctx, "review", WRITER.writer, await orgResources.boundAmong(ctx, "review", ["opus", "spare"]), Option.none()),
    );
    expect(maybeSelected).toEqual(Option.some(expect.objectContaining({ resource: "spare" })));
  });

  test("selects a classifier only where it is bound to the exact model and has classify permission", async () => {
    const judging: Server = {
      ...WRITING,
      resources: { judge: Option.getOrThrow(Record.get(RESOURCES, "judge")) },
      groups: JUDGING,
      maybeGroup: Option.some("judging"),
      lists: ["judge"],
    };
    const pick = async (server: Server) => {
      const { orgModels, orgResources, runRead } = await start(server);
      return runRead(async (ctx) =>
        orgModels.selectModel(ctx, "review", JUDGING.judging, await orgResources.boundAmong(ctx, "review", ["judge"]), Option.none()),
      );
    };
    expect(await pick({ ...judging, bindings: [BOUND.judge] })).toEqual(
      Option.some(expect.objectContaining({ resource: "judge", maybeChoice: Option.some({ resource: "judge", model: "jev", connector: "The claude" }) })),
    );
    expect(await pick({ ...judging, bindings: [{ ...BOUND.judge, instance: "other" }] })).toEqual(Option.none());
    expect(await pick({ ...judging, resources: { judge: { provider: "classifier", type: "classifier", permissions: [] } }, bindings: [BOUND.judge] })).toEqual(
      Option.none(),
    );
  });

  test("stillAvailable checks group membership, permissions, non-worker connection, availability and connector label", async () => {
    const choice = { resource: "opus", model: "big", connector: "The claude" };
    const check = async (server: Server, selected = choice, binding = OPUS) => {
      const { orgModels, runRead } = await start(server);
      return runRead((ctx) => orgModels.stillAvailable(ctx, "review", WRITER.writer, selected, binding));
    };
    expect(await check(ready)).toBe(true);
    expect(await check(ready, { ...choice, model: "small" })).toBe(false);
    expect(await check(ready, { ...choice, connector: "Another" })).toBe(false);
    expect(await check(ready, choice, { ...OPUS, connection: "worker" })).toBe(false);
    expect(await check({ ...ready, capacity: () => ({ ...MODEL_BINDING_DEFAULTS, available: false }) })).toBe(false);
  });

  describe("on the worker's own account", () => {
    const offer = (resource: string, model: string, more: object = {}) => ({
      workflow: "review",
      resource,
      model,
      connector: "Codex",
      available: true,
      ...more,
    });
    const makeReport = (...offers: ModelReport["offers"]): ModelReport => ({ workflow: "review", version: "1.0.0", account: "me", device: "laptop", offers });
    const local: Server = {
      ...WRITING,
      resources: { opus: OPUS_DECLARED, judge: Option.getOrThrow(Record.get(RESOURCES, "judge")) },
      groups: { writer: { kind: "agent", choices: [{ resource: "opus", model: "big" }] }, ...JUDGING },
      lists: ["opus", "judge"],
      bindings: [BOUND.judge],
      workerModels: ["opus", "judge"],
    };
    const both = [offer("opus", "big"), offer("judge", "jev")];

    test("selects the worker model and resolves additional worker classifiers", async () => {
      const { orgModels, runRead } = await start(local);
      const maybeReport = Option.some(makeReport(...both));
      const writerGroup = Option.getOrThrow(Record.get(local.groups, "writer"));
      const maybeSelected = await runRead((ctx) => orgModels.selectModel(ctx, "review", writerGroup, {}, maybeReport));
      expect(maybeSelected).toEqual(
        Option.some(
          expect.objectContaining({
            resource: "opus",
            connection: JSON.stringify(["worker", "me", "laptop"]),
            instance: "opus",
            binding: { provider: "agentic", type: "generative-inference", connection: "worker", instance: "big" },
            maybeChoice: Option.some({ resource: "opus", model: "big", connector: "Codex" }),
          }),
        ),
      );
      expect(orgModels.findAdditionalModels("review", "write", maybeReport)).toEqual(
        Option.some({ judge: { provider: "classifier", type: "classifier", connection: "worker", instance: "jev" } }),
      );
    });

    test.each([
      { name: "has no classifier", server: local, offers: [offer("opus", "big")] },
      { name: "has two classifiers", server: local, offers: [...both, offer("judge", "other")] },
      { name: "says its classifier is unavailable", server: local, offers: [offer("opus", "big"), offer("judge", "jev", { available: false })] },
      { name: "has a writer beside the organization's classifier", server: { ...local, workerModels: ["opus"] }, offers: both },
    ])("refuses additional models when the worker $name", async ({ server, offers }) => {
      const { orgModels } = await start(server);
      expect(orgModels.findAdditionalModels("review", "write", Option.some(makeReport(...offers)))).toEqual(Option.none());
    });

    test("shows one subscription per device supplying models on the same generation resource", async () => {
      const writer = { ...WRITER.writer, choices: ["big", "small", "tiny"].map((model) => ({ resource: "opus", model })) };
      const { orgModels, runRead } = await start({ ...local, groups: { writer }, lists: ["opus"], bindings: [] });
      const daily = [{ window: "Daily", remainingPercent: 0, resetsAt: 1_900_000_000_000 }];
      const weekly = [{ window: "Weekly", remainingPercent: 65, resetsAt: 1_900_400_000_000 }];
      const exhausted = { available: false, plan: "Pro", windows: daily };
      const laptop = makeReport(offer("opus", "big", exhausted), offer("opus", "small", exhausted));
      const desktop = { ...makeReport(offer("opus", "small", { plan: "Max", windows: weekly }), offer("opus", "tiny")), device: "desktop" };
      const shown = await runRead((ctx) => orgModels.readGroups(ctx, "review", {}, [laptop, desktop]));
      const connector = { icon: "", connector: "Codex" };
      expect(shown).toEqual({
        writer: {
          active: 1,
          choices: [
            { ...connector, name: "big", windows: daily, subscription: { id: 0, plan: "Pro" } },
            { ...connector, name: "small", windows: weekly, subscription: { id: 1, plan: "Max" } },
            { ...connector, name: "tiny", windows: weekly, subscription: { id: 1, plan: "Max" } },
          ],
        },
      });
      expect(JSON.stringify(shown)).not.toMatch(/"me"|laptop|desktop|opus|worker|account|device/);
      const maybeSelected = await runRead((ctx) => orgModels.selectModel(ctx, "review", writer, {}, Option.some(desktop)));
      expect(maybeSelected).toEqual(
        Option.some(
          expect.objectContaining({
            connection: JSON.stringify(["worker", desktop.account, desktop.device]),
            instance: "opus",
            maybeChoice: Option.some({ resource: "opus", model: "small", connector: "Codex" }),
          }),
        ),
      );
    });

    test("keeps a worker subscription separate from an installed subscription with identical account fields", async () => {
      const { orgModels, runRead } = await start({ ...ready, workerModels: ["opus"], bindings: [] });
      const report = makeReport(offer("opus", "big", { plan: "Pro" }));
      const spare = { ...OPUS, connection: JSON.stringify(["worker", report.account, report.device]), instance: "opus" };
      const shown = await runRead((ctx) => orgModels.readGroups(ctx, "review", { spare }, [report]));
      expect(shown).toMatchObject({ writer: { active: 0, choices: [{ subscription: { id: 0, plan: "Pro" } }, { subscription: { id: 1 } }] } });
    });

    test("keeps worker classifiers grouped by resource across devices", async () => {
      const judging = { ...JUDGING.judging, choices: [...JUDGING.judging.choices, { resource: "judge", model: "other" }] };
      const { orgModels, runRead } = await start({
        ...local,
        groups: { judging },
        maybeGroup: Option.some("judging"),
        lists: ["judge"],
        bindings: [],
      });
      const laptop = makeReport(offer("judge", "jev"));
      const desktop = { ...makeReport(offer("judge", "other")), device: "desktop" };
      const shown = await runRead((ctx) => orgModels.readGroups(ctx, "review", {}, [laptop, desktop]));
      expect(shown).toMatchObject({ judging: { active: 0, choices: [{ subscription: { id: 0 } }, { subscription: { id: 0 } }] } });
    });

    test("finds per-device reports independently and aggregates multiple active devices in readGroups", async () => {
      const multi: Server = {
        ...WRITING,
        resources: { opus: OPUS_DECLARED, spare: OPUS_DECLARED },
        groups: WRITER,
        lists: ["opus", "spare"],
        bindings: [],
        workerModels: ["opus", "spare"],
        claims: [
          {
            run: "r1",
            resource: "opus",
            connection: JSON.stringify(["worker", "me", "device-1"]),
            instance: "opus",
          },
        ],
        runs: { r1: { status: "running" } },
      };
      const { app, orgModels, runRead } = await start(multi);
      const report1: ModelReport = { workflow: "review", version: "1.0.0", account: "me", device: "device-1", offers: [offer("opus", "big")] };
      const report2: ModelReport = {
        workflow: "review",
        version: "1.0.0",
        account: "me",
        device: "device-2",
        offers: [offer("opus", "big", { connector: "DeviceTwo" }), offer("spare", "small", { connector: "DeviceTwo" })],
      };
      await app.run(async ({ db }) => {
        await db.insert("workerModelReports", { ...report1, expiresAt: Date.now() + 60_000 });
        await db.insert("workerModelReports", { ...report2, expiresAt: Date.now() + 60_000 });
      });

      const maybeFound1 = await runRead((ctx) => orgModels.findReport(ctx, "review", "me", "device-1"));
      const maybeFound2 = await runRead((ctx) => orgModels.findReport(ctx, "review", "me", "device-2"));
      const maybeFoundMissing = await runRead((ctx) => orgModels.findReport(ctx, "review", "me", "device-3"));
      const all = await runRead((ctx) => orgModels.findReports(ctx, "review", "me"));
      expect(maybeFound1).toEqual(Option.some(expect.objectContaining({ device: "device-1" })));
      expect(maybeFound2).toEqual(Option.some(expect.objectContaining({ device: "device-2" })));
      expect(maybeFoundMissing).toEqual(Option.none());
      expect(all).toHaveLength(2);

      // device-1 holds a live claim on opus, so readGroups resolves opus/big from free device-2 and keeps active: 0.
      const shown = await runRead((ctx) => orgModels.readGroups(ctx, "review", {}, [report1, report2]));
      expect(shown).toMatchObject({
        writer: {
          active: 0,
          choices: [
            { name: "big", connector: "DeviceTwo", subscription: { id: 0 } },
            { name: "small", connector: "DeviceTwo", subscription: { id: 1 } },
          ],
        },
      });
    });
  });

  const readWriter = async (server: Server) => {
    const { orgModels, orgResources, runRead } = await start(server);
    return runRead(async (ctx) => {
      const bindings = await orgResources.boundAmong(ctx, "review", ["opus", "spare"]);
      const shown = await orgModels.readGroups(ctx, "review", bindings, []);
      const maybeSelected = await orgModels.selectModel(ctx, "review", WRITER.writer, bindings, Option.none());
      return { shown, maybeSelected };
    });
  };

  test("shows each subscription on one connection and selects the second when the first is exhausted", async () => {
    const daily = [{ window: "Daily", remainingPercent: 0, resetsAt: 1_900_000_000_000 }];
    const weekly = [{ window: "Weekly", remainingPercent: 65, resetsAt: 1_900_400_000_000 }];
    const { shown, maybeSelected } = await readWriter({
      ...ready,
      capacity: ({ instance }) =>
        instance === "one"
          ? { available: false, maybePlan: Option.some("Pro"), maybeWindows: Option.some(daily) }
          : { available: true, maybePlan: Option.some("Max"), maybeWindows: Option.some(weekly) },
    });
    const connector = { icon: "claude", connector: "The claude" };
    expect(shown).toEqual({
      writer: {
        active: 1,
        choices: [
          { ...connector, name: "big", windows: daily, subscription: { id: 0, plan: "Pro" } },
          { ...connector, name: "small", windows: weekly, subscription: { id: 1, plan: "Max" } },
        ],
      },
    });
    expect(JSON.stringify(shown)).not.toMatch(/models:|a1|connection|instance|one|two|opus|spare/);
    expect(maybeSelected).toEqual(
      Option.some(
        expect.objectContaining({
          connection: "models:a1",
          instance: "two",
          maybeChoice: Option.some({ resource: "spare", model: "small", connector: "The claude" }),
        }),
      ),
    );
  });

  test("shares one subscription across resource names but checks each exact model", async () => {
    const windows = [{ window: "Weekly", remainingPercent: 45, resetsAt: 1_900_000_000_000 }];
    const { shown, maybeSelected } = await readWriter({
      ...ready,
      bindings: [BOUND.opus, { ...BOUND.spare, instance: BOUND.opus.instance }],
      capacity: ({ maybeModel }) => ({
        available: Option.exists(maybeModel, (model) => model === "small"),
        maybePlan: Option.some("Max"),
        maybeWindows: Option.some(windows),
      }),
    });
    const reading = { windows, subscription: { id: 0, plan: "Max" } };
    expect(shown).toMatchObject({
      writer: {
        active: 1,
        choices: [
          { name: "big", ...reading },
          { name: "small", ...reading },
        ],
      },
    });
    expect(maybeSelected).toEqual(
      Option.some(expect.objectContaining({ instance: "one", maybeChoice: Option.some({ resource: "spare", model: "small", connector: "The claude" }) })),
    );
  });

  test.each([
    { name: "another instance on this connection", spare: BOUND.spare },
    { name: "this instance on another connection", spare: bound("spare", "models:a2", BOUND.opus.instance) },
  ])("a live claim leaves a separate subscription and free slot for $name", async ({ spare }) => {
    const { shown, maybeSelected } = await readWriter({
      ...ready,
      bindings: [BOUND.opus, spare],
      claims: [{ run: "r1" }],
      runs: { r1: { status: "running" } },
    });
    expect(shown).toMatchObject({ writer: { active: 1, choices: [{ subscription: { id: 0 } }, { subscription: { id: 1 } }] } });
    expect(maybeSelected).toEqual(Option.some(expect.objectContaining({ connection: spare.connection, instance: spare.instance })));
  });

  test("classifiers on one connection still share their allowance across model instances", async () => {
    const { orgModels, orgResources, runRead } = await start({
      ...WRITING,
      resources: { ...RESOURCES, alternate: Option.getOrThrow(Record.get(RESOURCES, "judge")) },
      bindings: [BOUND.judge, { ...BOUND.judge, resource: "alternate", instance: "other" }],
      groups: { judging: { kind: "decision", choices: [...JUDGING.judging.choices, { resource: "alternate", model: "other" }] } },
      maybeGroup: Option.some("judging"),
      lists: ["judge", "alternate"],
    });
    const shown = await runRead(async (ctx) => {
      const bindings = await orgResources.boundAmong(ctx, "review", ["judge", "alternate"]);
      return orgModels.readGroups(ctx, "review", bindings, []);
    });
    expect(shown).toMatchObject({ judging: { active: 0, choices: [{ subscription: { id: 0 } }, { subscription: { id: 0 } }] } });
  });
});

describe("the models a worker offers", () => {
  const graph = { ...base.graph, modelGroups: { ...WRITER } };
  const offer = { workflow: "review", resource: "opus", model: "big", connector: "Codex", available: true };
  const full: ModelReport["offers"][number] = {
    ...offer,
    plan: "Max",
    windows: [
      { window: "Weekly", remainingPercent: 0 },
      { window: "Daily", remainingPercent: 100 },
      { window: "Unknown", ...nulls("remainingPercent") },
    ],
  };

  test("are taken where the workflow names them and its workers may provide them", () => {
    const small: ModelReport["offers"][number] = { ...offer, resource: "spare", model: "small", ...nulls("windows") };
    expect(permittedOffers(graph, ["opus", "spare"], [full, small])).toEqual([full, small]);
  });

  const WRONG: ReadonlyArray<{ readonly name: string; readonly offers: ModelReport["offers"] }> = [
    { name: "a resource its workers don't provide", offers: [{ ...offer, resource: "spare", model: "small" }] },
    { name: "a model the workflow doesn't name", offers: [{ ...offer, model: "small" }] },
    { name: "another workflow", offers: [{ ...offer, workflow: "other" }] },
    { name: "one model twice", offers: [offer, offer] },
    { name: "a connector named by a path", offers: [{ ...offer, connector: "/private/account" }] },
    { name: "a connector without a name", offers: [{ ...offer, connector: " " }] },
    { name: "a plan that is an address", offers: [{ ...offer, plan: "person@example.org" }] },
    { name: "more than all of an allowance", offers: [{ ...offer, windows: [{ window: "Weekly", remainingPercent: 101 }] }] },
    { name: "less than none", offers: [{ ...offer, windows: [{ window: "Weekly", remainingPercent: -1 }] }] },
    { name: "a window named over two lines", offers: [{ ...offer, windows: [{ window: "a\nb", remainingPercent: 1 }] }] },
  ];
  test.each([...WRONG])("are refused for $name", ({ offers }) => {
    expect(permittedOffers(graph, ["opus"], offers)).toEqual([]);
  });
});

test("resourceTables and computeLauncherTables share an identical computePreparation schema", async () => {
  expect(resourceTables.computePreparation).toBe(computeLauncherTables.computePreparation);
  const app = convexTest(defineSchema({ ...resourceTables, ...computeLauncherTables }), { "./convex/_generated/api.ts": () => Promise.resolve({}) });
  const maybeSaved = await app.run(async ({ db }) => {
    const id = await db.insert("computePreparation", { organization: ORGANIZATION, mount: "compute", active: true });
    const maybeRow: Option.Option<ResourceDataModel["computePreparation"]["document"]> = Option.fromNullOr(await db.get(id));
    return maybeRow;
  });
  expect(maybeSaved).toEqual(Option.some(expect.objectContaining({ organization: ORGANIZATION, mount: "compute", active: true })));
});
