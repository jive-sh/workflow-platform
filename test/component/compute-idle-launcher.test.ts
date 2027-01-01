import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { workflowOf } from "../components";
import { activateComputeScheduler, computeLauncherFunctions, computeLauncherTables, type KeepWarm, TaskSchema, Workflow } from "../../src";
import type { Requirement } from "../../src/compute/bindings";
import { graphHashOf } from "../../src/registration-summary";
import { providerMachineValidator } from "../../src/compute/machine";
import schema from "../../component/schema";
import { found, nth } from "../present";
import { modules } from "./modules";
import { cancelScheduledWhenTestEnds } from "../scheduled";

/**
 * What the launcher's wake claims on a server with nothing to do, and on one where something comes to do: each minute it
 * claims only a workflow with a machine starting or running, or a task waiting for one of its machine steps, and every
 * five minutes the one that keeps a machine warm with no task waiting (`keepWarm: always`).
 */

const pool = "jive-compute-test";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const machine = {
  image: "fixture/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [],
} as const;

const definitionOf = (input: { readonly name: string; readonly keepWarm: KeepWarm; readonly cpu: number; readonly onMachine: boolean }) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    keepWarm: input.keepWarm,
    name: input.name,
    maybePackage: Option.some({ name: input.name, version: "1.0.0" }),
    task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
    endStates: ["done"],
    budgets: { cpu: input.cpu, agents: 0 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      render: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: input.onMachine ? Option.some(machine) : Option.none(),
        access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "render" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "render", endState: "done" }, to: { end: "done" } },
    ],
  });

/** A machine that is removed once nothing waits for it. */
const reports = definitionOf({ name: "reports", keepWarm: { kind: "never" }, cpu: 3, onMachine: true });
/** A machine kept at all times, whose budget is 0 until its organization raises it, as computeAlwaysCheck's is. */
const kept = definitionOf({ name: "kept", keepWarm: { kind: "always" }, cpu: 0, onMachine: true });
/** No step on a machine: the launcher has nothing to do with it. */
const notes = definitionOf({ name: "notes", keepWarm: { kind: "never" }, cpu: 1, onMachine: false });

const createdSpec = v.object({
  ...providerMachineValidator.fields,
  timeoutSeconds: v.optional(v.number()),
  name: v.string(),
  pool: v.string(),
  environment: v.record(v.string(), v.string()),
});

// A wake at a multiple of five minutes after the previous one is the one that claims `kept`.
const START = Date.UTC(2026, 11, 31);
beforeEach(() => {
  process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud";
  setSystemTime(new Date(START));
});
afterEach(() => {
  delete process.env["CONVEX_CLOUD_URL"];
  setSystemTime();
});

const Claimed = Schema.Struct({ workflow: Schema.String });
/** What the organization bound `machines` to, when it bound it. */
const binding = { provider: "compute", type: "worker", connection: "computeDigitalOcean:fixture", instance: pool };

const fixture = async () => {
  const components: Record<string, object> = componentsGeneric();
  const control = { bound: true, active: true, permitted: true, failingClaims: 0, connector: "running", refusing: false };
  /** What the launcher did: each claim by workflow, each read of the bindings and of a step's permission, each machine. */
  const counts = { claims: new Array<string>(), requirements: 0, capabilities: 0 };
  const created: Array<string> = [];
  const removed: Array<string> = [];
  const launcher = computeLauncherFunctions({
    module: "launcher",
    organization: "org",
    mount: "computeDigitalOcean",
    workerModule: "workers",
    workflows: [reports, kept, notes],
    components,
    maybeWorkerScopedPool: Option.some(pool),
    connector: { contract: "bound" },
    resources: {
      requirementsFor: async (): Promise<ReadonlyArray<Requirement>> => {
        counts.requirements++;
        if (!control.active) throw new Error("Compute deployment is not active");
        if (!control.bound) return [{ name: "machines", status: "unbound", reason: "the organization bound it to nothing" }];
        return [{ name: "machines", status: "bound", binding }];
      },
      findAvailableModel: async () => Option.none(),
      modelChoiceAvailable: async () => false,
      findConnectionsOfAccount: async () => [],
      mayRunMachine: async () => {
        counts.capabilities++;
        return control.permitted;
      },
    },
    readSpendingLimit: async () => ({ holds: false }),
    findOrganizationSiteUrl: () => Option.some("https://fixture.convex.site"),
    getWorkerSessionToken: async () => "jive_org_machine",
  });
  const realClaim = makeFunctionReference<"mutation", Record<string, unknown>, unknown>("launcher:realClaim");
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => ({
      ...launcher,
      realClaim: launcher.claim,
      // Every claim, the launcher's own calls included, is counted here; one a test asks to fail, fails.
      claim: mutationGeneric({
        args: v.any(),
        handler: (ctx, args: Record<string, unknown>) => {
          counts.claims.push(Schema.decodeUnknownSync(Claimed)(args).workflow);
          if (control.failingClaims > 0) {
            control.failingClaims--;
            throw new Error("fixture claim unavailable");
          }
          return ctx.runMutation(realClaim, args);
        },
      }),
    }),
  });
  cancelScheduledWhenTestEnds((handler) => t.run(handler));
  for (const { name, graph } of [reports, kept]) {
    t.registerComponent(name, schema, modules);
    await t.mutation(workflowOf(components, name).workflows.register, { graph, package: { name, version: "1.0.0" } });
  }
  const bound = { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string() };
  const lookup = { ...bound, worker: v.string() };
  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./workers.ts": async () => ({
      createBound: actionGeneric({
        args: { ...bound, spec: createdSpec },
        handler: (_, args) => {
          created.push(`${args.id}/${args.spec.name}`);
          return { status: "ready", resource: { state: "starting", id: `${args.id}/${args.spec.name}`, pool: args.id } };
        },
      }),
      getBound: actionGeneric({
        args: lookup,
        handler: (_, args) =>
          control.refusing
            ? { status: "refused", reason: "the connection was ended" }
            : { status: "found", resource: { id: args.worker, pool: args.id, state: control.connector, output: "" } },
      }),
      removeBound: actionGeneric({
        args: lookup,
        handler: (_, args) => {
          removed.push(args.worker);
          return { status: "removed" };
        },
      }),
    }),
  });
  await t.run((ctx) => activateComputeScheduler(ctx, { module: "launcher" }));
  const wake = makeFunctionReference<"mutation", { generation: string }>("launcher:wake");
  const schedule = () => t.run((ctx) => found(ctx.db.query("computeSchedules").withIndex("by_creation_time").unique()));
  let now = START;
  const component = (name: string) => workflowOf(components, name);
  const rows = () => t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(64));
  return {
    t,
    control,
    counts,
    created,
    removed,
    rows,
    row: async () => nth(await rows(), 0),
    schedule,
    now: () => now,
    /** The next minute's wake, delivered through the real scheduler, and everything it schedules. */
    minute: async () => {
      now += MINUTE;
      setSystemTime(new Date(now));
      await t.run(async (ctx) => {
        const current = await found(ctx.db.query("computeSchedules").withIndex("by_creation_time").unique());
        await ctx.scheduler.cancel(current.job);
        await ctx.db.patch(current._id, { job: await ctx.scheduler.runAfter(0, wake, { generation: current.generation }) });
      });
      await t.finishAllScheduledFunctions(() => {});
    },
    enqueue: (workflow: string) => t.mutation(component(workflow).tasks.create, { workflow, event: "arrive", fields: { group: "a" } }),
    setBudget: (workflow: string, cpu: number) => t.mutation(component(workflow).workflows.setBudgets, { workflow, budgets: { cpu, agents: 0 } }),
    setPaused: (workflow: string, paused: boolean) => t.mutation(component(workflow).workflows.setPaused, { workflow, paused }),
    /** Takes and finishes the task a machine of `workflow` waits for, as its worker would. */
    work: async (workflow: string, worker: string) => {
      const steps = [{ workflow, step: "render" }];
      const taken = await found(t.mutation(component(workflow).worker.take, { worker: `compute:${worker}`, steps, leaseMs: MINUTE }));
      await t.mutation(component(workflow).worker.complete, { run: taken.run, workflow, endState: "done" });
    },
    registrationSummary: (workflow: string) => t.query(component(workflow).workflows.registrationSummary, { workflow }),
    launches: async () => {
      const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(8192));
      return jobs.filter(({ name }) => name === "launcher:launch");
    },
  };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Runs the next wakes until `done` holds, and answers how many it took; fails after `most`. */
const minutesUntil = async (f: Fixture, done: () => boolean, most: number) => {
  for (let minutes = 1; minutes <= most; minutes++) {
    await f.minute();
    if (done()) return minutes;
  }
  throw new Error(`still waiting after ${most} wakes`);
};

describe("an idle server", () => {
  test("claims over a day only the workflow kept warm, once every five minutes, each claim reading only its registration summary", async () => {
    const f = await fixture();
    for (let minute = 0; minute < DAY / MINUTE; minute++) await f.minute();
    // Before, every wake claimed `reports` and `kept`: 2,880 claims a day, each reading the bindings, the permissions,
    // up to 64 ended launches and the workflow twice. Now `kept`'s budget of 0 ends each of its claims at its registration
    // summary, before its graph is read: the summary is of the graph this server installs.
    expect(f.counts.claims.filter((name) => name === "kept")).toHaveLength(DAY / (5 * MINUTE));
    expect(f.counts.claims.filter((name) => name !== "kept")).toEqual([]);
    expect({ requirements: f.counts.requirements, capabilities: f.counts.capabilities }).toEqual({ requirements: 0, capabilities: 0 });
    expect(await f.launches()).toHaveLength(DAY / (5 * MINUTE));
    expect({ created: f.created, launches: await f.rows() }).toEqual({ created: [], launches: [] });
    // What the day read: the wake's own schedule row on every wake, and `kept`'s registration summary on each of its
    // claims. Every other read (the live launches, the machine steps' queues) is an index range that finds nothing.
    const scheduleBytes = JSON.stringify(await f.schedule()).length;
    const summary = await found(f.registrationSummary("kept"));
    expect(summary.graphHash).toBe(graphHashOf(kept.graph));
    const summaryBytes = JSON.stringify(summary).length;
    expect((DAY / MINUTE) * scheduleBytes + (DAY / (5 * MINUTE)) * summaryBytes).toBeLessThan(1_000_000);
  }, 300_000);

  test("never claims a workflow with no step on a machine, nor one whose machines aren't bound, even with a task waiting", async () => {
    const f = await fixture();
    f.control.bound = false;
    await f.enqueue("reports");
    for (let minute = 0; minute < 4; minute++) await f.minute();
    expect(f.counts.claims).toEqual([]);
    expect(f.counts.requirements).toBe(4);
    expect(f.created).toEqual([]);
  });
});

describe("a task on an idle server", () => {
  test("gets its machine on the next wake, as before, and the claims stop once the machine is removed", async () => {
    const f = await fixture();
    await f.minute();
    await f.enqueue("reports");
    await f.minute();
    expect(f.created).toHaveLength(1);
    await f.minute();
    const row = await f.row();
    expect(row.state).toBe("running");
    await f.work("reports", row.worker);
    await f.minute();
    expect(f.removed).toEqual([row.worker]);
    expect((await f.row()).state).toBe("ended");
    const before = f.counts.claims.filter((name) => name === "reports").length;
    // From here on only `kept`'s check every five minutes claims anything.
    for (let minute = 0; minute < 4; minute++) await f.minute();
    expect(f.counts.claims.filter((name) => name === "reports")).toHaveLength(before);
  });

  test("waits one wake when the turn that should start its machine fails", async () => {
    const f = await fixture();
    await f.enqueue("reports");
    // The claim and its refresh both fail.
    f.control.failingClaims = 2;
    await f.minute();
    expect(f.created).toEqual([]);
    await f.minute();
    expect(f.created).toHaveLength(1);
  });

  test("gets no machine while its deploy says compute starts are off, and gets one on the wake after they are on", async () => {
    const f = await fixture();
    f.control.active = false;
    await f.enqueue("reports");
    await f.minute();
    await f.minute();
    expect(f.created).toEqual([]);
    expect(f.counts.claims.filter((name) => name === "reports").length).toBeGreaterThan(0);
    f.control.active = true;
    await f.minute();
    expect(f.created).toHaveLength(1);
  });
});

describe("a workflow that keeps one machine warm", () => {
  test("starts it within five minutes of its budget being raised, keeps it, and removes it once paused", async () => {
    const f = await fixture();
    await f.minute();
    await f.setBudget("kept", 1);
    // The fifth wake is the first at a multiple of five minutes: four wakes after this one.
    expect(await minutesUntil(f, () => f.created.length === 1, 5)).toBe(4);
    for (let minute = 0; minute < 10; minute++) await f.minute();
    const row = await f.row();
    expect({ created: f.created.length, removed: f.removed, state: row.state }).toEqual({ created: 1, removed: [], state: "running" });
    // A claim every wake while it is there: its machine is refreshed, read and kept.
    expect(f.counts.claims.filter((name) => name === "kept").length).toBeGreaterThanOrEqual(10);
    await f.setPaused("kept", true);
    await f.minute();
    expect(f.removed).toEqual([row.worker]);
    expect((await f.row()).state).toBe("ended");
  });

  test("starts none while its budget is 0", async () => {
    const f = await fixture();
    for (let minute = 0; minute < 15; minute++) await f.minute();
    expect(f.counts.claims).toEqual(["kept", "kept", "kept"]);
    expect(f.created).toEqual([]);
  });
});

describe("a machine whose launch went wrong", () => {
  test("is removed on the next wake once its connector says it failed", async () => {
    const f = await fixture();
    await f.enqueue("reports");
    await f.minute();
    await f.minute();
    const row = await f.row();
    f.control.connector = "failed";
    await f.minute();
    expect(f.removed).toEqual([row.worker]);
    expect(await f.row()).toMatchObject({ state: "ended", result: "failed" });
  });

  test("is removed on the next wake once the organization no longer lets its step run, as nothing but its own row decides", async () => {
    const f = await fixture();
    await f.enqueue("reports");
    await f.minute();
    await f.minute();
    const row = await f.row();
    f.control.permitted = false;
    await f.minute();
    expect(f.removed).toEqual([row.worker]);
    expect(await f.row()).toMatchObject({ state: "ended", result: "removed" });
    expect(f.created).toHaveLength(1);
  });

  test("whose removal can't be confirmed is still ended at its deadline, and no other machine starts in its place", async () => {
    const f = await fixture();
    await f.enqueue("reports");
    await f.minute();
    await f.minute();
    const row = await f.row();
    // The connector refuses it, as for a connection that was ended, and the organization lets no machine of the step run.
    f.control.refusing = true;
    f.control.permitted = false;
    await f.minute();
    expect(await f.row()).toMatchObject({ draining: true, cleanupUnconfirmed: true });
    await minutesUntil(f, () => f.now() >= row.deadline, 11);
    await f.minute();
    expect(await f.row()).toMatchObject({ state: "ended", result: "expired with connector cleanup unconfirmed" });
    // The task still waits, so each wake claims `reports`, and the organization still grants its machines nothing.
    expect(f.created).toHaveLength(1);
  });
});

/** The wakes of a fixture's backend that are still to run. */
const pendingWakes = (f: Fixture) =>
  f.t.run(async (ctx) => {
    const jobs = await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(16_384);
    return jobs.filter((job) => job.name === "launcher:wake" && job.state.kind === "pending").map((job) => job._id);
  });

// Each wake schedules the next on a timer convex-test starts with the real `setTimeout`, which nothing ends. One a test left
// pending ran a minute later inside another test file, where it moved the names test/wire/launcher.test.ts counts.
describe("a fixture's recurring wake", () => {
  let maybeLeft = Option.none<Fixture>();
  test("is pending while its test runs", async () => {
    const f = await fixture();
    await f.minute();
    maybeLeft = Option.some(f);
    expect(await pendingWakes(f)).toHaveLength(1);
  });
  test("is cancelled once that test has ended, so no wake of it runs in another test", async () => {
    expect(await pendingWakes(Option.getOrThrow(maybeLeft))).toEqual([]);
  });
});
