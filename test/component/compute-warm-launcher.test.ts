import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { type Infer, v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { connectorOf, workflowOf } from "../components";
import {
  computeLauncherFunctions,
  computeLauncherTables,
  computeTakeAllowed,
  type KeepWarm,
  type Launch,
  TaskSchema,
  WARM_SESSION_EXTENSION_MS,
  Workflow,
} from "../../src";
import type { AnyWorkflow } from "../../src/definition/workflow";
import { providerMachineValidator } from "../../src/compute/machine";
import { HELD_STEP_RETRY_MS } from "../../src/compute/start-failures";
import schema from "../../component/schema";
import { RenewAnswer } from "../../worker/compute-worker";
import { WaitingAnswer } from "../../worker/warm-machine";
import { nth } from "../present";
import { modules } from "./modules";

/**
 * What the launcher does for a workflow that keeps its machines warm: what it asks the connector for, the session it
 * renews, the live answer a waiting machine watches, the take check, and removal.
 */

const workflow = "reports";
const pool = "jive-compute-test";
const TIMEOUT_SECONDS = 600;
const machine = {
  image: "fixture/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: TIMEOUT_SECONDS,
  network: { kind: "internet" },
  filesystems: [],
} as const;

const definitionOf = (keepWarm: KeepWarm, most = 1) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    keepWarm,
    name: workflow,
    maybePackage: Option.some({ name: "reports", version: "1.0.0" }),
    task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
    endStates: ["done"],
    budgets: { cpu: 3, agents: 0 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      render: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: Option.some({ ...machine, most }),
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

/** The machine a connector is asked for: a warm machine's has no timeout. */
const createdSpec = v.object({
  ...providerMachineValidator.fields,
  timeoutSeconds: v.optional(v.number()),
  name: v.string(),
  pool: v.string(),
  environment: v.record(v.string(), v.string()),
});

/** The organization's session for a launch: the same token for the same worker, workflow and deadline, as the organization's is. */
const tokenOf = ({ worker, workflow: name, expiresAt }: { readonly worker: string; readonly workflow: string; readonly expiresAt: number }) =>
  `jive_org_compute.${name}.${worker}.${expiresAt}`;

const START = Date.UTC(2026, 11, 30, 12);
const maybeAddressBefore = Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]);
beforeEach(() => {
  process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud";
  setSystemTime(new Date(START));
});
afterEach(() => {
  if (Option.isSome(maybeAddressBefore)) process.env["CONVEX_CLOUD_URL"] = maybeAddressBefore.value;
  else delete process.env["CONVEX_CLOUD_URL"];
  setSystemTime();
});

const fixture = async (keepWarm: KeepWarm) => {
  const components: Record<string, object> = componentsGeneric();
  const component = workflowOf(components, workflow);
  const control: { pool: string; permitted: boolean; beforeCreate: () => Promise<void> } = { pool, permitted: true, beforeCreate: async () => {} };
  const created: Array<Infer<typeof createdSpec>> = [];
  const removed: Array<string> = [];
  const state = { connector: "running" };
  const launcherOf = (workflows: ReadonlyArray<AnyWorkflow>) =>
    computeLauncherFunctions({
      module: "launcher",
      organization: "org",
      mount: "computeDigitalOcean",
      workerModule: "workers",
      workflows,
      components,
      maybeWorkerScopedPool: Option.some(pool),
      resources: {
        requirementsFor: async () => [
          {
            name: "machines",
            status: "bound",
            binding: { provider: "compute", type: "worker", connection: "computeDigitalOcean:fixture", instance: control.pool },
          },
        ],
        findAvailableModel: async () => Option.none(),
        modelChoiceAvailable: async () => false,
        findWorkerCapability: async (_, request) =>
          control.permitted && request.binding.instance === pool
            ? Option.some({ caller: { organization: "org", holder: "installed-reports" }, workers: connectorOf(components, "computeDigitalOcean").workers })
            : Option.none(),
      },
      readSpendingLimit: async () => ({ holds: false }),
      findOrganizationSiteUrl: () => Option.some("https://fixture.convex.site"),
      getWorkerSessionToken: async (launch) => {
        await control.beforeCreate();
        return tokenOf(launch);
      },
    });
  let definition = definitionOf(keepWarm);
  let launcher = launcherOf([definition]);
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => launcher,
  });
  t.registerComponent(workflow, schema, modules);
  const lookup = { caller: v.object({ organization: v.string(), holder: v.string() }), connection: v.string(), id: v.string(), worker: v.string() };
  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./workers.ts": async () => ({
      createBound: actionGeneric({
        args: { caller: lookup.caller, connection: v.string(), id: v.string(), spec: createdSpec },
        handler: (_, args) => {
          created.push(args.spec);
          return { status: "ready", resource: { state: "starting", id: `${args.id}/${args.spec.name}`, pool: args.id } };
        },
      }),
      getBound: actionGeneric({
        args: lookup,
        handler: (_, args) => ({ status: "found", resource: { id: args.worker, pool: args.id, state: state.connector, output: "" } }),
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
  const register = () => t.mutation(component.workflows.register, { graph: definition.graph, package: { name: "reports", version: "1.0.0" } });
  await register();
  const rows = () => t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(64));
  const renew = makeFunctionReference<"mutation", { worker: string; sessionToken: string }, unknown>("launcher:renew");
  const waiting = makeFunctionReference<"query", { worker: string; sessionToken: string }, unknown>("launcher:waiting");
  return {
    t,
    component,
    control,
    created,
    removed,
    state,
    rows,
    row: async () => nth(await rows(), 0),
    turn: async () => {
      await t.action(makeFunctionReference<"action", Record<string, never>>("launcher:launch"), {});
      await t.finishAllScheduledFunctions(() => {});
    },
    enqueue: () => t.mutation(component.tasks.create, { workflow, event: "arrive", fields: { group: "a" } }),
    /** The session the launcher gave a launch for its current deadline. */
    sessionOf: (row: Launch) => tokenOf({ worker: row.worker, workflow, expiresAt: row.deadline }),
    renew: async (worker: string, sessionToken: string) => Schema.decodeUnknownSync(RenewAnswer)(await t.mutation(renew, { worker, sessionToken })),
    waiting: async (worker: string, sessionToken: string) => Schema.decodeUnknownSync(WaitingAnswer)(await t.query(waiting, { worker, sessionToken })),
    take: (row: Launch) =>
      t.run(async (ctx) =>
        computeTakeAllowed({
          db: ctx.db,
          device: `compute:${row.worker}`,
          steps: [{ workflow, step: "render" }],
          maybeWorkerScopedPool: Option.some(pool),
          definition,
          maybeRegistered: Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow })),
          requirements: [
            {
              name: "machines",
              status: "bound",
              binding: { provider: "compute", type: "worker", connection: "computeDigitalOcean:fixture", instance: control.pool },
            },
          ],
        }),
      ),
    /** Installs the workflow again with another setting, as a new release of its package would. */
    changeSetting: async (keepWarm: KeepWarm) => {
      definition = definitionOf(keepWarm);
      launcher = launcherOf([definition]);
      await register();
    },
    uninstall: () => {
      launcher = launcherOf([]);
    },
  };
};

describe("a warm machine's launch", () => {
  test("asks the connector for a machine with no timeout, and gives it the launcher's module and its session's end", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    expect(row.deadline - row.startedAt).toBe(TIMEOUT_SECONDS * 1000 + WARM_SESSION_EXTENSION_MS);
    const spec = nth(f.created, 0);
    expect(spec).not.toHaveProperty("timeoutSeconds");
    expect(spec.environment).toMatchObject({
      JIVE_LAUNCHER_MODULE: "launcher",
      JIVE_SESSION_EXPIRES_AT: String(row.deadline),
      JIVE_ORG_SESSION_TOKEN: f.sessionOf(row),
      JIVE_COMPUTE_STEP: "render",
    });
  });

  test("a workflow that keeps no machine warm launches exactly as before: a timeout, its deadline, and no warm settings", async () => {
    const f = await fixture({ kind: "never" });
    await f.enqueue();
    await f.turn();
    const row = await f.row();
    expect(row.deadline - row.startedAt).toBe(TIMEOUT_SECONDS * 1000);
    const spec = nth(f.created, 0);
    expect(Option.fromUndefinedOr(spec.timeoutSeconds)).toEqual(Option.some(TIMEOUT_SECONDS));
    expect(Object.keys(spec.environment).filter((name) => name === "JIVE_LAUNCHER_MODULE" || name === "JIVE_SESSION_EXPIRES_AT")).toEqual([]);
  });

  test("an idle machine stays after its task, where one that keeps none warm is removed", async () => {
    const f = await fixture({ kind: "idle", seconds: 120 });
    await f.enqueue();
    await f.turn();
    const row = await f.row();
    const taken = Option.getOrThrow(
      Option.fromNullOr(
        await f.t.mutation(f.component.worker.take, { worker: `compute:${row.worker}`, steps: [{ workflow, step: "render" }], leaseMs: 60_000 }),
      ),
    );
    await f.t.mutation(f.component.worker.complete, { run: taken.run, workflow, endState: "done" });
    await f.turn();
    await f.turn();
    expect(f.removed).toEqual([]);
    expect((await f.row()).state).not.toBe("ended");
    expect(f.created).toHaveLength(1);
  });
});

describe("a warm machine's session", () => {
  test("is renewed for its own launch and workflow only, moves the launch's deadline, and ends the session it replaces", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const before = await f.row();
    const old = f.sessionOf(before);
    setSystemTime(new Date(START + 60_000));
    const renewed = await f.renew(before.worker, old);
    const after = await f.row();
    expect(renewed).toEqual({ status: "renewed", sessionToken: f.sessionOf(after), expiresAt: after.deadline });
    expect(after.deadline).toBe(START + 60_000 + TIMEOUT_SECONDS * 1000 + WARM_SESSION_EXTENSION_MS);
    expect(Number.isFinite(after.deadline)).toBe(true);
    expect(await f.waiting(before.worker, old)).toEqual({ status: "stop" });
    expect((await f.renew(before.worker, old)).status).toBe("refused");
    expect((await f.waiting(before.worker, f.sessionOf(after))).status).toBe("waiting");
  });

  test("is refused to a session that names another worker, and to one past its deadline", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    expect((await f.renew(`${pool}/another`, f.sessionOf(row))).status).toBe("refused");
    setSystemTime(new Date(row.deadline));
    expect((await f.renew(row.worker, f.sessionOf(row))).status).toBe("refused");
  });

  test("is refused once the launch is draining", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    await f.t.run((ctx) => ctx.db.patch(row._id, { draining: true }));
    expect((await f.renew(row.worker, f.sessionOf(row))).status).toBe("refused");
  });

  test("is refused once its binding changes", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    f.control.pool = "jive-compute-other";
    expect((await f.renew(row.worker, f.sessionOf(row))).status).toBe("refused");
  });

  test("is refused once the workflow's setting changes, and the old machine is drained and removed", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    await f.changeSetting({ kind: "idle", seconds: 60 });
    expect((await f.renew(row.worker, f.sessionOf(row))).status).toBe("refused");
    await f.turn();
    await f.turn();
    expect(f.removed).toEqual([row.worker]);
  });

  test("is refused after the workflow is uninstalled, and its waiting machine is told to stop", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    f.uninstall();
    expect((await f.renew(row.worker, f.sessionOf(row))).status).toBe("refused");
    expect(await f.waiting(row.worker, f.sessionOf(row))).toEqual({ status: "stop" });
  });

  test("lets the machine take a task only while it still covers the step's whole timeoutSeconds", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    expect(await f.take(row)).toBe(true);
    setSystemTime(new Date(row.deadline - TIMEOUT_SECONDS * 1000 + 1));
    expect(await f.take(row)).toBe(false);
    const renewed = await f.renew(row.worker, f.sessionOf(row));
    expect(renewed.status).toBe("renewed");
    expect(await f.take(await f.row())).toBe(true);
  });
});

describe("what a waiting warm machine watches", () => {
  test("shows a task as it arrives, and stop once the launch is drained", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    const session = f.sessionOf(row);
    expect(await f.waiting(row.worker, session)).toEqual({ status: "waiting", paused: false, heads: [], running: 0, limit: 3 });
    await f.enqueue();
    const answer = await f.waiting(row.worker, session);
    expect(answer.status === "waiting" && answer.heads.length).toBe(1);
    await f.t.run((ctx) => ctx.db.patch(row._id, { draining: true }));
    expect(await f.waiting(row.worker, session)).toEqual({ status: "stop" });
  });

  test("tells a session that isn't the launch's nothing but stop", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    expect(await f.waiting(row.worker, "jive_org_guessed")).toEqual({ status: "stop" });
  });
});

describe("removing warm machines", () => {
  test("a machine whose binding changed is drained and told to stop, so it ends itself", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    f.control.pool = "jive-compute-other";
    await f.turn();
    // The connector's machine is no longer this binding's: the launcher can't remove it, and leaves it to end itself.
    expect(Option.fromUndefinedOr((await f.row()).draining)).toEqual(Option.some(true));
    expect(await f.waiting(row.worker, f.sessionOf(await f.row()))).toEqual({ status: "stop" });
  });

  test("a machine past its session's deadline is removed", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    setSystemTime(new Date(row.deadline + 1));
    await f.turn();
    expect(f.removed).toContain(row.worker);
  });

  test("always replaces a machine that ended with a new one, and paused starts none", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    f.state.connector = "succeeded";
    await f.turn();
    f.state.connector = "running";
    await f.turn();
    expect(f.created).toHaveLength(2);
    await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
    f.state.connector = "succeeded";
    await f.turn();
    await f.turn();
    expect(f.created).toHaveLength(2);
  });

  test("always stops starting machines that end before taking a task after three in a row, and tries one an hour after", async () => {
    const f = await fixture({ kind: "always" });
    f.state.connector = "failed";
    for (let turn = 0; turn < 10; turn++) await f.turn();
    expect(f.created).toHaveLength(3);
    setSystemTime(new Date(START + HELD_STEP_RETRY_MS + 1));
    for (let turn = 0; turn < 4; turn++) await f.turn();
    expect(f.created).toHaveLength(4);
  });

  test("a machine started by another platform version is refused a renewal and drained", async () => {
    const f = await fixture({ kind: "always" });
    await f.turn();
    const row = await f.row();
    await f.t.run((ctx) => ctx.db.patch(row._id, { assignment: { ...Option.getOrThrow(Option.fromUndefinedOr(row.assignment)), platformVersion: "6.2.0" } }));
    expect(await f.renew(row.worker, f.sessionOf(row))).toEqual({ status: "refused", reason: "the launch's assignment changed" });
    await f.turn();
    await f.turn();
    expect(f.removed).toEqual([row.worker]);
  });

  test("a reservation is checked again just before the machine is created: one paused in between is never created", async () => {
    const f = await fixture({ kind: "always" });
    f.control.beforeCreate = async () => {
      f.control.beforeCreate = async () => {};
      await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
    };
    await f.turn();
    expect(f.created).toEqual([]);
    expect(Option.fromUndefinedOr((await f.row()).result)).toEqual(Option.some("not started: assignment unavailable"));
  });
});
