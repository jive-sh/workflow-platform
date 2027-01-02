import { setSystemTime } from "bun:test";
import { actionGeneric, componentsGeneric, createFunctionHandle, defineSchema, httpActionGeneric, httpRouter, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { connectorOf, workflowOf } from "../components";
import { activateComputeScheduler, computeFunctions, computeLauncherFunctions, computeLauncherTables, findLatestMachineLaunchUse } from "../../src";
import type { Requirement } from "../../src/compute/bindings";
import schema from "../../component/schema";
import { found, nth } from "../present";
import { modules } from "./modules";
import { cancelScheduledWhenTestEnds } from "../scheduled";
import { counted, countedStorage, type Count, type Files } from "./machine-runs-counting";
import { failingReport } from "./machine-runs-faults";
import { type Call, standInWorkers } from "./machine-runs-stand-in";
import { legacyLaunch } from "./machine-runs-legacy";
import { binding, type CloudMachine, type MachineReport, MINUTE, ORGANIZATION, pool, reports, type Stand, START } from "./machine-runs-setup";

/**
 * A launcher whose organization says its compute connector has the stateless machine contract (8.0.0), against a stand-in
 * connector that keeps nothing of a machine but what its cloud shows: each machine's life and every failure the
 * DigitalOcean connector handled before, now handled by the launch row, and the launch rows each of them reads and writes.
 */
export const fixture = async () => {
  const components: Record<string, object> = componentsGeneric();
  const cloud = new Map<string, CloudMachine>();
  const stand: Stand = { create: "made", destroyLeaves: 0, failing: new Set<string>(), failReport: false, others: [] };
  /** Every file the report route stored and deleted. */
  const files: Files = { stored: 0, deleted: 0 };
  /** What each machine was given to report with, as only the machine holds it. */
  const given = new Map<string, { readonly url: string; readonly secret: string }>();
  const calls: Array<Call> = [];
  const count: Count = { reads: 0, writes: 0 };
  /** What the launcher asked the organization for, to remove a machine through another connection. */
  const accountsAsked: Array<{ readonly account: string; readonly pool: string }> = [];
  const launcher = computeLauncherFunctions({
    module: "launcher",
    organization: ORGANIZATION,
    mount: "computeDigitalOcean",
    workerModule: "workers",
    workflows: [reports],
    components,
    maybeWorkerScopedPool: Option.some(pool),
    connector: { contract: "machine", system: "digitalocean" },
    resources: {
      requirementsFor: async (): Promise<ReadonlyArray<Requirement>> => [{ name: "machines", status: "bound", binding }],
      findAvailableModel: async () => Option.none(),
      modelChoiceAvailable: async () => false,
      findConnectionsOfAccount: async (_ctx, asked) => {
        accountsAsked.push(asked);
        return stand.others;
      },
      mayRunMachine: async () => true,
    },
    readSpendingLimit: async () => ({ holds: false }),
    findOrganizationSiteUrl: () => Option.some("https://fixture.convex.site"),
    getWorkerSessionToken: async () => "jive_org_machine",
  });
  const route = computeFunctions({ mount: "computeDigitalOcean", system: "digitalocean", components, launcherModule: "launcher" });
  const router = httpRouter();
  const routeHandler: unknown = Reflect.get(route.workerReport, "_handler");
  // The route as the organization serves it, with its storage counted.
  const reportRoute = httpActionGeneric(async (ctx, request): Promise<Response> => {
    if (typeof routeHandler !== "function") throw new Error("the report route has no handler");
    return await Reflect.apply(routeHandler, route.workerReport, [{ ...ctx, storage: countedStorage(ctx.storage, files) }, request]);
  });
  router.route({ path: route.workerReportPath, method: "POST", handler: reportRoute });
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => failingReport(counted(launcher, count), () => stand.failReport),
    "./http.ts": async () => ({ default: router }),
  });
  cancelScheduledWhenTestEnds((handler) => t.run(handler));
  t.registerComponent("reports", schema, modules);
  const component = workflowOf(components, "reports");
  await t.mutation(component.workflows.register, { graph: reports.graph, package: { name: "reports", version: "1.0.0" } });
  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./workers.ts": async () => standInWorkers({ cloud, stand, given, calls }),
    "./reports.ts": async () => ({ report: actionGeneric(() => ({ status: "refused" })) }),
  });
  await t.run((ctx) => activateComputeScheduler(ctx, { module: "launcher" }));
  const wake = makeFunctionReference<"mutation", { generation: string }>("launcher:wake");
  let now = START;
  const rows = () => t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(64));
  const row = async () => nth(await rows(), 0);
  const moveTo = (at: number) => {
    now = at;
    setSystemTime(new Date(now));
  };
  /** The next minute's wake, delivered through the real scheduler, and everything it schedules. */
  const minute = async () => {
    moveTo(now + MINUTE);
    await t.run(async (ctx) => {
      const current = await found(ctx.db.query("computeSchedules").withIndex("by_creation_time").unique());
      await ctx.scheduler.cancel(current.job);
      await ctx.db.patch(current._id, { job: await ctx.scheduler.runAfter(0, wake, { generation: current.generation }) });
    });
    await t.finishAllScheduledFunctions(() => {});
  };
  /** What a machine posts once its container exits, with what it was given, or with what a test puts in its place. */
  const report = async (input: MachineReport) => {
    const maybeGiven = Option.map(Option.fromUndefinedOr(given.get(input.worker)), (one) => one.secret);
    const maybeSecret = Option.orElse(input.secret, () => maybeGiven);
    const secret = Option.getOrElse(maybeSecret, () => "none");
    const body = { worker: input.worker, secret, exitCode: input.exitCode, timedOut: input.timedOut, outputBase64: btoa(input.output) };
    const answer = await t.fetch(route.workerReportPath, { method: "POST", body: JSON.stringify(body) });
    await t.finishAllScheduledFunctions(() => {});
    return answer.status;
  };
  /** The launch rows every launcher function read and wrote from here on. */
  const counting = () => {
    count.reads = 0;
    count.writes = 0;
    return () => ({ reads: count.reads, writes: count.writes });
  };
  return {
    t,
    cloud,
    stand,
    given,
    calls,
    fileCalls: files,
    accountsAsked,
    rows,
    row,
    minute,
    report,
    counting,
    moveTo,
    now: () => now,
    enqueue: () => t.mutation(component.tasks.create, { workflow: "reports", event: "arrive", fields: { group: "a" } }),
    /** Takes and finishes the task the machine waits for, as its worker would. */
    work: async (worker: string) => {
      const steps = [{ workflow: "reports", step: "render" }];
      const taken = await found(t.mutation(component.worker.take, { worker: `compute:${worker}`, steps, leaseMs: MINUTE }));
      await t.mutation(component.worker.complete, { run: taken.run, workflow: "reports", endState: "done" });
    },
    /** The organization's view of the workflow's failed machines, as a member reads it. */
    failure: () => t.run((ctx) => findLatestMachineLaunchUse(ctx.db, { workflow: "reports", resource: "machines" })),
    files: () => t.run(async (ctx) => (await ctx.db.system.query("_storage").withIndex("by_creation_time").take(64)).length),
    /** A launch the bound contract started before 8.0.0, as 7.2.0 wrote it, with its machine running. */
    legacy: async () => {
      const { workers } = connectorOf(components, "computeDigitalOcean");
      const getBound = await t.run(async () => await createFunctionHandle(workers.getBound));
      const removeBound = await t.run(async () => await createFunctionHandle(workers.removeBound));
      await t.run((ctx) => ctx.db.insert("computeLaunches", legacyLaunch({ getBound, removeBound })));
    },
  };
};
