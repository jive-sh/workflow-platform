import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  componentsGeneric,
  createFunctionHandle,
  defineSchema,
  makeFunctionReference,
  actionGeneric,
  mutationGeneric,
  type FunctionReference,
} from "convex/server";
import { type Infer, type PropertyValidators, v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Predicate, Schema, Struct } from "effect";
import { connectorOf, workflowOf } from "../components";
import { jsonNull, nulls } from "../nulls";
import { isTrue, optionalField } from "../../src/optional-field";
import {
  activateComputeScheduler,
  AgentRunner,
  computeLauncherFunctions,
  computeLauncherTables,
  computeTakeAllowed,
  COMPUTE_WORKER_ENTRY,
  findLatestMachineLaunchUse,
  type Launch,
  workflowHolder,
  type WorkerRequest,
  machineCommand,
  RESULT_GRACE_MS,
  problemsOf,
  TaskSchema,
  Workflow,
  MACHINE_BATCH,
  type GraphStep,
  type MachineSpec,
} from "../../src";
import { boundMachines, type LauncherComponent, type Requirement } from "../../src/compute/bindings";
import { providerMachineValidator } from "../../src/compute/machine";
import { HELD_STEP_RETRY_MS, KEPT_OUTPUT_CHARACTERS } from "../../src/compute/start-failures";
import { computeStepsOf } from "../../worker/compute-worker";
import { api } from "../../component/_generated/api";
import schema from "../../component/schema";
import { mutation } from "../../component/_generated/server";
import { entryOf, found, itemOf, nth } from "../present";
import { modules } from "./modules";
import { cancelScheduledWhenTestEnds } from "../scheduled";
import manifest from "../../package.json" with { type: "json" };

const workflow = "reports";
const workerScopedPool = "jive-compute-test";
const machine = {
  command: ["bun", "run-worker.ts"],
  image: "fixture/worker:1",
  cpus: 2,
  memoryGib: 4,
  timeoutSeconds: 600,
  network: { kind: "addresses", addresses: ["192.0.2.1"], ports: [443] },
  filesystems: [
    { filesystem: "data", path: "/data" },
    { filesystem: "data", path: "/read", readOnly: true },
    { filesystem: "data", path: "/write", readOnly: false },
  ],
} as const satisfies MachineSpec;
const run = function* () {
  return Workflow.outcome("done");
};
const definition = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: workflow,
  task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
  endStates: ["done"],
  budgets: { cpu: 3, agents: 1 },
  resources: {
    machines: { provider: "compute", type: "worker", permissions: ["run"] },
    data: { provider: "compute", type: "filesystem", permissions: ["mount"] },
  },
  events: {
    arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    other: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
    send: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
  },
  steps: (step) => ({
    render: step.code({
      ...Workflow.STEP_DEFAULTS,
      maybeMachine: Option.some({ ...machine, most: 1 }),
      access: { ...Workflow.NO_ACCESS, resources: ["machines", "data"] },
      endStates: ["done"],
      run,
    }),
    publish: step.code({
      ...Workflow.STEP_DEFAULTS,
      maybeMachine: Option.some({ ...machine, module: "custom/workflows", most: 1, filesystems: [] }),
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      endStates: ["done"],
      run,
    }),
    legacy: step.code({ ...Workflow.STEP_DEFAULTS, access: { ...Workflow.NO_ACCESS, resources: ["machines"] }, endStates: ["done"], run }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "render" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "send" }, to: { step: "publish" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "publish", endState: "done" }, to: { end: "done" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "other" }, to: { step: "legacy" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "render", endState: "done" }, to: { end: "done" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "legacy", endState: "done" }, to: { end: "done" } },
  ],
});
const declared = itemOf(definition.graph, "resources");
const maybePrevious = Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]);
beforeEach(() => {
  process.env["CONVEX_CLOUD_URL"] = "https://fixture.convex.cloud";
});
afterEach(() => {
  if (Option.isNone(maybePrevious)) delete process.env["CONVEX_CLOUD_URL"];
  else process.env["CONVEX_CLOUD_URL"] = maybePrevious.value;
});

type MachineSpecOf = NonNullable<GraphStep["machine"]>;
/** The workflow's steps, each with the machine that change gives it. */
const stepsWithMachines = (steps: readonly GraphStep[], change: (step: GraphStep, spec: MachineSpecOf) => GraphStep) =>
  steps.map((step) => Option.match(Option.fromUndefinedOr(step.machine), { onNone: () => step, onSome: (spec) => change(step, spec) }));

/**
 * The machine a connector is asked for: nothing of the workflow's own goes to it, so any other field fails the call. Each
 * filesystem carries the immutable ID its binding stores.
 */
const createdSpec = v.object({
  ...providerMachineValidator.fields,
  filesystems: v.array(v.object({ filesystem: v.string(), path: v.string(), readOnly: v.optional(v.boolean()), immutableId: v.string() })),
  name: v.string(),
  pool: v.string(),
  environment: v.record(v.string(), v.string()),
});
/** What every call about a machine names, as 7.0.0 sends it: never a caller, always the organization and the owner. */
const boundArgs = { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string() };
const OWNER = workflowHolder(workflow);
/** The share ID the fixture's filesystem binding stores. */
const SHARE = "share-a";
const stepsStarted = (created: ReadonlyArray<{ readonly spec: Infer<typeof createdSpec> }>) =>
  created.map(({ spec }) => Option.fromUndefinedOr(spec.environment["JIVE_COMPUTE_STEP"]));

const FIXTURE = {
  workerPool: workerScopedPool,
  filesystemPool: workerScopedPool,
  otherConnection: false,
  maybeMost: Option.none(),
  brokenFirst: false,
  models: false,
  sibling: false,
  maybeImmutableId: Option.some(SHARE),
  connector: "7.0.0" as const,
};
/** What a turn of the launcher says of one workflow. */
interface Turn {
  readonly workflow: string;
  readonly started: ReadonlyArray<string>;
  readonly refreshed: number;
}
const claim = makeFunctionReference<"mutation", { readonly workflow: string } & ({ readonly startsAfter: number } | { readonly refreshOnly: boolean }), Turn>(
  "launcher:claim",
);
const preflight = makeFunctionReference<"mutation", { readonly workflow: string; readonly beforeCreate: string }>("launcher:claim");

/** The installed workflow with the function this file adds to its component. */
const isSeeded = (value: unknown): value is { readonly fixture: { readonly due: FunctionReference<"mutation", "internal", Record<string, never>, number> } } =>
  Predicate.isNotNullish(value);

async function fixture(
  options: {
    workerPool: string;
    filesystemPool: string;
    otherConnection: boolean;
    maybeMost: Option.Option<number>;
    brokenFirst: boolean;
    models: boolean;
    sibling: boolean;
    maybeImmutableId: Option.Option<string>;
    /** The version of the compute connector's arguments the stand-in declares: 6.13.1's named a caller, 7.0.0's an owner. */
    connector: "7.0.0" | "6.13.1";
  } = FIXTURE,
) {
  const components: Record<string, object> = componentsGeneric();
  const component = workflowOf(components, workflow);
  // Keep the library's src-only references assignable from the actual generated component.
  (component) satisfies LauncherComponent;
  const installed = {
    ...definition,
    graph: {
      ...definition.graph,
      resources: { ...declared },
      steps: stepsWithMachines(definition.graph.steps, (step, spec) => ({ ...step, machine: { ...spec, ...optionalField("most", options.maybeMost) } })),
    },
  };
  const models = ["renderModel", "publishModel"];
  const unavailable = new Set<string>();
  const control = {
    active: true,
    permitted: true,
    connection: "computeDigitalOcean:fixture",
    beforeCreate: () => {},
    afterRead: () => {},
  };
  if (options.sibling) {
    installed.graph.resources = { ...declared, spare: { provider: "compute", type: "worker", permissions: ["run"] } };
    installed.graph.steps = installed.graph.steps.map((step) => (step.id === "publish" ? { ...step, access: { services: [], resources: ["spare"] } } : step));
  }
  if (options.models) {
    installed.graph.resources = {
      ...installed.graph.resources,
      ...Object.fromEntries(models.map((name) => [name, { provider: "agentic", type: "generative-inference" }])),
    };
    installed.graph.steps = stepsWithMachines(installed.graph.steps, (step) => ({
      ...step,
      kind: "agent" as const,
      access: {
        services: [AgentRunner.AgentRunner.key],
        resources: [
          ...Option.getOrElse(
            Option.flatMap(Option.fromUndefinedOr(step.access), (found) => Option.fromUndefinedOr(found.resources)),
            () => [],
          ),
          step.id + "Model",
        ],
      },
    }));
  }
  const broken = { ...installed, name: "broken", graph: { ...installed.graph, name: "broken" } };
  const requests: WorkerRequest[] = [];
  let attempts = 0;
  const created: Array<{ id: string; connection: string; organization: string; owner: string; spec: Infer<typeof createdSpec> }> = [];
  const lookups: Array<{ connection: string; organization: string; owner: string; id: string; worker: string }> = [];
  const inspected: string[] = [];
  const removed: string[] = [];
  const sessions: Array<{ worker: string; workflow: string; expiresAt: number }> = [];
  const result = {
    state: "running",
    wrongWorker: false,
    refuseRead: false,
    exitCode: jsonNull,
    refuseRemoval: false,
    failRemoval: false,
    refuseCreation: false,
    output: "fixture output",
  };
  /** What the organization bound now: the machines' pool, whether they are bound at all, and the filesystem. */
  const bound = { pool: options.workerPool, machines: true, instance: `${options.filesystemPool}/data`, maybeImmutableId: options.maybeImmutableId };
  const requirementsFor = async (): Promise<Requirement[]> => {
    if (!control.active) throw new Error("inactive installation");
    const { connection } = control;
    return [
      ...(options.models
        ? models.map((name) => ({
            name,
            status: "bound" as const,
            binding: { connection: "inference:fixture", provider: "agentic", type: "generative-inference", instance: name },
          }))
        : []),
      ...(options.sibling
        ? [
            {
              name: "spare",
              status: "bound" as const,
              binding: { provider: "compute", type: "worker", connection: "computeDigitalOcean:fixture", instance: workerScopedPool },
            },
          ]
        : []),
      bound.machines
        ? { name: "machines", status: "bound", binding: { provider: "compute", type: "worker", connection, instance: bound.pool } }
        : { name: "machines", status: "unbound", reason: "the organization took the binding back" },
      {
        name: "data",
        status: "bound",
        binding: {
          provider: "compute",
          type: "filesystem",
          connection: options.otherConnection ? "computeDigitalOcean:elsewhere" : connection,
          instance: bound.instance,
          ...optionalField("immutableId", bound.maybeImmutableId),
        },
      },
    ];
  };
  const launcher = computeLauncherFunctions({
    module: "launcher",
    organization: "org",
    mount: "computeDigitalOcean",
    workerModule: "workers",
    workflows: options.brokenFirst ? [broken, installed] : [installed],
    components,
    maybeWorkerScopedPool: Option.some(workerScopedPool),
    connector: { contract: "bound" },
    resources: {
      requirementsFor,
      findAvailableModel: async (_, names, bindings) =>
        Option.map(Option.fromUndefinedOr(names.find((entry) => !unavailable.has(entry))), (name) => ({ binding: itemOf(bindings, name) })),
      modelChoiceAvailable: async () => false,
      findConnectionsOfAccount: async () => [],
      mayRunMachine: async (_, request) => {
        requests.push(request);
        const sibling = options.sibling && request.resource === "spare" && request.step === "publish";
        return (
          (sibling || (control.permitted && request.resource === "machines")) &&
          request.workflow === workflow &&
          request.permission === "run" &&
          request.binding.connection === (sibling ? "computeDigitalOcean:fixture" : control.connection) &&
          request.binding.instance === workerScopedPool
        );
      },
    },
    readSpendingLimit: async () => ({ holds: false }),
    findOrganizationSiteUrl: () => Option.some("https://fixture.convex.site"),
    getWorkerSessionToken: async ({ worker, workflow, expiresAt }) => {
      sessions.push({ worker, workflow, expiresAt });
      control.beforeCreate();
      return "jive_org_machine";
    },
  });
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () =>
      !options.brokenFirst
        ? launcher
        : {
            ...launcher,
            realClaim: launcher.claim,
            claim: mutationGeneric({
              args: v.any(),
              handler: (ctx, args: Record<string, unknown>) => {
                if (args["workflow"] === "broken") {
                  attempts++;
                  throw new Error("fixture claim and refresh unavailable");
                }
                return ctx.runMutation(makeFunctionReference<"mutation">("launcher:realClaim"), args);
              },
            }),
          },
    // A launcher of 6.13.1 calling the connector as it did: with a caller, and filesystems by name only.
    "./sixThirteen.ts": async () => ({
      call: actionGeneric({
        args: { operation: v.union(v.literal("createBound"), v.literal("getBound"), v.literal("removeBound")), worker: v.string() },
        handler: (ctx, { operation, worker }) => {
          const asked = { connection: "fixture", caller: { organization: "org", holder: OWNER }, id: workerScopedPool };
          const spec = { ...machine, filesystems: [], pool: workerScopedPool, name: worker.slice(workerScopedPool.length + 1), environment: {} };
          const { workers } = connectorOf(components, "computeDigitalOcean");
          return ctx.runAction(workers[operation], operation === "createBound" ? { ...asked, spec } : { ...asked, worker });
        },
      }),
    }),
  });
  cancelScheduledWhenTestEnds((handler) => t.run(handler));
  if (!isSeeded(component)) throw new Error("the workflow has no fixture");
  t.registerComponent(workflow, schema, {
    ...modules,
    "./fixture.ts": async () => ({
      due: mutation({
        args: {},
        handler: async (ctx) => {
          const rows = await ctx.db.query("flows").withIndex("by_creation_time").take(2048);
          for (const row of rows) await ctx.db.patch(row._id, { notBefore: 1 });
          return rows.length;
        },
      }),
    }),
  });
  const lookup = { ...boundArgs, worker: v.string() };
  /** What a 6.13.1 connector declared, which never ran here: each call was refused by its arguments before its handler. */
  const sixThirteenArgs = { connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string() };
  const sixThirteenCalls: string[] = [];
  const sixThirteen = (operation: string, args: PropertyValidators) =>
    actionGeneric({
      args,
      handler: () => {
        sixThirteenCalls.push(operation);
        return { status: "refused", reason: "a 6.13.1 connector ran" };
      },
    });
  // Only the three bound actions exist, and they refuse nothing a call names: what keeps one workflow's launcher off
  // another's machine is the launcher's own. A grant write, inventory lookup or operator action fails the fixture.
  t.registerComponent("computeDigitalOcean", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./workers.ts": async () =>
      options.connector === "6.13.1"
        ? {
            createBound: sixThirteen("createBound", {
              ...sixThirteenArgs,
              spec: v.object({ ...providerMachineValidator.fields, name: v.string(), pool: v.string(), environment: v.record(v.string(), v.string()) }),
            }),
            getBound: sixThirteen("getBound", { ...sixThirteenArgs, worker: v.string() }),
            removeBound: sixThirteen("removeBound", { ...sixThirteenArgs, worker: v.string() }),
          }
        : {
            createBound: actionGeneric({
              args: { ...boundArgs, spec: createdSpec },
              handler: (_, args) => {
                created.push(args);
                if (args.spec.pool !== args.id || result.refuseCreation) return { status: "refused", reason: "unavailable" };
                return { status: "ready", resource: { state: "starting", id: `${args.id}/${args.spec.name}`, pool: args.id } };
              },
            }),
            getBound: actionGeneric({
              args: lookup,
              handler: (_, args) => {
                lookups.push(args);
                inspected.push(args.worker);
                control.afterRead();
                if (result.refuseRead) return { status: "refused", reason: "binding removed" };
                return {
                  status: "found",
                  resource: {
                    id: result.wrongWorker ? `${args.id}/sibling` : args.worker,
                    pool: args.id,
                    state: result.state,
                    exitCode: result.exitCode,
                    output: result.output,
                  },
                };
              },
            }),
            removeBound: actionGeneric({
              args: lookup,
              handler: (_, args) => {
                lookups.push(args);
                removed.push(args.worker);
                if (result.failRemoval) throw new Error("temporary transport failure");
                return result.refuseRemoval ? { status: "refused", reason: "revoked" } : { status: "removed" };
              },
            }),
          },
  });
  await t.mutation(component.workflows.register, { graph: installed.graph, package: { name: "reports", version: "1.0.0" } });
  const launch = () => t.action(makeFunctionReference<"action", Record<string, never>, ReadonlyArray<Turn>>("launcher:launch"), {});
  const finish = () => t.finishAllScheduledFunctions(() => {});
  return {
    t,
    created,
    sessions,
    requests,
    removed,
    inspected,
    result,
    component,
    launch,
    finish,
    installed,
    bound,
    lookups,
    sixThirteenCalls,
    connector: connectorOf(components, "computeDigitalOcean"),
    launcher,
    control,
    unavailable,
    failedAttempts: () => attempts,
    due: () => t.mutation(component.fixture.due, {}),
    // The organization supplies the authenticated device. The step list comes from the request.
    take: async (device: string, step: string, pool: string = workerScopedPool) =>
      Arr.head(
        await t.run(async (ctx) => {
          const steps = [{ workflow, step }];
          if (
            !(await computeTakeAllowed({
              db: ctx.db,
              device,
              steps,
              maybeWorkerScopedPool: Option.some(pool),
              definition: installed,
              maybeRegistered: Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow })),
              requirements: await requirementsFor(),
            }))
          )
            return [];
          return Option.toArray(Option.fromNullOr(await ctx.runMutation(component.worker.take, { worker: device, steps, leaseMs: 60_000 })));
        }),
      ),
    turn: async () => {
      await launch();
      await finish();
    },
    rows: () => t.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(2048)),
    enqueue: (event = "arrive") => t.mutation(component.tasks.create, { workflow, event, fields: { group: "a" } }),
  };
}

test("compute checks each step's ordered group, skips unbound alternatives and pins the declaration to its assignment", async () => {
  const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
  const choices = [
    { resource: "first", model: "same" },
    { resource: "backup", model: "same" },
  ];
  const graph = {
    ...definition.graph,
    resources: { ...declared, first: generation, backup: generation },
    modelGroups: { writing: { kind: "agent" as const, choices } },
    steps: definition.graph.steps.map((step) =>
      step.id !== "publish"
        ? step
        : {
            ...step,
            kind: "agent" as const,
            modelGroup: "writing",
            access: { services: [AgentRunner.AgentRunner.key], resources: ["machines", "first", "backup"] },
          },
    ),
  };
  const requirements: Requirement[] = [
    { name: "machines", status: "bound", binding: { provider: "compute", type: "worker", connection: "compute:host", instance: "pool" } },
    { name: "data", status: "bound", binding: { provider: "compute", type: "filesystem", connection: "compute:host", instance: "pool/data" } },
    { name: "first", status: "unbound", reason: "no account" },
    { name: "backup", status: "bound", binding: { ...generation, connection: "provider:backup", instance: "account" } },
  ];
  const options = {
    definition: { ...definition, graph },
    maybeRegistered: Option.some({ graph }),
    requirements,
    mount: "compute",
    holdAgents: false,
    maybeModelAvailable: Option.none(),
    maybeModelChoiceAvailable: Option.none(),
    maybeScopedPool: Option.none(),
  };
  expect(nth((await boundMachines(options)).available, 0).steps).toEqual([]);
  const resolved = await boundMachines({
    ...options,
    maybeModelChoiceAvailable: Option.some(async (group, bindings) => {
      expect(group.choices).toEqual(choices);
      expect(Option.fromUndefinedOr(bindings["first"])).toEqual(Option.none());
      return Option.exists(Option.fromUndefinedOr(bindings["backup"]), ({ connection }) => connection === "provider:backup");
    }),
  });
  expect(nth(resolved.available, 0).steps).toEqual(["publish"]);
  const { identity } = entryOf(resolved.byStep, "publish");
  graph.modelGroups.writing.choices = [...choices].reverse();
  expect(entryOf((await boundMachines(options)).byStep, "publish").identity).not.toBe(identity);
  requirements.push({ name: "required", status: "unbound", reason: "unrelated mandatory resource" });
  expect((await boundMachines(options)).byStep.size).toBe(0);
});

test("activation owns one recurring wake, recovers cancellation and ignores stale generations", async () => {
  const f = await fixture({ ...FIXTURE, brokenFirst: true });
  const activate = () => f.t.run((ctx) => activateComputeScheduler(ctx, { module: "launcher" }));
  const wake = makeFunctionReference<"mutation">("launcher:wake");
  const schedule = () =>
    f.t.run(async (ctx) => {
      const row = await found(ctx.db.query("computeSchedules").withIndex("by_creation_time").unique());
      const jobs = await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(2048);
      const pending = jobs.filter((job) => job.name === "launcher:wake" && job.state.kind === "pending");
      expect(pending.map((job) => job._id)).toEqual([row.job]);
      expect(nth(pending, 0).args).toEqual([{ generation: row.generation }]);
      return row;
    });
  const advance = async () => {
    const current = await schedule();
    // Deliver this wake through the real scheduler without waiting a minute.
    await f.t.run(async (ctx) => {
      await ctx.scheduler.cancel(current.job);
      const job = await ctx.scheduler.runAfter(0, wake, { generation: current.generation });
      await ctx.db.patch(current._id, { job });
    });
    await f.finish();
    expect((await schedule()).generation).not.toBe(current.generation);
  };
  await Promise.all([activate(), activate()]);
  const original = await schedule();
  await f.t.run((ctx) => ctx.scheduler.cancel(original.job));
  await activate();
  const replacement = await schedule();
  expect(replacement.job).not.toBe(original.job);
  await f.t.mutation(wake, { generation: original.generation });
  expect(await schedule()).toEqual(replacement);
  await advance();
  expect(f.failedAttempts()).toBe(2);
  expect(f.created).toEqual([]);
  await f.enqueue();
  await advance();
  expect(f.created).toHaveLength(1);
  const row = nth(await f.rows(), 0);
  const taken = Option.getOrThrow(await f.take(`compute:${row.worker}`, "render"));
  await f.t.mutation(f.component.worker.complete, { run: taken.run, workflow, endState: "done" });
  await advance();
  expect(f.removed).toEqual([row.worker]);
  const final = await schedule();
  await activate();
  expect(await schedule()).toEqual(final);
  await f.t.run((ctx) => ctx.scheduler.cancel(final.job));
});

test("overlapping turns reserve once, resolve mounts, sign for the exact claim and drain only after completion", async () => {
  const f = await fixture();
  await f.enqueue();
  await Promise.all([f.launch(), f.launch()]);
  await f.finish();
  expect(f.created).toHaveLength(1);
  const row = nth(await f.rows(), 0);
  expect(f.sessions).toEqual([{ worker: row.worker, workflow, expiresAt: row.deadline }]);
  expect(row.deadline - row.startedAt).toBe(600000);
  expect(Object.keys(nth(f.created, 0)).sort()).toEqual(["connection", "id", "organization", "owner", "spec"]);
  expect(nth(f.created, 0)).toMatchObject({
    connection: "fixture",
    id: workerScopedPool,
    organization: "org",
    owner: OWNER,
    spec: {
      ...machine,
      pool: workerScopedPool,
      name: row.worker.slice(workerScopedPool.length + 1),
      filesystems: machine.filesystems.map((one) => ({ ...one, filesystem: `${workerScopedPool}/data`, immutableId: SHARE })),
      environment: { JIVE_WORKER_ID: row.worker, JIVE_ORG_SESSION_TOKEN: "jive_org_machine", JIVE_COMPUTE_STEP: "render", JIVE_WORKFLOW: workflow },
    },
  });
  expect(nth(nth(f.created, 0).spec.filesystems, 0)).not.toHaveProperty("readOnly");
  expect(f.requests).toContainEqual({
    workflow,
    step: "render",
    resource: "machines",
    permission: "run",
    binding: { provider: "compute", type: "worker", connection: "computeDigitalOcean:fixture", instance: workerScopedPool },
  });
  expect(itemOf(row, "receipt")).toMatchObject({ organization: "org", pool: workerScopedPool });
  expect(itemOf(row, "receipt")).not.toHaveProperty("createBound");
  expect(JSON.stringify(row)).not.toContain("jive_org_machine");
  expect(nth(f.created, 0).spec).not.toHaveProperty("most");
  expect(itemOf(nth(f.created, 0).spec.environment, "JIVE_WORKFLOW_MODULE")).toBe("reports/workflows");
  await f.enqueue("send");
  expect(await f.take(`compute:${row.worker}`, "publish")).toEqual(Option.none());
  const taken = Option.getOrThrow(await f.take(`compute:${row.worker}`, "render"));
  await f.turn();
  expect(f.removed).toEqual([]);
  await f.t.mutation(f.component.worker.complete, { run: taken.run, workflow, endState: "done" });
  await f.turn();
  expect(f.removed).toEqual([row.worker]);
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "removed" });
});

test("an old diagnostic remains visible for cutover and cannot initiate a provider action", async () => {
  const f = await fixture();
  const historic = {
    worker: `${workerScopedPool}/prior`,
    ...nulls("workflow", "resource"),
    connection: "fixture",
    holder: "historical",
    state: "running" as const,
    startedAt: 1,
    deadline: Date.now() + 600_000,
  };
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", historic));
  await f.turn();
  expect(await f.t.query(makeFunctionReference<"query">("launcher:launched"), { active: true })).toMatchObject([historic]);
  expect(await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker: historic.worker })).toMatchObject({ status: "refused" });
  expect(f.created).toEqual([]);
  expect(f.lookups).toEqual([]);
  expect(f.sessions).toEqual([]);
});

test("a mismatched provider result cannot reveal or remove a sibling worker", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const worker = nth(f.sessions, 0).worker;
  f.result.wrongWorker = true;
  f.result.state = "succeeded";
  const reply = await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker });
  expect(reply).toEqual({ status: "refused", reason: "unexpected provider worker" });
  await f.turn();
  expect(f.removed).toEqual([]);
  expect(Option.fromUndefinedOr(nth(await f.rows(), 0).result)).toEqual(Option.none());
  f.result.wrongWorker = false;
  await f.turn();
  expect(f.removed).toEqual([worker]);
});

test("a receiptless workflow row fences starts and authorizes no provider action while its acquired run finishes", async () => {
  const f = await fixture();
  await f.enqueue("other");
  const legacy = {
    worker: `${workerScopedPool}/old`,
    connection: "fixture",
    holder: "workflow:reports",
    workflow,
    resource: "machines",
    state: "running" as const,
    startedAt: Date.now(),
    deadline: Date.now() + 60_000,
  };
  const id = await f.t.run((ctx) => ctx.db.insert("computeLaunches", legacy));
  const device = `compute:${legacy.worker}`;
  const run = await found(f.t.mutation(f.component.worker.take, { worker: device, steps: [{ workflow, step: "legacy" }], leaseMs: 60_000 }));
  await f.enqueue();
  expect(await f.take(device, "render")).toEqual(Option.none());
  await f.turn();
  expect(f.created).toHaveLength(0);
  expect(nth(await f.rows(), 0)).toMatchObject(legacy);
  expect(Option.fromUndefinedOr(nth(await f.rows(), 0).draining)).toEqual(Option.none());
  await f.t.mutation(f.component.worker.heartbeat, { run: run.run, leaseMs: 60_000 });
  await f.t.mutation(f.component.worker.complete, { workflow, run: run.run, endState: "done" });
  await f.turn();
  const refresh = await f.t.mutation(claim, { workflow, refreshOnly: true });
  expect(refresh).toMatchObject({ refreshed: 0 });
  for (const args of [{}, { operation: "start" }, { operation: "refresh" }]) {
    expect(await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker: legacy.worker, ...args })).toMatchObject({ status: "refused" });
  }
  expect(f.sessions).toEqual([]);
  expect(f.lookups).toEqual([]);
  expect(f.requests).toEqual([]);
  expect(f.created).toEqual([]);
  expect(Option.fromUndefinedOr(nth(await f.rows(), 0).job)).toEqual(Option.none());
  // The fenced installation records its own confirmed end before the switch.
  await f.t.run((ctx) => ctx.db.patch(id, { state: "ended", endedAt: Date.now(), result: "failed", exitCode: 7 }));
  await f.turn();
  expect(await f.t.query(makeFunctionReference<"query">("launcher:launched"), { worker: legacy.worker })).toMatchObject({
    state: "ended",
    result: "failed",
    exitCode: 7,
  });
  expect(f.created).toHaveLength(1);
  expect(itemOf(nth(f.created, 0).spec.environment, "JIVE_COMPUTE_STEP")).toBe("render");
});

test("a cross-connection mount fails closed and leaves the task queued", async () => {
  const f = await fixture({ ...FIXTURE, otherConnection: true });
  await f.enqueue();
  await f.turn();
  expect(f.created).toEqual([]);
  expect(f.sessions).toEqual([]);
  expect(nth((await f.t.query(f.component.workflows.counts, { workflow })).lines, 0).tasks).toBe(1);
});

test("pause, a shared run limit, a refusal and retry retain the original queue", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.enqueue("send");
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: true });
  await f.turn();
  expect(f.created).toEqual([]);
  await f.t.mutation(f.component.workflows.setRunLimit, { workflow, limit: 1 });
  await f.t.mutation(f.component.workflows.setPaused, { workflow, paused: false });
  f.result.refuseCreation = true;
  await f.turn();
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "not started: unavailable" });
  f.result.refuseCreation = false;
  await f.turn();
  await f.turn();
  expect(f.created).toHaveLength(2);
  expect(itemOf(nth(f.created, 1).spec.environment, "JIVE_COMPUTE_STEP")).toBe("render");
});

test("a worker can offer only its step and a mount needs explicit access and permission", () => {
  expect(computeStepsOf({ workflow: definition, resource: "machines", maybeStep: Option.some("render") })).toEqual([{ workflow, step: "render" }]);
  expect(computeStepsOf({ workflow: definition, resource: "machines", maybeStep: Option.none() })).toEqual([{ workflow, step: "legacy" }]);
  for (const graph of [
    { ...definition.graph, steps: definition.graph.steps.map((step) => ({ ...step, access: { services: [], resources: ["machines"] } })) },
    { ...definition.graph, resources: { ...declared, data: { provider: "compute", type: "filesystem", permissions: ["administer"] } } },
  ])
    expect(problemsOf(graph).join(" ")).toContain("mount access");
});

test("only a declared run permission can authorize a machine, while legacy graphs remain readable", async () => {
  const t = convexTest(schema, modules);
  const graph = {
    ...definition.graph,
    resources: {
      ...declared,
      machines: { provider: "compute", type: "worker" },
    },
  };
  expect(problemsOf(graph)).toContain("step render needs run permission on compute worker machines");
  const legacy = { ...graph, steps: graph.steps.map(({ machine: _, ...step }) => step) };
  await t.mutation(api.workflows.register, { graph: legacy });
  expect((await found(t.query(api.workflows.get, { workflow }))).graph).toEqual(legacy);
  await t.mutation(api.tasks.create, { workflow, fields: { group: "a" } });
  expect(Option.fromNullOr(await t.mutation(api.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 }))).not.toEqual(
    Option.none(),
  );
});

test("a step whose machine the organization doesn't let run starts none", async () => {
  const f = await fixture();
  await f.enqueue();
  f.control.permitted = false;
  await f.turn();
  expect(await f.rows()).toEqual([]);
  expect(f.created).toEqual([]);
  expect(f.sessions).toEqual([]);
  f.control.permitted = true;
  await f.turn();
  expect(f.created).toHaveLength(1);
});

test("undeclared machine specs never launch and a managed worker can still take the task", async () => {
  const f = await fixture();
  await f.enqueue("other");
  await f.turn();
  expect(f.created).toEqual([]);
  expect(
    Option.fromNullOr(await f.t.mutation(f.component.worker.take, { worker: "managed", steps: [{ workflow, step: "legacy" }], leaseMs: 60_000 })),
  ).not.toEqual(Option.none());
});

test("explicit module overrides registration without leaking launcher options to the provider", async () => {
  const f = await fixture();
  await f.enqueue("send");
  await f.turn();
  expect(nth(f.created, 0).spec).not.toHaveProperty("module");
  expect(nth(f.created, 0).spec).toMatchObject({ filesystems: [], environment: { JIVE_WORKFLOW_MODULE: "custom/workflows", JIVE_COMPUTE_STEP: "publish" } });
});

test("a future retry releases the only pool slot for a ready sibling after the acquired run ends", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  const run = Option.getOrThrow(await f.take(`compute:${row.worker}`, "render"));
  await f.enqueue("send");
  await f.turn();
  expect(f.removed).toEqual([]);
  expect(f.created).toHaveLength(1);
  await f.t.mutation(f.component.worker.fail, { run: run.run, error: "retry later" });
  const turns = await f.launch();
  expect(nth(turns, 0)).toMatchObject({ started: [], drain: [row.worker] });
  await f.finish();
  expect(f.removed).toEqual([row.worker]);
  await f.turn();
  expect(stepsStarted(f.created)).toEqual([Option.some("render"), Option.some("publish")]);
  expect(Option.fromNullOr(await f.t.mutation(f.component.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 }))).toEqual(
    Option.none(),
  );
});

test("only runnable tasks retain idle machines, including across multiple refresh pages", async () => {
  const count = MACHINE_BATCH + 3;
  const f = await fixture({ ...FIXTURE, maybeMost: Option.some(count) });
  await f.t.mutation(f.component.workflows.setBudgets, { workflow, budgets: { cpu: count, agents: 0 } });
  for (let n = 0; n < count; n++) await f.enqueue();
  await f.turn();
  const rows = await f.rows();
  expect(rows).toHaveLength(count);
  const busy = nth(rows, 0).worker;
  expect(await f.take(`compute:${busy}`, "render")).not.toEqual(Option.none());
  // A managed worker consumes all but one other task between wakes.
  for (let n = 2; n < count; n++) {
    const taken = await found(f.t.mutation(f.component.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 }));
    await f.t.mutation(f.component.worker.complete, { workflow, run: taken.run, endState: "done" });
  }
  const turns = await f.launch();
  expect(nth(turns, 0).refreshed).toBe(MACHINE_BATCH);
  await f.finish();
  await f.turn();
  expect(f.removed).not.toContain(busy);
  expect(new Set(f.removed).size).toBe(count - 2);
  expect((await f.rows()).filter((row) => row.state !== "ended")).toHaveLength(2);
  expect(f.created).toHaveLength(count);
}, 30_000);

test("pending machines reserve only their own waiting tasks across steps, budgets and retry delays", async () => {
  const t = convexTest(schema, modules);
  const graph = {
    ...definition.graph,
    steps: stepsWithMachines(definition.graph.steps, (step, spec) => ({ ...step, machine: { ...spec, most: 5 } })),
    inProgress: { per: "group", limit: 1 },
  };
  await t.mutation(api.workflows.register, { graph });
  const available = [{ resource: "machines", most: 5, steps: ["render", "publish"] }];
  const live = [{ step: "render", resource: "machines", worker: `${workerScopedPool}/one` }];
  const demand = () => t.mutation(api.worker.machineDemand, { workflow, available, live });
  await t.mutation(api.tasks.create, { workflow, fields: { group: "a" } });
  await t.mutation(api.tasks.create, { workflow, fields: { group: "a" }, event: "send" });
  expect((await demand()).start).toEqual([]);
  await t.mutation(api.tasks.create, { workflow, fields: { group: "b" }, event: "send" });
  expect((await demand()).start).toEqual(["publish"]);
  await t.mutation(api.workflows.setRunLimit, { workflow, limit: 1 });
  expect((await demand()).start).toEqual([]);
  await t.mutation(api.workflows.setRunLimit, { workflow, ...nulls("limit") });
  await t.mutation(api.workflows.setBudgets, { workflow, budgets: { cpu: 1, agents: 5 } });
  expect((await demand()).start).toEqual([]);
  await t.mutation(api.workflows.setBudgets, { workflow, budgets: { cpu: 3, agents: 0 } });
  const last = await found(t.run((ctx) => ctx.db.query("flows").withIndex("by_creation_time").order("desc").first()));
  await t.run((ctx) => ctx.db.patch(last._id, { notBefore: Date.now() + 60_000 }));
  expect((await demand()).start).toEqual([]);
});

test("ended and expired rows cannot authorize a new take, and historical records stay untouched", async () => {
  const f = await fixture();
  const old = {
    workflow,
    resource: "machines",
    step: "render",
    connection: "fixture",
    holder: "workflow:reports",
    state: "ended" as const,
    worker: `${workerScopedPool}/old`,
    startedAt: 1,
    deadline: Date.now() + 60_000,
    endedAt: 2,
    result: "succeeded",
  };
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", old));
  await f.t.run((ctx) =>
    ctx.db.insert("computeLaunches", {
      workflow,
      resource: "machines",
      step: "render",
      worker: `${workerScopedPool}/expired`,
      holder: old.holder,
      connection: old.connection,
      state: "running",
      startedAt: 1,
      deadline: 2,
    }),
  );
  await f.enqueue();
  expect(await f.take(`compute:${workerScopedPool}/old`, "render")).toEqual(Option.none());
  expect(await f.take(`compute:${workerScopedPool}/expired`, "render")).toEqual(Option.none());
  await f.turn();
  expect(f.lookups).toEqual([]);
  expect(Option.fromUndefinedOr(nth(await f.rows(), 1).job)).toEqual(Option.none());
  expect(await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker: old.worker })).toMatchObject({ status: "refused" });
  expect(f.lookups).toEqual([]);
  expect(nth(await f.rows(), 0)).toMatchObject(old);
  expect(f.created).toEqual([]);
});

test.each([
  { name: "worker", foreign: { workerPool: "jive-compute-test-other" } },
  { name: "filesystem", foreign: { filesystemPool: "jive-compute-test-other" } },
])("a foreign $name binding cannot authorize a scoped start", async ({ foreign }) => {
  const f = await fixture({ ...FIXTURE, ...foreign });
  await f.enqueue();
  await f.turn();
  expect(f.created).toEqual([]);
  expect(f.requests).toEqual([]);
  expect(f.sessions).toEqual([]);
});

test("a machine whose assignment is good takes only where the deployment is scoped to its own pool", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const { _id, _creationTime, worker, ...assigned } = nth(await f.rows(), 0);
  expect(await f.take(`compute:${worker}`, "render", "jive-compute-test-other")).toEqual(Option.none());
  // The same assignment under a name of another pool: only the name says that the machine isn't this deployment's.
  const foreign = "jive-compute-test-other/copy";
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", { ...assigned, worker: foreign }));
  expect(await f.take(`compute:${foreign}`, "render")).toEqual(Option.none());
  expect(Option.isSome(await f.take(`compute:${worker}`, "render"))).toBe(true);
});

test("scope excludes foreign rows from provider actions without dropping their history", async () => {
  const f = await fixture();
  const foreign = {
    worker: "jive-compute-test-other/existing",
    workflow,
    resource: "machines",
    step: "render",
    connection: "fixture",
    holder: "workflow:reports",
    state: "running" as const,
    startedAt: 1,
    deadline: Date.now() + 60_000,
  };
  const id = await f.t.run((ctx) => ctx.db.insert("computeLaunches", foreign));
  await f.enqueue();
  expect(await f.take(`compute:${foreign.worker}`, "render")).toEqual(Option.none());
  await f.turn();
  expect(f.inspected).toEqual([]);
  expect(f.removed).toEqual([]);
  expect(f.created).toEqual([]);
  expect(f.lookups).toEqual([]);
  expect(nth(await f.rows(), 0)).toMatchObject(foreign);
  expect(Object.keys(f.launcher).sort()).toEqual([
    "claim",
    "launch",
    "launched",
    "removed",
    "renew",
    "report",
    "reportTaken",
    "settle",
    "sweep",
    "waiting",
    "wake",
    "worker",
  ]);
  const read = makeFunctionReference<"action">("launcher:worker");
  expect(await f.t.action(read, { worker: foreign.worker })).toMatchObject({ status: "refused" });
  await f.t.run((ctx) => ctx.db.patch(id, { state: "ended", endedAt: Date.now() }));
  await f.turn();
  expect(f.created).toHaveLength(1);
  expect(f.inspected).toEqual([]);
  expect(f.removed).toEqual([]);
});

test.each([
  { name: "filesystem name", replacement: { instance: `${workerScopedPool}/replacement` } },
  { name: "share's immutable ID", replacement: { maybeImmutableId: Option.some("share-b") } },
])("changing the $name blocks another take but preserves an acquired run until completion", async ({ replacement }) => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  const device = `compute:${row.worker}`;
  await f.t.mutation(f.component.workflows.register, { graph: f.installed.graph, package: { name: "reports", version: "1.0.0" } });
  const run = Option.getOrThrow(await f.take(device, "render"));

  await f.enqueue();
  Object.assign(f.bound, replacement);
  expect(await f.take(device, "render")).toEqual(Option.none());
  await f.turn();
  expect(f.removed).toEqual([]);
  expect(Option.fromUndefinedOr(nth(await f.rows(), 0).draining)).toEqual(Option.none());
  await f.t.mutation(f.component.worker.heartbeat, { run: run.run, leaseMs: 60_000 });
  await f.t.mutation(f.component.worker.complete, { run: run.run, workflow, endState: "done" });
  expect(await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker: row.worker })).toMatchObject({
    status: "found",
    resource: { output: "fixture output" },
  });
  await f.turn();
  expect(f.removed).toEqual([row.worker]);
  expect(f.created).toHaveLength(1);
  await f.turn();
  expect(nth(f.created, 1).spec.filesystems).toEqual(
    machine.filesystems.map((entry) => ({ ...entry, filesystem: f.bound.instance, immutableId: Option.getOrThrow(f.bound.maybeImmutableId) })),
  );
  const next = nth(await f.rows(), 1);
  expect(await f.take(`compute:${next.worker}`, "render")).not.toEqual(Option.none());
});

test("a filesystem whose binding stores no immutable ID gives its step no machine, and no machine takes for it", async () => {
  // Room for a machine of each step: both run on `machines`.
  const f = await fixture({ ...FIXTURE, maybeImmutableId: Option.none(), maybeMost: Option.some(2) });
  await f.enqueue();
  await f.turn();
  expect(f.created).toEqual([]);
  expect(f.sessions).toEqual([]);
  expect(await f.rows()).toEqual([]);
  // The step without a filesystem still starts.
  await f.enqueue("send");
  await f.turn();
  expect(stepsStarted(f.created)).toEqual([Option.some("publish")]);
  f.bound.maybeImmutableId = Option.some(SHARE);
  await f.turn();
  expect(stepsStarted(f.created)).toEqual([Option.some("publish"), Option.some("render")]);
  const row = Option.getOrThrow(Arr.findFirst(await f.rows(), (one) => Option.contains(Option.fromUndefinedOr(one.step), "render")));
  f.bound.maybeImmutableId = Option.none();
  expect(await f.take(`compute:${row.worker}`, "render")).toEqual(Option.none());
});

test("a rebind still reads and removes an acquired run's machine through the connection, pool and owner it started with", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  const worker = row.worker;
  const device = `compute:${worker}`;
  const run = Option.getOrThrow(await f.take(device, "render"));
  await f.enqueue();
  f.control.connection = "computeDigitalOcean:second";
  expect(await f.take(device, "render")).toEqual(Option.none());
  await f.turn();
  expect(f.removed).toEqual([]);
  await f.t.mutation(f.component.worker.heartbeat, { run: run.run, leaseMs: 60_000 });
  await f.t.mutation(f.component.worker.complete, { workflow, run: run.run, endState: "done" });
  await f.turn();
  expect(f.removed).toEqual([worker]);
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "removed", connection: "fixture" });
  expect(Option.fromUndefinedOr(nth(await f.rows(), 0).cleanupUnconfirmed)).toEqual(Option.none());
  expect(f.lookups.length).toBeGreaterThan(0);
  for (const asked of f.lookups.filter((one) => one.worker === worker))
    expect(asked).toEqual({ connection: "fixture", organization: "org", id: workerScopedPool, owner: OWNER, worker });
  await f.turn();
  expect(nth(f.created, 1)).toMatchObject({ id: workerScopedPool, connection: "second", organization: "org", owner: OWNER });
});

test("re-registering the same step with a different mount invalidates a machine even after installation catches up", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const device = `compute:${nth(await f.rows(), 0).worker}`;
  const graph = {
    ...f.installed.graph,
    steps: stepsWithMachines(f.installed.graph.steps, (step, spec) =>
      step.id !== "render" ? step : { ...step, machine: { ...spec, filesystems: spec.filesystems.map((entry) => ({ ...entry, readOnly: true })) } },
    ),
  };
  await f.t.mutation(f.component.workflows.register, { graph, package: { name: workflow, version: "1.0.0" } });
  expect(await f.take(device, "render")).toEqual(Option.none());
  f.installed.graph = graph;
  expect(await f.take(device, "render")).toEqual(Option.none());
  await f.turn();
  expect(f.removed).toHaveLength(1);
  await f.turn();
  expect(f.created).toHaveLength(2);
  expect(nth(f.created, 1).spec.filesystems.every((entry) => isTrue(Option.fromUndefinedOr(entry.readOnly)))).toBe(true);
});

test("large queues and live leases continue in bounded pages and reserve each task only once", async () => {
  const count = 2 * MACHINE_BATCH + 3;
  const f = await fixture({ ...FIXTURE, maybeMost: Option.some(100_000) });
  await f.t.mutation(f.component.workflows.setBudgets, { workflow, budgets: { cpu: 100_000, agents: 0 } });
  for (let i = 0; i < count; i++) await f.enqueue();
  const first = await f.launch();
  expect(nth(first, 0).started).toHaveLength(MACHINE_BATCH);
  await f.finish();
  expect(f.created).toHaveLength(count);
  const rows = await f.rows();
  expect(new Set(rows.map((row) => row.worker)).size).toBe(count);
  const runs = [];
  for (const row of rows) {
    const taken = Option.getOrThrow(await f.take(`compute:${row.worker}`, "render"));

    runs.push(taken.run);
  }
  f.bound.instance = `${workerScopedPool}/next`;
  const turn = await f.launch();
  expect(nth(turn, 0).refreshed).toBe(MACHINE_BATCH);
  await f.finish();
  expect(new Set(f.inspected).size).toBe(count);
  expect(f.inspected).toHaveLength(count);
  expect(f.removed).toEqual([]);
  expect(f.created).toHaveLength(count);
  for (const run of runs) await f.t.mutation(f.component.worker.complete, { run, workflow, endState: "done" });
  await f.turn();
  expect(new Set(f.removed).size).toBe(count);
  expect((await f.rows()).every((row) => row.state === "ended")).toBe(true);
}, 30_000);

test("a failed claim and failed refresh leave the next workflow eligible in the same turn", async () => {
  const f = await fixture({ ...FIXTURE, brokenFirst: true });
  await f.enqueue();
  const turns = await f.launch();
  await f.finish();
  expect(f.failedAttempts()).toBe(2);
  expect(turns).toMatchObject([{ workflow: "broken", status: "claim and refresh failed" }, { workflow }]);
  expect(f.created).toHaveLength(1);
});

test.each(["rebind", "deactivate", "model occupied", "permission revoked", "binding lost", "pool changed", "filesystem ID missing"])(
  "a scheduled create rechecks %s after signing and before provider dispatch",
  async (change) => {
    const f = await fixture({ ...FIXTURE, models: change === "model occupied" });
    await f.enqueue();
    f.control.beforeCreate = () => {
      if (change === "rebind") f.bound.instance = `${workerScopedPool}/new`;
      if (change === "deactivate") f.control.active = false;
      if (change === "model occupied") f.unavailable.add("renderModel");
      if (change === "permission revoked") f.control.permitted = false;
      if (change === "binding lost") f.bound.machines = false;
      if (change === "pool changed") f.bound.pool = `${workerScopedPool}-other`;
      if (change === "filesystem ID missing") f.bound.maybeImmutableId = Option.none();
    };
    await f.turn();
    expect(f.sessions).toHaveLength(1);
    expect(f.created).toEqual([]);
    expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "not started: assignment unavailable" });
    f.control.active = true;
    f.control.permitted = true;
    f.unavailable.clear();
    Object.assign(f.bound, { machines: true, pool: workerScopedPool, maybeImmutableId: Option.some(SHARE) });
    f.control.beforeCreate = () => {};
    await f.turn();
    expect(f.created).toHaveLength(1);
    expect(nth(nth(f.created, 0).spec.filesystems, 0).filesystem).toBe(f.bound.instance);
  },
);

test.each(["pause", "cpu", "agents", "managed take"])("a scheduled reservation loses admission after %s", async (change) => {
  const f = await fixture({ ...FIXTURE, models: change === "agents" });
  const task = await f.enqueue();
  // Commit the competing change with the claim so dispatch cannot win a timing race.
  await f.t.run(async (ctx) => {
    const reserved = await ctx.runMutation(claim, { workflow, startsAfter: 0 });
    expect(reserved.started).toHaveLength(1);
    if (change === "pause") await ctx.runMutation(f.component.workflows.setPaused, { workflow, paused: true });
    else if (change === "managed take") {
      const taken = await found(ctx.runMutation(f.component.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 }));
      expect(taken.task.id).toBe(task);
    } else {
      await ctx.runMutation(f.component.workflows.setBudgets, {
        workflow,
        budgets: { cpu: change === "cpu" ? 0 : 3, agents: change === "agents" ? 0 : 1 },
      });
    }
  });
  await f.finish();
  expect(f.sessions).toHaveLength(1);
  expect(f.created).toEqual([]);
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "not started: assignment unavailable" });
});

test.each(["run limit", "cpu budget", "managed take"])("two claims compete for one remaining slot after %s", async (change) => {
  const f = await fixture({ ...FIXTURE, maybeMost: Option.some(2) });
  await f.enqueue();
  await f.enqueue("send");
  await f.t.run(async (ctx) => {
    const reserved = await ctx.runMutation(claim, { workflow, startsAfter: 0 });
    expect(reserved.started).toHaveLength(2);
    if (change === "run limit") await ctx.runMutation(f.component.workflows.setRunLimit, { workflow, limit: 1 });
    else if (change === "cpu budget") await ctx.runMutation(f.component.workflows.setBudgets, { workflow, budgets: { cpu: 1, agents: 1 } });
    else await ctx.runMutation(f.component.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 });
  });
  await f.finish();
  expect(f.created).toHaveLength(1);
  expect(itemOf(nth(f.created, 0).spec.environment, "JIVE_COMPUTE_STEP")).toBe(change === "managed take" ? "publish" : "render");
  expect((await f.rows()).filter((row) => row.state === "ended")).toHaveLength(1);
});

test("a repeated preflight cannot dispatch twice or retire the winner", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.t.run(async (ctx) => {
    const reserved = await ctx.runMutation(claim, { workflow, startsAfter: 0 });
    const worker = nth(reserved.started, 0);
    expect(await ctx.runMutation(preflight, { workflow, beforeCreate: worker })).toHaveProperty("createBound");
    expect(await ctx.runMutation(preflight, { workflow, beforeCreate: worker })).toBeNull();
    await ctx.runMutation(makeFunctionReference<"mutation">("launcher:settle"), {
      worker,
      result: "not started: assignment unavailable",
      ended: true,
      pendingOnly: true,
    });
  });
  await f.finish();
  expect(f.created).toEqual([]);
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "starting" });
});

test("a later same-step reservation cannot spend the earlier reservation's last slot", async () => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph: definition.graph });
  await t.mutation(api.tasks.create, { workflow, fields: { group: "a" } });
  const live = ["first", "second"].map((worker) => ({ worker, step: "render", resource: "machines", proposed: true }));
  const confirm = (worker: string) =>
    t.mutation(api.worker.machineDemand, {
      workflow,
      confirm: worker,
      live,
      available: [{ resource: "machines", most: 2, steps: ["render"] }],
    });
  expect((await confirm("second")).start).toEqual([]);
  expect((await confirm("first")).start).toEqual(["render"]);
  nth(live, 0).proposed = false;
  expect((await confirm("second")).start).toEqual([]);
});

test("an occupied first model cannot consume the only agent slot ahead of runnable work", async () => {
  const f = await fixture({ ...FIXTURE, models: true });
  f.unavailable.add("renderModel");
  await f.enqueue();
  await f.enqueue("send");
  await f.turn();
  expect(f.created).toHaveLength(1);
  expect(itemOf(nth(f.created, 0).spec.environment, "JIVE_COMPUTE_STEP")).toBe("publish");
  expect(nth(f.created, 0).spec.command).toEqual([...machine.command]);
});

test("only a bundled worker requesting AgentRunner is refused", () => {
  const problems = (command: readonly string[], needsRunner: boolean) =>
    problemsOf({
      ...definition.graph,
      steps: stepsWithMachines(definition.graph.steps, (step, spec) =>
        step.id !== "render"
          ? step
          : {
              ...step,
              kind: "agent" as const,
              machine: { ...spec, command: [...command] },
              access: { ...itemOf(step, "access"), services: needsRunner ? [AgentRunner.AgentRunner.key] : [] },
            },
      ),
    });
  for (const command of [machineCommand(["@jive-sh/workflow-platform@2.3.0"]), ["bun", "/work/" + COMPUTE_WORKER_ENTRY]]) {
    expect(problems(command, true).join(" ")).toContain("bundled compute worker does not provide");
    expect(problems(command, false)).toEqual([]);
  }
  expect(problems(["bun", "custom-worker.ts", COMPUTE_WORKER_ENTRY], true)).toEqual([]);
});

test("receipted output is readable only until ten minutes after the original deadline", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  const read = makeFunctionReference<"action">("launcher:worker");
  await f.t.run((ctx) => ctx.db.patch(row._id, { state: "ended", result: "succeeded", deadline: Date.now() - 1000 }));
  expect(await f.t.action(read, { worker: row.worker })).toMatchObject({ status: "found" });
  await f.t.run((ctx) => ctx.db.patch(row._id, { deadline: Date.now() - RESULT_GRACE_MS - 1 }));
  expect(await f.t.action(read, { worker: row.worker })).toEqual({ status: "missing" });
  expect(f.inspected).toEqual([row.worker]);
});

test("a transport failure during removal preserves the worker result for retry", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  await f.t.run((ctx) => ctx.db.patch(row._id, { deadline: Date.now() - 1 }));
  Object.assign(f.result, { state: "failed", exitCode: 7, failRemoval: true });
  await expect(f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker: row.worker, operation: "refresh" })).rejects.toThrow(
    "temporary transport failure",
  );
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "starting", draining: true, result: "failed", exitCode: 7 });
  Object.assign(f.result, { state: "running", exitCode: jsonNull, failRemoval: false });
  await f.turn();
  expect(f.removed).toEqual([row.worker, row.worker]);
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "failed", exitCode: 7 });
});

test.each([{ operation: "read" }, { operation: "remove" }])(
  "a refused bound $operation never switches owner and leaves expiry cleanup to the connector",
  async ({ operation }) => {
    const f = await fixture();
    await f.enqueue();
    await f.turn();
    const row = nth(await f.rows(), 0);
    // The named binding is still current locally. The connector refuses anyway, such as for a connection that was ended.
    await f.t.run((ctx) => ctx.db.patch(row._id, { draining: true }));
    f.result.refuseRead = operation === "read";
    f.result.refuseRemoval = true;
    await f.turn();
    expect(nth(await f.rows(), 0)).toMatchObject({ state: "starting", draining: true, cleanupUnconfirmed: true });
    f.result.refuseRead = false;
    f.result.refuseRemoval = false;
    await f.turn();
    expect(await f.take(`compute:${row.worker}`, "render")).toEqual(Option.none());
    await f.t.run((ctx) => ctx.db.patch(row._id, { deadline: Date.now() - 1 }));
    await f.turn();
    expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "expired with connector cleanup unconfirmed" });
    expect(f.inspected).toEqual([row.worker]);
    expect(f.removed).toEqual(operation === "read" ? [] : [row.worker]);
    for (const lookup of f.lookups)
      expect(lookup).toEqual({ id: workerScopedPool, worker: row.worker, connection: "fixture", organization: "org", owner: OWNER });
    expect(f.created).toHaveLength(1);
  },
);

test.each([{ change: "connection" }, { change: "capability" }, { change: "permission" }, { change: "binding" }])(
  "a machine is still read and removed by its own row after its $change changes, and a sibling's binding is never used for it",
  async ({ change }) => {
    const f = await fixture({ ...FIXTURE, sibling: true });
    await f.enqueue();
    await f.turn();
    const row = nth(await f.rows(), 0);
    expect(Option.fromNullOr(row.resource)).toEqual(Option.some("machines"));
    expect(f.requests).toContainEqual({
      workflow,
      step: "publish",
      resource: "spare",
      permission: "run",
      binding: { provider: "compute", type: "worker", connection: "computeDigitalOcean:fixture", instance: workerScopedPool },
    });
    if (change === "connection") f.control.connection = "computeDigitalOcean:second";
    if (change === "capability") f.control.permitted = false;
    if (change === "binding") f.bound.machines = false;
    if (change === "permission")
      f.installed.graph.resources = {
        ...declared,
        machines: { provider: "compute", type: "worker", permissions: [] },
      };
    expect(await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker: row.worker })).toMatchObject({ status: "found" });
    await f.turn();
    await f.turn();
    expect(f.removed).toEqual([row.worker]);
    expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "removed" });
    expect(Option.fromUndefinedOr(nth(await f.rows(), 0).cleanupUnconfirmed)).toEqual(Option.none());
    for (const lookup of f.lookups.filter((one) => one.worker === row.worker))
      expect(lookup).toEqual({ id: workerScopedPool, worker: row.worker, connection: "fixture", organization: "org", owner: OWNER });
  },
);

test("a rebind between get and remove keeps the reported outcome and still removes the machine", async () => {
  const f = await fixture({ ...FIXTURE, sibling: true });
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  f.control.afterRead = () => {
    f.control.connection = "computeDigitalOcean:second";
  };
  Object.assign(f.result, { state: "failed", exitCode: 7 });
  await f.turn();
  expect(f.inspected).toEqual([row.worker]);
  expect(f.removed).toEqual([row.worker]);
  expect(nth(await f.rows(), 0)).toMatchObject({ state: "ended", result: "failed", exitCode: 7 });
  expect(Option.fromUndefinedOr(nth(await f.rows(), 0).cleanupUnconfirmed)).toEqual(Option.none());
  expect(f.lookups.map(({ connection }) => connection)).toEqual(["fixture", "fixture"]);
});

test("delayed queue prefixes cannot hide ready work and due retries return in bounded pages", async () => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph: definition.graph });
  const create = () => t.mutation(api.tasks.create, { workflow, fields: { group: "a" } });
  const count = MACHINE_BATCH * 2 + 1;
  for (let i = 0; i < count; i++) await create();
  const delayed = await t.run((ctx) => ctx.db.query("flows").withIndex("by_creation_time").take(2048));
  const delay = (until: number) =>
    t.run(async (ctx) => {
      for (const flow of delayed) await ctx.db.patch(flow._id, { notBefore: until });
    });
  await delay(Date.now() + 600_000);
  const ready = await create();
  const demand = () =>
    t.mutation(api.worker.machineDemand, {
      workflow,
      available: [{ resource: "machines", most: 1, steps: ["render"] }],
      live: [],
    });
  expect((await demand()).start).toEqual(["render"]);
  const taken = await found(t.mutation(api.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 }));
  expect(taken.task.id).toBe(ready);
  await delay(Date.now() - 1);
  expect(await demand()).toMatchObject({ start: [], more: true });
  expect(await demand()).toMatchObject({ start: [], more: true });
  expect(await demand()).toMatchObject({ start: ["render"], more: false });
  const retry = await found(t.mutation(api.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 }));
  expect(retry.task.id).toBe(nth(delayed, 0).task);
}, 30_000);

test("the next launch preserves authorized connector output for a finished machine", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const worker = nth(f.sessions, 0).worker;
  f.result.state = "succeeded";
  await f.turn();
  expect(nth(await f.rows(), 0).state).toBe("ended");
  await f.turn();
  expect(f.created).toHaveLength(2);
  expect(await f.t.action(makeFunctionReference<"action">("launcher:worker"), { worker })).toMatchObject({
    status: "found",
    resource: { output: "fixture output" },
  });
});

/** What the workflow page says of the newest failed machine of the workflow's `machines`: one reason, or none when none failed. */
const latestFailedLaunchReasons = (t: Awaited<ReturnType<typeof fixture>>["t"]) =>
  t.run(async (ctx) => Option.toArray(Option.map(await findLatestMachineLaunchUse(ctx.db, { workflow, resource: "machines" }), ({ reason }) => reason)));

/** The platform version a launch row says started its machine. */
const platformVersionOf = (row: Launch) => Option.flatMap(Option.fromUndefinedOr(row.assignment), (own) => Option.fromUndefinedOr(own.platformVersion));

test("every machine is told the platform version its organization's server runs", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  expect(Option.fromUndefinedOr(nth(f.created, 0).spec.environment["JIVE_PLATFORM_VERSION"])).toEqual(Option.some(manifest.version));
});

test("machines that end before taking a task say why, and stop being started once three in a row have", async () => {
  const f = await fixture();
  await f.enqueue();
  Object.assign(f.result, { state: "failed", exitCode: 1 });
  // Each turn reads the last machine's end and may start the next: far more turns than a held step needs.
  for (let turn = 0; turn < 8; turn++) await f.turn();
  expect(f.created).toHaveLength(3);
  const reason = nth(await latestFailedLaunchReasons(f.t), 0);
  expect(reason).toContain("failed (exit 1) before taking a task (3 in a row for step render, so its next machine starts no earlier than ");
  expect(reason).toContain("or once its package, image, binding or platform version changes): fixture output");
});

/** Moves every ended launch's end back past a held step's wait, as if that wait had passed. */
const passHeldWait = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.t.run(async (ctx) => {
    for (const row of await ctx.db.query("computeLaunches").withIndex("by_creation_time").take(2048))
      if (row.state === "ended") await ctx.db.patch(row._id, { endedAt: Date.now() - HELD_STEP_RETRY_MS - 1 });
  });

test("a held step tries one machine at a time once its wait has passed, and a machine that takes a task ends the hold", async () => {
  const f = await fixture({ ...FIXTURE, maybeMost: Option.some(3) });
  for (let task = 0; task < 3; task++) await f.enqueue();
  Object.assign(f.result, { state: "failed", exitCode: 1 });
  for (let turn = 0; turn < 4; turn++) await f.turn();
  expect(f.created).toHaveLength(3);
  // Three tasks wait and the step may have three machines, but a held step gets one.
  await passHeldWait(f);
  for (let turn = 0; turn < 4; turn++) await f.turn();
  expect(f.created).toHaveLength(4);
  await passHeldWait(f);
  Object.assign(f.result, { state: "running", exitCode: jsonNull });
  await f.turn();
  await f.turn();
  expect(f.created).toHaveLength(5);
  const worker = Option.getOrThrow(Arr.last(f.sessions)).worker;
  Option.getOrThrow(await f.take(`compute:${worker}`, "render"));
  await f.turn();
  expect(stepsStarted(f.created)).toEqual(Arr.replicate(Option.some("render"), 7));
});

test("a step's hold ends at once when the fingerprint its machines would have changes", async () => {
  const f = await fixture();
  await f.enqueue();
  Object.assign(f.result, { state: "failed", exitCode: 1 });
  for (let turn = 0; turn < 8; turn++) await f.turn();
  expect(f.created).toHaveLength(3);
  await f.t.run(async (ctx) => {
    for (const row of await ctx.db.query("computeLaunches").withIndex("by_creation_time").take(2048))
      await ctx.db.patch(row._id, { assignment: { ...Option.getOrThrow(Option.fromUndefinedOr(row.assignment)), identity: "another" } });
  });
  await f.turn();
  expect(f.created).toHaveLength(4);
});

test("a machine's kept output has no session token in it, and only its end is kept", async () => {
  const f = await fixture();
  await f.enqueue();
  const token = "jive_org_machine";
  Object.assign(f.result, {
    state: "failed",
    exitCode: 1,
    output: `${"installing\n".repeat(200)}JIVE_ORG_SESSION_TOKEN=${token}\nauthorization: Bearer ${token}"\nthis compute worker can't start: broken`,
  });
  await f.turn();
  await f.turn();
  const kept = Option.getOrThrow(Option.fromUndefinedOr(nth(await f.rows(), 0).output));
  expect(kept.length).toBeLessThanOrEqual(KEPT_OUTPUT_CHARACTERS);
  expect(kept).not.toContain("jive_org_");
  expect(kept).toEndWith(
    `JIVE_ORG_SESSION_TOKEN=[session token removed]\nauthorization: Bearer [session token removed]\nthis compute worker can't start: broken`,
  );
  expect(nth(await latestFailedLaunchReasons(f.t), 0)).not.toContain("jive_org_");
});

test("a machine started by another platform version takes nothing more and is drained, and a current one replaces it", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  expect(platformVersionOf(row)).toEqual(Option.some(manifest.version));
  await f.t.run((ctx) => ctx.db.patch(row._id, { assignment: { ...Option.getOrThrow(Option.fromUndefinedOr(row.assignment)), platformVersion: "6.2.0" } }));
  expect(await f.take(`compute:${row.worker}`, "render")).toEqual(Option.none());
  await f.turn();
  await f.turn();
  expect(f.removed).toEqual([row.worker]);
  expect(f.created).toHaveLength(2);
  expect(platformVersionOf(nth(await f.rows(), 1))).toEqual(Option.some(manifest.version));
});

test("a machine that took a task and then failed neither holds its step nor keeps its output", async () => {
  const f = await fixture();
  for (let task = 0; task < 4; task++) await f.enqueue();
  for (let machine = 0; machine < 4; machine++) {
    await f.turn();
    const worker = Option.getOrThrow(Arr.last(f.sessions)).worker;
    const taken = Option.getOrThrow(await f.take(`compute:${worker}`, "render"));
    await f.t.mutation(f.component.worker.complete, { workflow, run: taken.run, endState: "done" });
    Object.assign(f.result, { state: "failed", exitCode: 1 });
    await f.turn();
    Object.assign(f.result, { state: "running", exitCode: jsonNull });
  }
  expect(f.created).toHaveLength(4);
  expect(await latestFailedLaunchReasons(f.t)).toEqual(["failed (exit 1)"]);
});

for (const continuation of [false, true])
  test(`retry pages return to idle-worker cleanup from ${continuation ? "a start continuation" : "a normal turn"}`, async () => {
    const f = await fixture();
    await f.enqueue();
    await f.turn();
    const worker = nth(f.sessions, 0).worker;
    const taken = Option.getOrThrow(await f.take(`compute:${worker}`, "render"));
    await f.t.mutation(f.component.worker.complete, { workflow, run: taken.run, endState: "done" });
    const count = MACHINE_BATCH * 2 + 1;
    for (let i = 0; i < count; i++) await f.enqueue("send");
    expect(await f.due()).toBeGreaterThanOrEqual(count);
    if (continuation) await f.t.mutation(claim, { workflow, startsAfter: 1 });
    else await f.launch();
    await f.finish();
    expect(f.inspected).toEqual([worker]);
    expect(f.removed).toEqual([worker]);
    expect(Option.getOrThrow(Arr.findFirst(await f.rows(), (row) => row.worker === worker))).toMatchObject({ state: "ended" });
    await f.turn();
    expect(stepsStarted(f.created)).toEqual([Option.some("render"), Option.some("publish")]);
  }, 30_000);

for (const future of [0, MACHINE_BATCH + 2])
  test(`managed take keeps arrival order with reversed due dates and ${future} future retries`, async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.workflows.register, { graph: definition.graph });
    const count = future + 2 * MACHINE_BATCH + 1;
    for (let i = 0; i < count; i++) await t.mutation(api.tasks.create, { workflow, fields: { group: "a" } });
    const oldest = await t.run(async (ctx) => {
      const flows = await ctx.db.query("flows").withIndex("by_creation_time").take(2048);
      for (const [i, row] of flows.entries()) {
        await ctx.db.patch(row._id, { enteredAt: i, notBefore: i < future ? Date.now() + 600_000 : count - i });
      }
      return nth(flows, future).task;
    });
    const take = () => t.mutation(api.worker.take, { worker: "managed", steps: [{ workflow, step: "render" }], leaseMs: 60_000 });
    if (future) {
      expect(Option.fromNullOr(await take())).toEqual(Option.none());
      await t.finishAllScheduledFunctions(() => {});
      const promoted = await t
        .run((ctx) =>
          ctx.db
            .query("flows")
            .withIndex("by_workflow_retry", (q) => q.eq("workflow", workflow))
            .take(2048),
        )
        .then((flows) => flows.filter((flow) => Option.isNone(Option.fromUndefinedOr(flow.notBefore))));
      expect(promoted).toHaveLength(count - future);
    }
    expect((await found(take())).task.id).toBe(oldest);
  }, 30_000);

/** A claim's check before a machine is read or removed, as the launcher's `worker` asks it. */
const beforeWorkerAction = makeFunctionReference<"mutation">("launcher:claim");
const workerOf = makeFunctionReference<"action">("launcher:worker");
/** Each launch row, by its worker. */
const rowOf = async (f: Awaited<ReturnType<typeof fixture>>, worker: string) =>
  Option.getOrThrow(Arr.findFirst(await f.rows(), (row) => row.worker === worker));
/** What the launcher must send about a row's machine: the connection, pool and owner it was started with, never another's. */
const askedOf = (row: Launch) => ({
  connection: row.connection,
  organization: "org",
  id: Option.getOrThrow(Option.fromUndefinedOr(row.receipt)).pool,
  owner: workflowHolder(Option.getOrThrow(Option.fromNullOr(row.workflow))),
  worker: row.worker,
});

test("with a connector that refuses nothing, the launcher reads and removes only what its own rows name, each as its own workflow's", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const own = nth(await f.rows(), 0);
  const receipt = Option.getOrThrow(Option.fromUndefinedOr(own.receipt));
  const assignment = Option.getOrThrow(Option.fromUndefinedOr(own.assignment));
  // Each would be removed at once if it were this workflow's: it drains, and its deadline has passed.
  const left = { ...Struct.omit(own, ["_id", "_creationTime", "job"]), draining: true, deadline: Date.now() - 1 };
  const foreign = [
    { ...left, worker: `${workerScopedPool}/person`, holder: "account:alice" },
    { ...left, worker: `${workerScopedPool}/owner`, holder: workflowHolder("other") },
    { ...left, worker: `${workerScopedPool}/organization`, receipt: { ...receipt, organization: "other" } },
    { ...left, worker: "jive-compute-test-other/pool", receipt: { ...receipt, pool: "jive-compute-test-other" } },
    { ...left, worker: `${workerScopedPool}/connector`, assignment: { ...assignment, mount: "computeElsewhere" } },
  ];
  // Another workflow's own machine: this workflow's claim never reaches it, and its own workflow's removes it as its own.
  const another = { ...left, worker: `${workerScopedPool}/another`, workflow: "other", holder: workflowHolder("other") };
  const ids = await f.t.run(async (ctx) => {
    const inserted: Array<typeof own._id> = [];
    for (const row of [...foreign, another]) inserted.push(await ctx.db.insert("computeLaunches", row));
    return inserted;
  });
  for (const launch of ids)
    for (const operation of ["getBound", "removeBound"] as const)
      expect(Option.fromNullishOr(await f.t.mutation(beforeWorkerAction, { workflow, beforeWorkerAction: { launch, operation } }))).toEqual(Option.none());
  for (const row of foreign)
    for (const operation of [{}, { operation: "refresh" }])
      expect(await f.t.action(workerOf, { worker: row.worker, ...operation })).toMatchObject({ status: "refused" });
  await f.turn();
  await f.turn();
  const asked = new Set(f.lookups.map(({ worker }) => worker));
  for (const row of foreign) {
    expect(asked.has(row.worker)).toBe(false);
    expect((await rowOf(f, row.worker)).state).not.toBe("ended");
  }
  expect(f.removed).toContain(another.worker);
  expect((await rowOf(f, another.worker)).state).toBe("ended");
  expect(f.lookups.length).toBeGreaterThan(0);
  for (const lookup of f.lookups) expect(lookup).toEqual(askedOf(await rowOf(f, lookup.worker)));
});

test("a machine whose workflow the organization removed is drained and removed, as that workflow's", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  // As 6.13.1 left it for a workflow since removed: its name, its holder, and the receipt of the same connector functions.
  const gone = { ...Struct.omit(nth(await f.rows(), 0), ["_id", "_creationTime", "job"]), worker: `${workerScopedPool}/gone`, workflow: "gone" };
  await f.t.run((ctx) => ctx.db.insert("computeLaunches", { ...gone, holder: workflowHolder("gone") }));
  await f.turn();
  expect(f.removed).toContain(gone.worker);
  expect(await rowOf(f, gone.worker)).toMatchObject({ state: "ended", result: "removed" });
  for (const lookup of f.lookups.filter((one) => one.worker === gone.worker))
    expect(lookup).toEqual({ connection: "fixture", organization: "org", id: workerScopedPool, owner: workflowHolder("gone"), worker: gone.worker });
});

test("a machine alive at the switch, whose row 6.13.1 wrote, is read, drained and removed with 7.0.0's arguments", async () => {
  const f = await fixture();
  await f.enqueue();
  await f.turn();
  const started = nth(await f.rows(), 0);
  // The fields 6.13.1 wrote are the ones 7.0.0 writes. Only its version and its fingerprint are its own.
  const assignment = Option.getOrThrow(Option.fromUndefinedOr(started.assignment));
  await f.t.run((ctx) => ctx.db.patch(started._id, { assignment: { ...assignment, identity: "6.13.1", platformVersion: "6.13.1" } }));
  expect(await f.take(`compute:${started.worker}`, "render")).toEqual(Option.none());
  expect(await f.t.action(workerOf, { worker: started.worker })).toMatchObject({ status: "found" });
  await f.turn();
  expect(f.removed).toEqual([started.worker]);
  expect(await rowOf(f, started.worker)).toMatchObject({ state: "ended", result: "removed" });
  const asked = f.lookups.filter((one) => one.worker === started.worker);
  expect(asked.length).toBeGreaterThanOrEqual(2);
  for (const lookup of asked) expect(lookup).toEqual(askedOf(started));
});

test("7.0.0 writes the launch rows 6.13.1 reads and removes: the same fields, its workflow's holder, the same functions", async () => {
  // Room for a machine of each step: both run on `machines`.
  const f = await fixture({ ...FIXTURE, maybeMost: Option.some(2) });
  await f.enqueue();
  await f.enqueue("send");
  await f.turn();
  // The fields of computeLaunches in 6.13.1, whose schema a rollback deploys again.
  const fields = new Set([
    ...["_id", "_creationTime", "worker", "connection", "holder", "receipt", "workflow", "resource", "step", "assignment", "awaitingCreate"],
    ...["draining", "cleanupUnconfirmed", "job", "state", "startedAt", "deadline", "endedAt", "result", "exitCode", "endedBeforeTask", "output"],
  ]);
  const handles = await f.t.run(async () => ({
    getBound: await createFunctionHandle(f.connector.workers.getBound),
    removeBound: await createFunctionHandle(f.connector.workers.removeBound),
  }));
  const rows = await f.rows();
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(Object.keys(row).filter((field) => !fields.has(field))).toEqual([]);
    // 6.13.1 reads and removes a machine only when its holder is `workflowHolder` of its workflow.
    expect(row.holder).toBe(OWNER);
    expect(Option.fromUndefinedOr(row.receipt)).toEqual(Option.some({ organization: "org", pool: workerScopedPool, ...handles }));
    const { machine } = Option.getOrThrow(Option.fromUndefinedOr(row.assignment));
    expect(Object.keys(machine).sort()).toEqual(Object.keys(providerMachineValidator.fields).sort());
    for (const mounted of machine.filesystems) expect(Object.keys(mounted).filter((field) => !["filesystem", "path", "readOnly"].includes(field))).toEqual([]);
  }
});

test("a 6.13.1 connector refuses each call of 7.0.0's launcher by its arguments, before running anything", async () => {
  const f = await fixture({ ...FIXTURE, connector: "6.13.1" });
  await f.enqueue();
  await f.turn();
  const row = nth(await f.rows(), 0);
  await expect(f.t.action(workerOf, { worker: row.worker })).rejects.toThrow("Validator error");
  await f.t.run((ctx) => ctx.db.patch(row._id, { draining: true, deadline: Date.now() - 1 }));
  await expect(f.t.action(workerOf, { worker: row.worker, operation: "refresh" })).rejects.toThrow("Validator error");
  expect(f.sixThirteenCalls).toEqual([]);
});

test.each(["createBound", "getBound", "removeBound"])("a 7.0.0 connector refuses 6.13.1's %s by its arguments, before running anything", async (operation) => {
  const f = await fixture();
  const call = makeFunctionReference<"action">("sixThirteen:call");
  await expect(f.t.action(call, { operation, worker: `${workerScopedPool}/old` })).rejects.toThrow("Validator error");
  expect(f.created).toEqual([]);
  expect(f.lookups).toEqual([]);
});
