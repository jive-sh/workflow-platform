import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type GenericDataModel,
  type GenericMutationCtx,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Record, Schema } from "effect";
import {
  COMPUTE_PROVIDER,
  TaskSchema,
  Workflow,
  computeFunctions,
  computeHostLauncherFunctions,
  computeLauncherTables,
  findLatestMachineLaunchUse,
  findLiveLaunch,
  findSourceRepositoryIdOfEnv,
  isLiveComputeLaunch,
  machineLaunchUses,
  migrateLegacyVolumeBindings,
  parseComputeFilesystemId,
  prepareCompute,
  provisionComputeFilesystem,
  requireActiveCompute,
  validComputeInstance,
  workerReportPath,
  workflowHolder,
  type ComputeCallerAnswer,
  type LaunchReader,
} from "../../src";
import schema from "../../component/schema";
import { workflowOf } from "../components";
import { jsonNull, nulls } from "../nulls";
import { nth } from "../present";
import { modules } from "./modules";

const ORGANIZATION = "org";
const MOUNT = "computeDigitalOcean";
const POOL = "jive-compute-test";
const INSTANCE = `${POOL}/data`;
const SOURCE: Readonly<Record<string, string>> = {
  ORGANIZATION_SOURCE_REPOSITORY: "org/repo",
  ORGANIZATION_SOURCE_REPOSITORY_ID: "42",
  ORGANIZATION_GITHUB_OWNER_ID: "9",
};

const resourceBindingsTable = defineTable({
  workflow: v.string(),
  resource: v.string(),
  connection: v.string(),
  provider: v.string(),
  type: v.string(),
  instance: v.string(),
  immutableId: v.optional(v.string()),
})
  .index("by_workflow_resource", ["workflow", "resource"])
  .index("by_provider_workflow", ["provider", "workflow"])
  .index("by_provider_type", ["provider", "type"]);

const isInternal = (definition: object): boolean => new Map(Object.entries(definition)).get("isInternal") === true;

const buildWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "build",
  budgets: { agents: 1, cpu: 1 },
  task: TaskSchema.make({ fields: Schema.Struct({ item: Schema.String }) }),
  endStates: ["done"],
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  resources: {
    machines: { provider: "compute", type: "worker", permissions: ["run"] },
    data: { provider: "compute", type: "filesystem", permissions: ["mount"] },
  },
  steps: (step) => ({
    compile: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines", "data"] },
      maybeMachine: Option.some({
        module: "build/workflows",
        most: 1,
        image: "fixture/worker:1",
        command: ["bun", "run-worker.ts"],
        cpus: 1,
        memoryGib: 1,
        network: { kind: "none" as const },
        timeoutSeconds: 600,
        filesystems: [{ filesystem: "data", path: "/data", readOnly: true }],
      }),
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "compile" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "done" }, to: { end: "done" } },
  ],
});

describe("compute instance identifiers and worker report path", () => {
  test("validates worker pools and filesystem ids and rejects wildcards or malformed segments", () => {
    expect(COMPUTE_PROVIDER).toBe("compute");
    expect(workerReportPath("digitalocean")).toBe("/connectors/compute/digitalocean/worker-report");
    expect(validComputeInstance("worker", POOL)).toBe(true);
    expect(validComputeInstance("worker", "a")).toBe(true);
    expect(validComputeInstance("filesystem", INSTANCE)).toBe(true);
    expect(parseComputeFilesystemId(INSTANCE)).toEqual(Option.some({ pool: POOL, name: "data" }));
    for (const bad of ["", "*", "A", "-a", "a-", "a/b", "a".repeat(41)]) {
      expect(validComputeInstance("worker", bad)).toBe(false);
    }
    for (const bad of ["", "*", POOL, `${POOL}/`, `/${POOL}`, `${POOL}/data/inner`, `${POOL}/Bad`, `${POOL}/-bad`]) {
      expect(validComputeInstance("filesystem", bad)).toBe(false);
      expect(parseComputeFilesystemId(bad)).toEqual(Option.none());
    }
    expect(validComputeInstance("volume", INSTANCE)).toBe(false);
  });
});

describe("live compute launches and failed machine uses", () => {
  test("findLiveLaunch and isLiveComputeLaunch enforce prefix, workflow scope, holder, receipt org, state and deadline", async () => {
    const app = convexTest(defineSchema(computeLauncherTables), { "./convex/_generated/api.ts": () => Promise.resolve({}) });
    const worker = `${POOL}/w1`;
    const device = `compute:${worker}`;
    const future = Date.now() + 60_000;
    await app.run(async ({ db }) => {
      const id = await db.insert("computeLaunches", {
        worker,
        connection: "owned",
        holder: workflowHolder("build"),
        workflow: "build",
        resource: "machines",
        receipt: { organization: ORGANIZATION, pool: POOL, getBound: "g", removeBound: "r" },
        state: "running",
        startedAt: Date.now(),
        deadline: future,
      });
      expect(Option.isSome(await findLiveLaunch(db, device, ["build"]))).toBe(true);
      expect(await isLiveComputeLaunch(db, ORGANIZATION, device, ["build"])).toBe(true);
      expect(await isLiveComputeLaunch(db, "other-org", device, ["build"])).toBe(false);
      expect(await findLiveLaunch(db, worker, ["build"])).toEqual(Option.none());
      expect(await findLiveLaunch(db, device, [])).toEqual(Option.none());
      expect(await findLiveLaunch(db, device, ["other"])).toEqual(Option.none());
      expect(await findLiveLaunch(db, device, ["build", "other"])).toEqual(Option.none());

      await db.patch(id, { holder: workflowHolder("other") });
      expect(await findLiveLaunch(db, device, ["build"])).toEqual(Option.none());
      await db.patch(id, { holder: workflowHolder("build"), result: "failed" });
      expect(await findLiveLaunch(db, device, ["build"])).toEqual(Option.none());
      await db.replace(id, {
        worker,
        connection: "owned",
        holder: workflowHolder("build"),
        workflow: "build",
        resource: "machines",
        state: "running",
        startedAt: Date.now(),
        deadline: future,
      });
      // Legacy receiptless rows stay authorized for this server's organization until expiry or end.
      expect(await isLiveComputeLaunch(db, ORGANIZATION, device, ["build"])).toBe(true);
      await db.patch(id, { deadline: Date.now() - 1 });
      expect(await isLiveComputeLaunch(db, ORGANIZATION, device, ["build"])).toBe(false);
      await db.patch(id, { deadline: future, state: "ended" });
      expect(await isLiveComputeLaunch(db, ORGANIZATION, device, ["build"])).toBe(false);
      await db.patch(id, { state: "running", ...nulls("workflow") });
      expect(await findLiveLaunch(db, device, ["build"])).toEqual(Option.none());
    });

    // Fails closed when the deployment has no computeLaunches table.
    const throwingReader: LaunchReader = {
      query: () => {
        throw new Error("table computeLaunches does not exist");
      },
    };
    expect(await isLiveComputeLaunch(throwingReader, ORGANIZATION, device, ["build"])).toBe(false);
  });

  test("machineLaunchUses selects the newest failed ended launch and skips neutral or active rows", async () => {
    const app = convexTest(defineSchema(computeLauncherTables), { "./convex/_generated/api.ts": () => Promise.resolve({}) });
    await app.run(async (ctx) => {
      const base = {
        connection: "owned",
        holder: workflowHolder("build"),
        workflow: "build",
        resource: "machines",
        startedAt: 1,
        deadline: 1000,
      };
      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/active`, state: "running" });
      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/ok`, state: "ended", endedAt: 500, result: "succeeded", exitCode: 0 });
      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/rm`, state: "ended", endedAt: 600, result: "removed" });
      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/other-res`, resource: "spare", state: "ended", endedAt: 700, result: "failed" });
      expect(await machineLaunchUses.findLatest(ctx, { workflow: "build", resource: "machines" })).toEqual(Option.none());

      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/old-fail`, state: "ended", endedAt: 100, result: "failed", exitCode: 1 });
      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/new-fail`, state: "ended", endedAt: 250, result: "timedOut" });
      expect(await findLatestMachineLaunchUse(ctx.db, { workflow: "build", resource: "machines" })).toEqual(
        Option.some({ status: "failed", at: 250, by: "machine", name: `${POOL}/new-fail`, reason: "timedOut" }),
      );

      await ctx.db.insert("computeLaunches", { ...base, worker: `${POOL}/newest`, state: "ended", endedAt: 300, result: "failed", exitCode: 137 });
      expect(await machineLaunchUses.findLatest(ctx, { workflow: "build", resource: "machines" })).toEqual(
        Option.some({ status: "failed", at: 300, by: "machine", name: `${POOL}/newest`, reason: "failed (exit 137)" }),
      );
    });
  });
});

describe("preparing compute and provisioning filesystems", () => {
  beforeEach(() => {
    Object.assign(process.env, SOURCE);
  });
  afterEach(() => {
    for (const key of Object.keys(SOURCE)) delete process.env[key];
  });

  const ready = { id: INSTANCE, region: "nyc3", sizeGib: 100, state: "ready" };
  interface ComputeFixture {
    readonly mount: string;
    readonly accounts: Readonly<Record<string, unknown>>;
    readonly permissions: ReadonlyArray<string>;
    readonly enabled: ReadonlyArray<string>;
    readonly get: object;
    readonly create: object;
    readonly maybePool: Option.Option<string>;
    readonly prepared: ReadonlyArray<object>;
    readonly bindings: ReadonlyArray<object>;
  }
  const own = { system: "digitalocean", organization: ORGANIZATION, sealed: "secret" };
  const COMPUTE: ComputeFixture = {
    mount: MOUNT,
    accounts: { owned: own },
    permissions: ["mount", "administer"],
    enabled: ["worker", "filesystem"],
    get: { status: "missing" },
    create: { status: "ready", resource: ready },
    maybePool: Option.some(POOL),
    prepared: [],
    bindings: [],
  };

  const start = async (compute: ComputeFixture) => {
    const { mount } = compute;
    const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
    const recording = (name: string, answer: unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
      calls.push({ name, args });
      return answer;
    };
    const components: Record<string, object> = componentsGeneric();
    const prepare = prepareCompute({
      organization: ORGANIZATION,
      mount,
      maybeWorkerScopedPool: compute.maybePool,
      components,
      module: "computeLauncher",
      maybeMigrateLegacyBindings: Option.some(migrateLegacyVolumeBindings),
    });
    const provision = provisionComputeFilesystem({
      organization: ORGANIZATION,
      components,
      findSourceRepositoryId: () => findSourceRepositoryIdOfEnv(process.env),
      findConnectionAddress: (connection) =>
        connection.startsWith(`${mount}:`) && connection.length > mount.length + 1
          ? Option.some({ componentConnection: connection.slice(mount.length + 1) })
          : Option.none(),
      findComputeConnection: async (_ctx, connection, type) =>
        connection === `${mount}:owned` && compute.enabled.includes(type) ? Option.some({ mount, permissions: compute.permissions }) : Option.none(),
    });
    const app = convexTest(defineSchema({ ...computeLauncherTables, resourceBindings: resourceBindingsTable }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/computeLauncher.ts": () => Promise.resolve({ prepare }),
      "./convex/workflows.ts": () => Promise.resolve({ provisionResource: provision }),
    });
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () =>
        Promise.resolve({
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
            organization === ORGANIZATION ? Object.keys(compute.accounts).map((connection) => ({ connection })) : [],
          ),
          exportSealed: queryGeneric((_ctx, { connection }: { readonly connection: string }) =>
            Option.match(Record.get(compute.accounts, connection), { onNone: () => jsonNull, onSome: (value) => value }),
          ),
          migrateFilesystems: mutationGeneric(recording("migrateFilesystems", { grants: 2, resources: 1 })),
        }),
      [`./${mount}/filesystems.ts`]: () =>
        Promise.resolve({
          get: actionGeneric(recording("get", compute.get)),
          create: actionGeneric(recording("create", compute.create)),
        }),
    });
    await app.run(async ({ db }) => {
      for (const row of compute.prepared) {
        await db.insert("computePreparation", { organization: ORGANIZATION, mount, active: false, ...row });
      }
      for (const row of compute.bindings) {
        await db.insert("resourceBindings", {
          workflow: "build",
          resource: "data",
          provider: "compute",
          type: "volume",
          connection: `${mount}:owned`,
          instance: INSTANCE,
          ...row,
        });
      }
    });
    const rows = async (table: "computePreparation" | "resourceBindings" | "computeSchedules") =>
      await app.run(async ({ db }) => await db.query(table).withIndex("by_creation_time").take(256));
    return {
      app,
      calls,
      prepareFn: prepare,
      provisionFn: provision,
      rows,
      prepare: (args: object = {}): Promise<unknown> =>
        app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization: ORGANIZATION, ...args }),
      provision: (args: object = {}): Promise<unknown> =>
        app.action(makeFunctionReference<"action">("workflows:provisionResource"), {
          organization: ORGANIZATION,
          repository: "42",
          connection: `${mount}:owned`,
          instance: INSTANCE,
          sizeGib: 100,
          region: "nyc3",
          ...args,
        }),
    };
  };

  test("moves the grants of owned and shared accounts, migrates legacy bindings, and keeps machines inactive", async () => {
    const shared = { ...own, organization: "account:admin", uses: [{ organization: "another" }, { organization: ORGANIZATION }] };
    const server = await start({ ...COMPUTE, accounts: { owned: own, shared } });
    expect(await server.prepare()).toEqual({ grants: 4, resources: 2 });
    expect(server.calls).toEqual([
      { name: "migrateFilesystems", args: { organization: ORGANIZATION, connection: "owned" } },
      { name: "migrateFilesystems", args: { organization: "account:admin", connection: "shared" } },
    ]);
    expect(await server.rows("computePreparation")).toMatchObject([{ organization: ORGANIZATION, mount: MOUNT, active: false, workerScopedPool: POOL }]);
    expect(await server.rows("computeSchedules")).toEqual([]);
  });

  test.each([
    { name: "another organization's", exported: { ...own, organization: "other-org" } },
    { name: "a person's who doesn't share it", exported: { ...own, organization: "account:admin", uses: [{ organization: "other-org" }] } },
    { name: "a person's who says nothing of sharing", exported: { ...own, organization: "account:admin" } },
    { name: "another organization's that shares it", exported: { ...own, organization: "other-org", uses: [{ organization: ORGANIZATION }] } },
    { name: "nobody's by name", exported: { ...own, organization: "account:", uses: [{ organization: ORGANIZATION }] } },
    { name: "of another system", exported: { ...own, system: "aws" } },
    { name: "gone", exported: jsonNull },
  ])("refuses an account that is $name and mutates nothing", async ({ exported }) => {
    const server = await start({ ...COMPUTE, accounts: { owned: exported }, bindings: [{}] });
    await expect(server.prepare()).rejects.toThrow("Unexpected compute connection owner");
    expect(server.calls).toEqual([]);
    expect(await server.rows("computePreparation")).toEqual([]);
    expect(await server.rows("resourceBindings")).toMatchObject([{ type: "volume" }]);
  });

  test("migrates legacy volume bindings only for owned compute connections", async () => {
    const server = await start({
      ...COMPUTE,
      bindings: [{}, { resource: "gone", connection: `${MOUNT}:ended` }, { resource: "other", provider: "storage" }],
    });
    await server.prepare();
    expect(await server.rows("resourceBindings")).toMatchObject([{ type: "filesystem", instance: INSTANCE }, { type: "volume" }, { type: "volume" }]);
  });

  test("skips DigitalOcean migration for another compute mount", async () => {
    const server = await start({ ...COMPUTE, mount: "otherCompute", accounts: { owned: { ...own, system: "other" } }, bindings: [{}] });
    expect(await server.prepare()).toEqual({ grants: 0, resources: 0 });
    expect(server.calls).toEqual([]);
    expect(await server.rows("resourceBindings")).toMatchObject([{ type: "volume" }]);
  });

  const outside = "Filesystem provisioning is outside the compute installation";
  test.each([
    { name: "another organization", args: { organization: "other-org" }, reason: "Compute deployment belongs to another organization" },
    { name: "another connector's filesystem", args: { provision: [{ connection: "otherCompute:owned", instance: INSTANCE }] }, reason: outside },
    { name: "a filesystem in another pool", args: { provision: [{ connection: `${MOUNT}:owned`, instance: "other/data" }] }, reason: outside },
    { name: "a pool whose name only starts the same", args: { provision: [{ connection: `${MOUNT}:owned`, instance: `${POOL}-2/data` }] }, reason: outside },
    { name: "a filesystem inside another", args: { provision: [{ connection: `${MOUNT}:owned`, instance: `${INSTANCE}/inner` }] }, reason: outside },
    { name: "every filesystem at once", args: { provision: [{ connection: `${MOUNT}:owned`, instance: "*" }] }, reason: outside },
    {
      name: "one right filesystem and one wrong",
      args: {
        provision: [
          { connection: `${MOUNT}:owned`, instance: INSTANCE },
          { connection: `${MOUNT}:owned`, instance: POOL },
        ],
      },
      reason: outside,
    },
  ])("refuses a deploy for $name before touching anything", async ({ args, reason }) => {
    const server = await start(COMPUTE);
    await expect(server.prepare(args)).rejects.toThrow(reason);
    expect(server.calls).toEqual([]);
    expect(await server.rows("computePreparation")).toEqual([]);
  });

  test("clears workerScopedPool when prepared without a pool scope", async () => {
    const server = await start({ ...COMPUTE, maybePool: Option.none(), prepared: [{ workerScopedPool: POOL, active: true }] });
    await server.prepare({ provision: [{ connection: `${MOUNT}:owned`, instance: "other/data" }] });
    const state = nth(await server.rows("computePreparation"), 0);
    expect(state).toMatchObject({ active: false });
    expect(state).not.toHaveProperty("workerScopedPool");
  });

  test.each([{ mount: "otherCompute" }, { organization: "other-org" }])("refuses an installation that changed: %p", async (row) => {
    const server = await start({ ...COMPUTE, prepared: [row] });
    for (const activate of [false, true]) await expect(server.prepare({ activate })).rejects.toThrow("Compute installation changed");
    expect(server.calls).toEqual([]);
  });

  test("requires matching preparation before activation and enforces requireActiveCompute", async () => {
    for (const prepared of [[], [{}], [{ workerScopedPool: "other" }]]) {
      const early = await start({ ...COMPUTE, prepared });
      await expect(early.prepare({ activate: true })).rejects.toThrow("Prepare compute before activation");
      expect(await early.rows("computeSchedules")).toEqual([]);
      await expect(
        early.app.run(({ db }) => requireActiveCompute(db, { organization: ORGANIZATION, mount: MOUNT, maybeWorkerScopedPool: Option.some(POOL) })),
      ).rejects.toThrow("Compute deployment is not active");
    }
    const server = await start({ ...COMPUTE, prepared: [{ workerScopedPool: POOL }] });
    expect(await server.prepare({ activate: true })).toEqual({ grants: 0, resources: 0 });
    expect(await server.rows("computePreparation")).toMatchObject([{ active: true, workerScopedPool: POOL }]);
    expect(await server.rows("computeSchedules")).toMatchObject([{ module: "computeLauncher" }]);
    await server.app.run(({ db }) => requireActiveCompute(db, { organization: ORGANIZATION, mount: MOUNT, maybeWorkerScopedPool: Option.some(POOL) }));
    await expect(
      server.app.run(({ db }) => requireActiveCompute(db, { organization: ORGANIZATION, mount: MOUNT, maybeWorkerScopedPool: Option.some("other") })),
    ).rejects.toThrow("Compute deployment is not active");
    expect(server.calls).toEqual([]);
  });

  test("provisions missing filesystem once as source repository and preserves an existing ready one", async () => {
    const access = { connection: "owned", caller: { organization: ORGANIZATION, holder: "repository:42" } };
    const looked = { name: "get", args: { ...access, id: INSTANCE } };

    const creating = await start(COMPUTE);
    expect(await creating.provision()).toEqual(jsonNull);
    expect(creating.calls).toEqual([looked, { name: "create", args: { ...access, spec: { pool: POOL, name: "data", sizeGib: 100, region: "nyc3" } } }]);

    const existing = await start({ ...COMPUTE, get: { status: "found", resource: ready }, permissions: ["mount"] });
    expect(await existing.provision()).toEqual(jsonNull);
    expect(existing.calls).toEqual([looked]);
  });

  test.each([
    { name: "of another size", get: { status: "found", resource: { ...ready, sizeGib: 50 } }, reason: "did not confirm" },
    { name: "in another region", get: { status: "found", resource: { ...ready, region: "ams3" } }, reason: "did not confirm" },
    { name: "of another name", get: { status: "found", resource: { ...ready, id: `${POOL}/other` } }, reason: "did not confirm" },
    { name: "refused by connector", get: { status: "refused", reason: "No grant." }, reason: "did not confirm" },
    { name: "still being created", get: { status: "found", resource: { ...ready, state: "creating" } }, reason: "still being created" },
  ])("fails provisioning for existing filesystem $name without creating", async ({ get, reason }) => {
    const server = await start({ ...COMPUTE, get });
    await expect(server.provision()).rejects.toThrow(reason);
    expect(server.calls).toEqual([
      { name: "get", args: { connection: "owned", caller: { organization: ORGANIZATION, holder: "repository:42" }, id: INSTANCE } },
    ]);
  });

  test.each([
    { name: "refused", create: { status: "refused", reason: "No grant." }, reason: "did not confirm" },
    { name: "mismatched size", create: { status: "ready", resource: { ...ready, sizeGib: 1 } }, reason: "did not confirm" },
    { name: "still creating", create: { status: "ready", resource: { ...ready, state: "creating" } }, reason: "still being created" },
  ])("fails provisioning when create answers $name", async ({ create, reason }) => {
    await expect((await start({ ...COMPUTE, create })).provision()).rejects.toThrow(reason);
  });

  test.each([
    { args: { organization: "other-org" } },
    { args: { repository: "43" } },
    { args: { connection: "gone:owned" } },
    { args: { connection: "owned" } },
    { args: { instance: "*" } },
    { args: { instance: POOL } },
    { args: { sizeGib: 0 } },
    { args: { sizeGib: -1 } },
    { args: { sizeGib: 1.5 } },
    { args: { region: " " } },
  ])("rejects invalid provisioning arguments $args before calling connector", async ({ args }) => {
    const server = await start(COMPUTE);
    await expect(server.provision(args)).rejects.toThrow("Invalid organization filesystem binding");
    expect(server.calls).toEqual([]);
  });

  test("rejects provisioning when source repository environment variables are missing or malformed", async () => {
    expect(findSourceRepositoryIdOfEnv(SOURCE)).toEqual(Option.some("42"));
    expect(findSourceRepositoryIdOfEnv({ ...SOURCE, ORGANIZATION_SOURCE_REPOSITORY: "bad" })).toEqual(Option.none());
    expect(findSourceRepositoryIdOfEnv({ ...SOURCE, ORGANIZATION_GITHUB_OWNER_ID: "0" })).toEqual(Option.none());
    delete process.env["ORGANIZATION_SOURCE_REPOSITORY_ID"];
    const server = await start(COMPUTE);
    await expect(server.provision()).rejects.toThrow("Invalid organization filesystem binding");
    expect(server.calls).toEqual([]);
  });

  test("rejects provisioning when connection lacks filesystem support or required permissions", async () => {
    const disabled = await start({ ...COMPUTE, enabled: ["worker"] });
    await expect(disabled.provision()).rejects.toThrow("Filesystem unavailable on this connection");
    expect(disabled.calls).toEqual([]);

    const noMount = await start({ ...COMPUTE, permissions: ["administer"] });
    await expect(noMount.provision()).rejects.toThrow("The connector cannot look up this filesystem");
    expect(noMount.calls).toEqual([]);

    const noAdmin = await start({ ...COMPUTE, permissions: ["mount"] });
    await expect(noAdmin.provision()).rejects.toThrow("The connector does not support creating this filesystem");
    expect(noAdmin.calls).toHaveLength(1);
  });

  test("both prepareCompute and provisionComputeFilesystem are internal admin-only functions", async () => {
    const { prepareFn, provisionFn } = await start(COMPUTE);
    expect(Arr.map([prepareFn, provisionFn], isInternal)).toEqual([true, true]);
  });
});

describe("computeFunctions", () => {
  const setup = (options: { readonly connections: ReadonlyArray<string>; readonly caller: ComputeCallerAnswer; readonly reportAnswer: object }) => {
    const calls: Array<{ readonly target: string; readonly args: unknown }> = [];
    const record = (target: string, answer: unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
      calls.push({ target, args });
      return answer;
    };
    const components: Record<string, object> = componentsGeneric();
    const compute = computeFunctions({
      organization: ORGANIZATION,
      mount: MOUNT,
      system: "digitalocean",
      components,
      authorizeCaller: async () => options.caller,
    });
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/compute.ts": () =>
        Promise.resolve({
          ...compute,
          invokeCi: actionGeneric({
            args: { path: v.string(), payload: v.any() },
            handler: async (ctx, { path, payload }) => {
              const routes: Readonly<Record<string, (actionCtx: typeof ctx, args: Readonly<Record<string, unknown>>) => Promise<unknown>>> = compute.ci;
              const maybeOp = Record.get(routes, path);
              if (Option.isNone(maybeOp)) throw new Error(`unknown route ${path}`);
              const answer = await maybeOp.value(ctx, Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(payload));
              return Option.match(Option.fromUndefinedOr(answer), { onNone: () => ({ status: "badArgs" }), onSome: (value) => value });
            },
          }),
        }),
    });
    app.registerComponent(MOUNT, defineSchema({}), {
      [`./${MOUNT}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${MOUNT}/connection.ts`]: () =>
        Promise.resolve({
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
            organization === ORGANIZATION ? options.connections.map((connection) => ({ connection })) : [],
          ),
          allow: mutationGeneric(record("connection:allow", jsonNull)),
        }),
      [`./${MOUNT}/workers.ts`]: () =>
        Promise.resolve({
          create: actionGeneric(record("workers:create", { status: "ready" })),
          get: actionGeneric(record("workers:get", { status: "found" })),
          remove: actionGeneric(record("workers:remove", { status: "removed" })),
        }),
      [`./${MOUNT}/filesystems.ts`]: () =>
        Promise.resolve({
          create: actionGeneric(record("filesystems:create", { status: "ready" })),
          remove: actionGeneric(record("filesystems:remove", { status: "removed" })),
        }),
      [`./${MOUNT}/reports.ts`]: () =>
        Promise.resolve({
          report: actionGeneric(record("reports:report", options.reportAnswer)),
        }),
    });
    return { app, calls, compute };
  };

  test("fails construction when the compute connector component is not installed", () => {
    expect(() =>
      computeFunctions({
        organization: ORGANIZATION,
        mount: MOUNT,
        system: "digitalocean",
        components: {},
        authorizeCaller: async () => ({ status: "refused", reason: "nope" }),
      }),
    ).toThrow("has no component");
  });

  test("enforces caller authorization, connection disambiguation, and owner-only allow rules", async () => {
    const refusedCaller = setup({ connections: ["owned"], caller: { status: "refused", reason: "denied" }, reportAnswer: { status: "accepted" } });
    expect(await refusedCaller.app.action(makeFunctionReference<"action">("compute:get"), { sessionToken: "jive_org_person", id: `${POOL}/w1` })).toEqual({
      status: "refused",
      reason: "denied",
    });

    const empty = setup({
      connections: [],
      caller: { status: "allowed", caller: { kind: "person", holder: "account:a", role: "owner" } },
      reportAnswer: { status: "accepted" },
    });
    expect(await empty.app.action(makeFunctionReference<"action">("compute:get"), { sessionToken: "jive_org_person", id: `${POOL}/w1` })).toEqual({
      status: "refused",
      reason: "The organization has no digitalocean connection.",
    });

    const multi = setup({
      connections: ["one", "two"],
      caller: { status: "allowed", caller: { kind: "person", holder: "account:a", role: "owner" } },
      reportAnswer: { status: "accepted" },
    });
    expect(await multi.app.action(makeFunctionReference<"action">("compute:get"), { sessionToken: "jive_org_person", id: `${POOL}/w1` })).toEqual({
      status: "refused",
      reason: "The organization has several digitalocean connections; name one.",
    });
    expect(
      await multi.app.action(makeFunctionReference<"action">("compute:get"), {
        sessionToken: "jive_org_person",
        connection: `${MOUNT}:missing`,
        id: `${POOL}/w1`,
      }),
    ).toEqual({
      status: "refused",
      reason: "That isn't one of the organization's digitalocean connections.",
    });
    expect(
      await multi.app.action(makeFunctionReference<"action">("compute:get"), { sessionToken: "jive_org_person", connection: `${MOUNT}:two`, id: `${POOL}/w1` }),
    ).toEqual({
      status: "found",
    });
    expect(multi.calls).toEqual([
      { target: "workers:get", args: { connection: "two", caller: { holder: "account:a", organization: ORGANIZATION }, id: `${POOL}/w1` } },
    ]);

    const grants = [{ resourceType: "worker", instance: POOL, permission: "run" }];
    for (const nonOwner of [{ kind: "person" as const, holder: "account:m", role: "member" as const }]) {
      const f = setup({ connections: ["owned"], caller: { status: "allowed", caller: nonOwner }, reportAnswer: { status: "accepted" } });
      expect(
        await f.app.action(makeFunctionReference<"action">("compute:allow"), { sessionToken: "jive_org_person", holder: { repository: "42" }, grants }),
      ).toEqual({
        status: "refused",
        reason: "Only an owner of this organization may grant compute.",
      });
      expect(f.calls).toEqual([]);
    }

    const owner = setup({
      connections: ["owned"],
      caller: { status: "allowed", caller: { kind: "person", holder: "account:owner", role: "owner" } },
      reportAnswer: { status: "accepted" },
    });
    expect(
      await owner.app.action(makeFunctionReference<"action">("compute:allow"), {
        sessionToken: "jive_org_person",
        holder: { repository: "42" },
        grants: [{ resourceType: "filesystem", instance: INSTANCE, permission: "mount", immutableId: "pin" }],
      }),
    ).toEqual({ status: "refused", reason: "digitalocean compute grants accept resource names only." });
    expect(
      await owner.app.action(makeFunctionReference<"action">("compute:allow"), { sessionToken: "jive_org_person", holder: { repository: "org/repo" }, grants }),
    ).toEqual({
      status: "refused",
      reason: "A repository is named by its GitHub repository id.",
    });
    expect(
      await owner.app.action(makeFunctionReference<"action">("compute:allow"), { sessionToken: "jive_org_person", holder: { repository: "42" }, grants }),
    ).toEqual({
      status: "allowed",
      holder: "repository:42",
    });
    expect(
      await owner.app.action(makeFunctionReference<"action">("compute:allow"), { sessionToken: "jive_org_person", holder: { account: "self" }, grants }),
    ).toEqual({
      status: "allowed",
      holder: "account:owner",
    });
    expect(owner.calls).toEqual([
      { target: "connection:allow", args: { connection: "owned", organization: ORGANIZATION, holder: "repository:42", grants } },
      { target: "connection:allow", args: { connection: "owned", organization: ORGANIZATION, holder: "account:owner", grants } },
    ]);
  });

  test("preserves worker, filesystem and volume routes and rejects spoofed excess CI arguments", async () => {
    const f = setup({
      connections: ["owned"],
      caller: { status: "allowed", caller: { kind: "job", holder: "repository:42" } },
      reportAnswer: { status: "accepted" },
    });
    const invokeCi = (path: string, payload: Record<string, unknown>) => f.app.action(makeFunctionReference<"action">("compute:invokeCi"), { path, payload });
    expect(await f.app.action(makeFunctionReference<"action">("compute:get"), { sessionToken: "jive_org_person", id: "w1" })).toEqual({
      status: "refused",
      reason: "Wrong caller type.",
    });
    // Excess properties such as a spoofed caller must be rejected (undefined -> HTTP 400 in installCiHttp).
    expect(await invokeCi("/ci/compute/get", { id: `${POOL}/w1`, caller: { holder: "account:owner" } })).toEqual({ status: "badArgs" });
    expect(await invokeCi("/ci/compute/get", { id: "" })).toEqual({ status: "badArgs" });
    expect(await invokeCi("/ci/compute/run", { connection: "owned" })).toEqual({ status: "badArgs" });
    expect(await invokeCi("/ci/compute/run", { spec: { pool: POOL }, extra: 1 })).toEqual({ status: "badArgs" });
    expect(f.calls).toEqual([]);

    expect(await invokeCi("/ci/compute/run", { spec: { pool: POOL } })).toEqual({ status: "ready" });
    expect(await invokeCi("/ci/compute/create-volume", { connection: `${MOUNT}:owned`, spec: { name: "data" } })).toEqual({ status: "ready" });
    expect(await invokeCi("/ci/compute/remove-volume", { id: INSTANCE })).toEqual({ status: "removed" });
    const person = setup({
      connections: ["owned"],
      caller: { status: "allowed", caller: { kind: "person", holder: "account:a", role: "member" } },
      reportAnswer: { status: "accepted" },
    });
    expect(
      await person.app.action(makeFunctionReference<"action">("compute:createVolume"), { sessionToken: "jive_org_person", spec: { name: "data" } }),
    ).toEqual({ status: "ready" });
    expect(await person.app.action(makeFunctionReference<"action">("compute:removeVolume"), { sessionToken: "jive_org_person", id: INSTANCE })).toEqual({
      status: "removed",
    });
    expect(f.calls).toEqual([
      { target: "workers:create", args: { connection: "owned", caller: { holder: "repository:42", organization: ORGANIZATION }, spec: { pool: POOL } } },
      { target: "filesystems:create", args: { connection: "owned", caller: { holder: "repository:42", organization: ORGANIZATION }, spec: { name: "data" } } },
      { target: "filesystems:remove", args: { connection: "owned", caller: { holder: "repository:42", organization: ORGANIZATION }, id: INSTANCE } },
    ]);
    expect(person.calls).toEqual([
      { target: "filesystems:create", args: { connection: "owned", caller: { holder: "account:a", organization: ORGANIZATION }, spec: { name: "data" } } },
      { target: "filesystems:remove", args: { connection: "owned", caller: { holder: "account:a", organization: ORGANIZATION }, id: INSTANCE } },
    ]);
  });

  test("workerReport enforces payload size, schema decoding, and returns only 204 or 403", async () => {
    const components: Record<string, object> = componentsGeneric();
    const accepted: Array<unknown> = [];
    const makeHttp = (answer: object) => {
      const compute = computeFunctions({
        organization: ORGANIZATION,
        mount: MOUNT,
        system: "digitalocean",
        components,
        authorizeCaller: async () => ({ status: "refused", reason: "unused" }),
      });
      const app = convexTest(defineSchema({}), {
        "./convex/_generated/api.ts": () => Promise.resolve({}),
        "./convex/http.ts": async () => {
          const { httpRouter } = await import("convex/server");
          const http = httpRouter();
          http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport });
          return { default: http };
        },
      });
      app.registerComponent(MOUNT, defineSchema({}), {
        [`./${MOUNT}/_generated/api.ts`]: () => Promise.resolve({}),
        [`./${MOUNT}/connection.ts`]: () => Promise.resolve({ forOrganization: queryGeneric(() => []) }),
        [`./${MOUNT}/reports.ts`]: () =>
          Promise.resolve({
            report: actionGeneric((_ctx, args) => {
              accepted.push(args);
              return answer;
            }),
          }),
      });
      return { app, path: compute.workerReportPath };
    };

    const ok = makeHttp({ status: "accepted" });
    expect((await ok.app.fetch(ok.path, { method: "POST", body: "x".repeat(128 * 1024 + 1) })).status).toBe(413);
    expect((await ok.app.fetch(ok.path, { method: "POST", body: "not-json" })).status).toBe(400);
    expect((await ok.app.fetch(ok.path, { method: "POST", body: JSON.stringify({ worker: "w" }) })).status).toBe(400);
    expect(
      (
        await ok.app.fetch(ok.path, {
          method: "POST",
          body: JSON.stringify({ worker: `${POOL}/w1`, secret: "s", exitCode: jsonNull, timedOut: true, outputBase64: "" }),
        })
      ).status,
    ).toBe(204);
    expect(accepted).toEqual([{ worker: `${POOL}/w1`, secret: "s", ...nulls("exitCode"), timedOut: true, outputBase64: "" }]);

    const rejected = makeHttp({ status: "refused" });
    expect(
      (
        await rejected.app.fetch(rejected.path, {
          method: "POST",
          body: JSON.stringify({ worker: `${POOL}/w1`, secret: "wrong", exitCode: 0, timedOut: false, outputBase64: "" }),
        })
      ).status,
    ).toBe(403);
  });
});

describe("computeHostLauncherFunctions", () => {
  const maybePrevCloud = Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]);
  beforeEach(() => {
    process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud";
  });
  afterEach(() => {
    if (Option.isNone(maybePrevCloud)) delete process.env["CONVEX_CLOUD_URL"];
    else process.env["CONVEX_CLOUD_URL"] = maybePrevCloud.value;
  });

  test("rejects missing, foreign, or duplicate compute connector mounts and exposes no check action", () => {
    const components: Record<string, object> = componentsGeneric();
    const base = {
      organization: ORGANIZATION,
      module: "computeLauncher",
      mount: MOUNT,
      workerModule: "workers",
      maybeWorkerScopedPool: Option.some(POOL),
      workflows: [buildWorkflow],
      components,
      connectors: { organization: ORGANIZATION, installed: [{ mount: MOUNT }] },
      resources: {
        requirementsFor: async () => [],
        findBoundFor: async () => Option.none(),
        findAvailableModel: async () => Option.none(),
        modelChoiceAvailable: async () => false,
      },
      readSpendingLimit: async () => ({ holds: false }),
      findOrganizationSiteUrl: () => Option.some("https://fixture.convex.site"),
      getWorkerSessionToken: async () => "jive_org_machine",
      maybeMigrateLegacyBindings: Option.none(),
    };
    const built = computeHostLauncherFunctions(base);
    expect(Object.keys(built)).not.toContain("check");
    expect(Object.keys(built)).toContain("prepare");
    for (const bad of [
      { organization: "" },
      { connectors: { organization: "other", installed: [{ mount: MOUNT }] } },
      { connectors: { organization: ORGANIZATION, installed: [] } },
      { connectors: { organization: ORGANIZATION, installed: [{ mount: MOUNT }, { mount: MOUNT }] } },
    ]) {
      expect(() => computeHostLauncherFunctions({ ...base, ...bad })).toThrow("Compute requires one installed connector of this organization");
    }
  });

  test("gates starts on computePreparation activation and resolves bound worker capability from workflow and connector", async () => {
    const components: Record<string, object> = componentsGeneric();
    const created: Array<unknown> = [];
    let requirementReads = 0;
    const bound = {
      workerConnection: `${MOUNT}:owned`,
    };
    const launcher = computeHostLauncherFunctions({
      organization: ORGANIZATION,
      module: "computeLauncher",
      mount: MOUNT,
      workerModule: "workers",
      maybeWorkerScopedPool: Option.some(POOL),
      workflows: [buildWorkflow],
      components,
      connectors: { organization: ORGANIZATION, installed: [{ mount: MOUNT }] },
      resources: {
        requirementsFor: async () => {
          requirementReads++;
          return [
            { name: "machines", status: "bound", binding: { provider: "compute", type: "worker", connection: bound.workerConnection, instance: POOL } },
            { name: "data", status: "bound", binding: { provider: "compute", type: "filesystem", connection: `${MOUNT}:owned`, instance: INSTANCE } },
          ];
        },
        findBoundFor: async (_ctx: GenericMutationCtx<GenericDataModel>, { step }) =>
          step === "compile"
            ? Option.some({
                machines: { provider: "compute", type: "worker", connection: bound.workerConnection, instance: POOL },
                data: { provider: "compute", type: "filesystem", connection: `${MOUNT}:owned`, instance: INSTANCE },
              })
            : Option.none(),
        findAvailableModel: async () => Option.none(),
        modelChoiceAvailable: async () => false,
      },
      readSpendingLimit: async () => ({ holds: false }),
      findOrganizationSiteUrl: () => Option.some("https://fixture.convex.site"),
      getWorkerSessionToken: async () => "jive_org_machine",
      maybeMigrateLegacyBindings: Option.none(),
    });
    const app = convexTest(defineSchema(computeLauncherTables), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/computeLauncher.ts": () => Promise.resolve(launcher),
    });
    app.registerComponent("build", schema, modules);
    app.registerComponent(MOUNT, defineSchema({}), {
      [`./${MOUNT}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${MOUNT}/connection.ts`]: () => Promise.resolve({ forOrganization: queryGeneric(() => []) }),
      [`./${MOUNT}/workers.ts`]: () =>
        Promise.resolve({
          createBound: actionGeneric((_ctx, args: { readonly id: string; readonly spec: { readonly name: string } }) => {
            created.push(args);
            return { status: "ready", resource: { id: `${args.id}/${args.spec.name}`, pool: args.id, state: "starting" } };
          }),
          getBound: actionGeneric(() => ({ status: "missing" })),
          removeBound: actionGeneric(() => ({ status: "removed" })),
        }),
    });
    const component = workflowOf(components, "build");
    await app.mutation(component.workflows.register, { graph: buildWorkflow.graph });
    await app.mutation(component.tasks.create, { workflow: "build", event: "arrive", fields: { item: "x" } });

    const claim = makeFunctionReference<"mutation">("computeLauncher:claim");
    const prepare = makeFunctionReference<"mutation">("computeLauncher:prepare");
    // Unprepared deployment fails closed before reading resource requirements.
    await expect(app.mutation(claim, { workflow: "build" })).rejects.toThrow("Compute deployment is not active");
    await app.mutation(prepare, { organization: ORGANIZATION });
    await expect(app.mutation(claim, { workflow: "build" })).rejects.toThrow("Compute deployment is not active");
    expect(requirementReads).toBe(0);

    await app.mutation(prepare, { organization: ORGANIZATION, activate: true });
    // Foreign mount connection prefix refuses worker capability without starting any machine.
    bound.workerConnection = "otherMount:owned";
    await app.mutation(claim, { workflow: "build" });
    await app.finishAllScheduledFunctions(() => {});
    expect(created).toEqual([]);

    // Active deployment with matching mount starts the machine as workflow:build.
    bound.workerConnection = `${MOUNT}:owned`;
    await app.action(makeFunctionReference<"action">("computeLauncher:launch"), {});
    await app.finishAllScheduledFunctions(() => {});
    expect(created).toHaveLength(1);
    expect(nth(created, 0)).toMatchObject({
      connection: "owned",
      id: POOL,
      caller: { organization: ORGANIZATION, holder: "workflow:build" },
    });
    // Cancel recurring wake so convexTest ends cleanly.
    const maybeSchedule = await app.run(async (ctx) => Option.fromNullOr(await ctx.db.query("computeSchedules").withIndex("by_creation_time").unique()));
    if (Option.isSome(maybeSchedule)) {
      await app.run((ctx) => ctx.scheduler.cancel(maybeSchedule.value.job));
    }
  });
});
