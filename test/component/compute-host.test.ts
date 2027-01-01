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
import { cancelScheduledWhenTestEnds } from "../scheduled";
import { Option, Record, Schema } from "effect";
import {
  COMPUTE_PROVIDER,
  TaskSchema,
  Workflow,
  computeFunctions,
  computeHostLauncherFunctions,
  computeLauncherTables,
  findLatestMachineLaunchUse,
  findLiveLaunch,
  isLiveComputeLaunch,
  machineLaunchUses,
  migrateLegacyVolumeBindings,
  parseComputeFilesystemId,
  prepareCompute,
  requireActiveCompute,
  validComputeInstance,
  workerReportPath,
  workflowHolder,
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

describe("preparing compute", () => {
  interface ComputeFixture {
    readonly mount: string;
    readonly accounts: Readonly<Record<string, unknown>>;
    readonly maybePool: Option.Option<string>;
    readonly prepared: ReadonlyArray<object>;
    readonly bindings: ReadonlyArray<object>;
  }
  const own = { system: "digitalocean", organization: ORGANIZATION, sealed: "secret" };
  const COMPUTE: ComputeFixture = {
    mount: MOUNT,
    accounts: { owned: own },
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
    const app = convexTest(defineSchema({ ...computeLauncherTables, resourceBindings: resourceBindingsTable }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/computeLauncher.ts": () => Promise.resolve({ prepare }),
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
    // An activation schedules the launcher's wake, which would otherwise run a minute later inside another test.
    cancelScheduledWhenTestEnds((handler) => app.run(handler));
    const rows = async (table: "computePreparation" | "resourceBindings" | "computeSchedules") =>
      await app.run(async ({ db }) => await db.query(table).withIndex("by_creation_time").take(256));
    return {
      app,
      calls,
      prepareFn: prepare,
      rows,
      prepare: (args: object = {}): Promise<unknown> =>
        app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization: ORGANIZATION, ...args }),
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

  test("refuses a deploy for another organization before touching anything, and a filesystem to provision", async () => {
    const server = await start(COMPUTE);
    await expect(server.prepare({ organization: "other-org" })).rejects.toThrow("Compute deployment belongs to another organization");
    // 7.0.0 provisions no filesystem: the deploy binds existing shares, and a person or job makes one through the connector API.
    await expect(server.prepare({ provision: [{ connection: `${MOUNT}:owned`, instance: INSTANCE }] })).rejects.toThrow("Validator error");
    expect(server.calls).toEqual([]);
    expect(await server.rows("computePreparation")).toEqual([]);
  });

  test("clears workerScopedPool when prepared without a pool scope", async () => {
    const server = await start({ ...COMPUTE, maybePool: Option.none(), prepared: [{ workerScopedPool: POOL, active: true }] });
    await server.prepare();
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

  test("prepareCompute is an internal admin-only function", async () => {
    const { prepareFn } = await start(COMPUTE);
    expect(isInternal(prepareFn)).toBe(true);
  });
});

describe("computeFunctions", () => {
  test("fails construction when the compute connector component is not installed", () => {
    expect(() => computeFunctions({ mount: MOUNT, system: "digitalocean", components: {}, launcherModule: "computeLauncher" })).toThrow("has no component");
  });

  test("exposes only the route a worker reports on: no worker, filesystem, volume or grant function, and no CI route", () => {
    const functions = computeFunctions({ mount: MOUNT, system: "digitalocean", components: componentsGeneric(), launcherModule: "computeLauncher" });
    expect(Object.keys(functions).sort()).toEqual(["workerReport", "workerReportPath"]);
  });

  test("workerReport enforces payload size and schema decoding, and passes a legacy machine's report to its connector, answering only 204 or 403", async () => {
    // A machine the connector started through its bound operations names its connector tag, which holds no `/`.
    const LEGACY_TAG = `jive-worker-${"a".repeat(24)}`;
    const components: Record<string, object> = componentsGeneric();
    const accepted: Array<unknown> = [];
    const makeHttp = (answer: object) => {
      const compute = computeFunctions({ mount: MOUNT, system: "digitalocean", components, launcherModule: "computeLauncher" });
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
          body: JSON.stringify({ worker: LEGACY_TAG, secret: "s", exitCode: jsonNull, timedOut: true, outputBase64: "" }),
        })
      ).status,
    ).toBe(204);
    expect(accepted).toEqual([{ worker: LEGACY_TAG, secret: "s", ...nulls("exitCode"), timedOut: true, outputBase64: "" }]);

    const rejected = makeHttp({ status: "refused" });
    expect(
      (
        await rejected.app.fetch(rejected.path, {
          method: "POST",
          body: JSON.stringify({ worker: LEGACY_TAG, secret: "wrong", exitCode: 0, timedOut: false, outputBase64: "" }),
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
      connector: { contract: "bound" } as const,
      workflows: [buildWorkflow],
      components,
      connectors: { organization: ORGANIZATION, installed: [{ mount: MOUNT }] },
      resources: {
        requirementsFor: async () => [],
        findBoundFor: async () => Option.none(),
        findAvailableModel: async () => Option.none(),
        modelChoiceAvailable: async () => false,
        findConnectionsOfAccount: async () => [],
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

  test("gates starts on computePreparation activation and starts a machine only on its step's current binding, as its workflow's", async () => {
    const components: Record<string, object> = componentsGeneric();
    const created: Array<unknown> = [];
    let requirementReads = 0;
    const bound = {
      workerConnection: `${MOUNT}:owned`,
    };
    /** The filesystem as the deploy binds it, with its share's immutable ID. */
    const data = { provider: "compute", type: "filesystem", instance: INSTANCE, immutableId: "share-1" };
    const launcher = computeHostLauncherFunctions({
      organization: ORGANIZATION,
      module: "computeLauncher",
      mount: MOUNT,
      workerModule: "workers",
      maybeWorkerScopedPool: Option.some(POOL),
      connector: { contract: "bound" } as const,
      workflows: [buildWorkflow],
      components,
      connectors: { organization: ORGANIZATION, installed: [{ mount: MOUNT }] },
      resources: {
        requirementsFor: async () => {
          requirementReads++;
          return [
            { name: "machines", status: "bound", binding: { provider: "compute", type: "worker", connection: bound.workerConnection, instance: POOL } },
            { name: "data", status: "bound", binding: { ...data, connection: `${MOUNT}:owned` } },
          ];
        },
        findBoundFor: async (_ctx: GenericMutationCtx<GenericDataModel>, { step }) =>
          step === "compile"
            ? Option.some({
                machines: { provider: "compute", type: "worker", connection: bound.workerConnection, instance: POOL },
                data: { ...data, connection: `${MOUNT}:owned` },
              })
            : Option.none(),
        findAvailableModel: async () => Option.none(),
        modelChoiceAvailable: async () => false,
        findConnectionsOfAccount: async () => [],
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
    // A binding to another mount's connection starts no machine.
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
      organization: ORGANIZATION,
      id: POOL,
      owner: "workflow:build",
      spec: { filesystems: [{ filesystem: INSTANCE, path: "/data", readOnly: true, immutableId: "share-1" }] },
    });
    expect(nth(created, 0)).not.toHaveProperty("caller");
    // Cancel recurring wake so convexTest ends cleanly.
    const maybeSchedule = await app.run(async (ctx) => Option.fromNullOr(await ctx.db.query("computeSchedules").withIndex("by_creation_time").unique()));
    if (Option.isSome(maybeSchedule)) {
      await app.run((ctx) => ctx.scheduler.cancel(maybeSchedule.value.job));
    }
  });
});
