import { jest, setSystemTime, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { actionGeneric, componentsGeneric, defineSchema, type GenericMutationCtx, makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, Order, Record, Schema, Struct } from "effect";
import schema from "../../component/schema";
import { AgentRunner } from "../../src/definition/agent-runner";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { type ComputeLauncherInput, type Requirement } from "../../src/compute/bindings";
import { activateComputeScheduler, computeLauncherFunctions } from "../../src/compute/launcher";
import { computeLauncherTables, computeTakeAllowed, type Launch, type LauncherModel } from "../../src/compute/tables";
import { workflowOf } from "../components";
import { modulePaths } from "../component/modules";
import { journal, START, thisVersion } from "./backend";
import { jsonNull } from "../nulls";
import { cancelScheduledWhenTestEnds } from "../scheduled";

/**
 * An organization that starts machines: its launcher module and tables beside one installed workflow, and a compute connector
 * that does what a scenario tells it. Each call is written down with the launcher's rows and jobs it changed, and with what
 * the connector was asked.
 */

export const POOL = "pool";
const MOUNT = "compute";
const WORKFLOW = "reports";

const machine = {
  image: "worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 2,
  memoryGib: 4,
  timeoutSeconds: 600,
  network: { kind: "addresses", addresses: ["192.0.2.1"], ports: [443] },
  filesystems: [
    { filesystem: "data", path: "/data" },
    { filesystem: "data", path: "/read", readOnly: true },
  ],
} as const;
const run = function* () {
  return yield* Effect.succeed(Workflow.outcome("done"));
};
/** A workflow with a step on a machine, one with a module of its own, a writer that may use two models, and one without a machine. */
const reports = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: WORKFLOW,
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["finished"],
  budgets: { agents: 1, cpu: 3 },
  resources: {
    machines: { provider: "compute", type: "worker", permissions: ["run"] },
    spare: { provider: "compute", type: "worker", permissions: ["run"] },
    data: { provider: "compute", type: "filesystem", permissions: ["mount"] },
    writer: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
    second: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  },
  modelGroups: {
    writers: {
      kind: "agent",
      choices: [
        { resource: "writer", model: "w" },
        { resource: "second", model: "s" },
      ],
    },
  },
  events: {
    arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    send: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
    ask: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
    other: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
  },
  steps: (step) => ({
    render: step.code({
      ...Workflow.STEP_DEFAULTS,
      maybeMachine: Option.some({ ...machine, most: 2 }),
      access: { ...Workflow.NO_ACCESS, resources: ["machines", "data"] },
      endStates: ["done"],
      run,
    }),
    publish: step.code({
      ...Workflow.STEP_DEFAULTS,
      maybeMachine: Option.some({ ...machine, module: "custom/workflows", filesystems: [] }),
      access: { ...Workflow.NO_ACCESS, resources: ["spare"] },
      endStates: ["done"],
      run,
    }),
    write: step.agent({
      ...Workflow.STEP_DEFAULTS,
      modelGroup: "writers",
      maybeMachine: Option.some({ ...machine, filesystems: [] }),
      access: { ...Workflow.NO_ACCESS, services: [AgentRunner], resources: ["spare", "writer", "second"] },
      endStates: ["done"],
      run,
    }),
    byHand: step.code({ ...Workflow.STEP_DEFAULTS, access: { ...Workflow.NO_ACCESS, resources: ["machines"] }, endStates: ["done"], run }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "render" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "send" }, to: { step: "publish" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "ask" }, to: { step: "write" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "other" }, to: { step: "byHand" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "render", endState: "done" }, to: { end: "finished" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "publish", endState: "done" }, to: { end: "finished" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "finished" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "byHand", endState: "done" }, to: { end: "finished" } },
  ],
});
/** The same workflow as a package built before model groups made it: its writer lists the models it may use, in order. */
const legacy = {
  ...reports,
  graph: { ...Struct.omit(reports.graph, ["modelGroups"]), steps: reports.graph.steps.map((step) => Struct.omit(step, ["modelGroup"])) },
};

const bound = (name: string, provider: string, type: string, connection: string, instance: string): Requirement => ({
  name,
  status: "bound",
  binding: { connection, provider, type, instance },
});
/** What the organization bound, by resource. */
const BINDINGS: Readonly<Record<string, Requirement>> = {
  machines: bound("machines", "compute", "worker", `${MOUNT}:main`, POOL),
  spare: bound("spare", "compute", "worker", `${MOUNT}:main`, POOL),
  data: {
    name: "data",
    status: "bound",
    binding: { connection: `${MOUNT}:main`, provider: "compute", type: "filesystem", instance: `${POOL}/data`, immutableId: "share-data" },
  },
  writer: bound("writer", "agentic", "generative-inference", "models:one", "w"),
  second: bound("second", "agentic", "generative-inference", "models:two", "s"),
};

/** What a scenario sets: the organization's bindings and answers, and what the connector says. */
export interface Control {
  bindings: Readonly<Record<string, Requirement>>;
  permitted: boolean;
  holdsAgents: boolean;
  models: ReadonlyArray<string>;
  siteUrl: Option.Option<string>;
  whileResolvingSession: () => void;
  /** What the connector answers, by operation; an Error is thrown. */
  answers: Readonly<Record<"createBound" | "getBound" | "removeBound", unknown>>;
}
export interface FixtureOptions {
  readonly groups: "groups" | "legacy";
  readonly scope: Option.Option<string>;
  /** Whether the organization can say that a choice is free. One that couldn't, before 4.0.0, had no writer started. */
  readonly answersChoices: boolean;
  readonly registered: boolean;
}
export const FIXTURE: FixtureOptions = { groups: "groups", scope: Option.some(POOL), answersChoices: true, registered: true };

export const found = (state: string, exitCode: unknown = jsonNull) => ({ status: "found", resource: { state, exitCode, output: "the output" } });

const mutation = (name: string) => makeFunctionReference<"mutation", Record<string, unknown>, unknown>(name);
const query = (name: string) => makeFunctionReference<"query", Record<string, unknown>, unknown>(name);
const action = (name: string) => makeFunctionReference<"action", Record<string, unknown>, unknown>(name);

/**
 * Which scenario a call is made for. Node carries it from a call to everything the call goes on to do, the jobs it schedules
 * and the timers they set included, so it tells a scenario's own calls from a job another test left behind: a launcher
 * wake that test's cancelling could not catch, which runs a minute later inside this one.
 */
const scenarioOfCall = new AsyncLocalStorage<symbol>();
const randomUUIDOfCrypto = crypto.randomUUID.bind(crypto);

/** Plays `scenario` in a context of its own (`scenarioOfCall`), which it hands to `launching`. */
export const inOwnContext = <A>(scenario: (own: symbol) => Promise<A>): Promise<A> => {
  const own = Symbol("scenario");
  return scenarioOfCall.run(own, () => scenario(own));
};

/** Runs `run` as a call of no scenario, as a job another test left behind is. */
export const outsideEveryScenario = <A>(run: () => A): A => scenarioOfCall.exit(run);

export const launching = async ({ groups, scope: maybeScope, answersChoices, registered }: FixtureOptions, own: symbol) => {
  // What a call schedules waits for `settle`, so no job runs beside the calls of a scenario.
  jest.useFakeTimers();
  setSystemTime(new Date(START));
  let now = START;
  let names = 0;
  // A worker's name and a wake's generation are random; here they count up, for this scenario's own calls only. Any other
  // call gets a random id, so it moves none of the names the transcript records.
  spyOn(crypto, "randomUUID").mockImplementation(() => {
    if (!Option.contains(Option.fromUndefinedOr(scenarioOfCall.getStore()), own)) return randomUUIDOfCrypto();
    names += 1;
    return `${String(names).padStart(8, "0")}-0000-4000-8000-000000000000`;
  });
  process.env["CONVEX_CLOUD_URL"] = "https://organization.example";
  const definition = groups === "groups" ? reports : legacy;
  const components: Record<string, object> = componentsGeneric();
  const control: Control = {
    bindings: BINDINGS,
    permitted: true,
    holdsAgents: false,
    models: ["writer", "second"],
    siteUrl: Option.some(URL_OF_ORGANIZATION),
    whileResolvingSession: () => {},
    answers: { createBound: { status: "ready" }, getBound: found("running"), removeBound: { status: "removed" } },
  };
  const asked: Array<unknown> = [];
  const requirementsFor = async () => {
    if (Record.size(control.bindings) === 0) throw new Error("the installation isn't active");
    return Object.values(control.bindings);
  };
  const input: ComputeLauncherInput = {
    organization: "org",
    module: "launcher",
    mount: MOUNT,
    workerModule: "workers",
    maybeWorkerScopedPool: maybeScope,
    connector: { contract: "bound" },
    workflows: [definition],
    components,
    resources: {
      requirementsFor,
      // What was asked is written down by the names it had in 4.3.0, whose transcript this is held to.
      findAvailableModel: async (_ctx, resources, bindings) => {
        asked.push({ firstAvailableModel: resources, bound: Object.keys(bindings) });
        const maybeName = Arr.findFirst(resources, (name) => control.models.includes(name));
        return Option.map(
          Option.flatMap(maybeName, (name) => Record.get(bindings, name)),
          (binding) => ({ binding }),
        );
      },
      modelChoiceAvailable: async (_ctx, _workflow, group, bindings) => {
        if (!answersChoices) return false;
        asked.push({ modelChoiceAvailable: group, bound: Object.keys(bindings) });
        return group.choices.some(({ resource }) => control.models.includes(resource));
      },
      findConnectionsOfAccount: async () => [],
      mayRunMachine: async (_ctx, request) => {
        asked.push({ mayRunMachine: request });
        return control.permitted;
      },
    },
    readSpendingLimit: async () => ({ holds: control.holdsAgents }),
    findOrganizationSiteUrl: () => control.siteUrl,
    getWorkerSessionToken: async (launch) => {
      asked.push({ session: launch });
      control.whileResolvingSession();
      return "jive_org_machine";
    },
  };
  const launcher = computeLauncherFunctions(input);
  const connected = (operation: keyof Control["answers"]) =>
    actionGeneric({
      args: v.any(),
      handler: (_ctx, args: unknown) => {
        asked.push({ [operation]: args });
        const answer = control.answers[operation];
        if (answer instanceof Error) throw answer;
        const { id, worker, spec } = Schema.decodeUnknownSync(Asked)(args);
        const name = Option.getOrElse(
          Option.orElse(worker, () => Option.map(spec, (one) => `${id}/${one.name}`)),
          () => "",
        );
        const { resource, ...rest } = Schema.decodeUnknownSync(Answer)(answer);
        return { ...rest, resource: { id: name, pool: id, ...resource } };
      },
    });
  const backend = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => launcher,
    "./organization.ts": async () => ({
      activate: mutationGeneric({ args: {}, handler: (ctx: GenericMutationCtx<LauncherModel>) => activateComputeScheduler(ctx, { module: "launcher" }) }),
    }),
  });
  cancelScheduledWhenTestEnds((handler) => backend.run(handler));
  backend.registerComponent(WORKFLOW, schema, Object.fromEntries(modulePaths().map((path) => [`./${path}`, () => thisVersion(path)])));
  backend.registerComponent(MOUNT, defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./workers.ts": async () => ({ createBound: connected("createBound"), getBound: connected("getBound"), removeBound: connected("removeBound") }),
  });
  const component = workflowOf(components, WORKFLOW);
  if (registered) await backend.mutation(component.workflows.register, { graph: definition.graph, package: { name: "reports", version: "1.0.0" } });

  const { entries, note } = journal(async () => {
    const rows = await backend.run(async ({ db }) => [
      ...(await db.query("computeLaunches").withIndex("by_creation_time").take(2048)),
      ...(await db.query("computeSchedules").withIndex("by_creation_time").take(2048)),
      // Whether a job has begun when it is looked at depends on the machine, so only that it was scheduled counts.
      ...(await db.system.query("_scheduled_functions").withIndex("by_creation_time").take(2048)).map((job) => Struct.omit(job, ["state", "completedTime"])),
    ]);
    return new Map(rows.map((row) => [row._id, JSON.stringify(row)]));
  });
  /** Writes down a call, and what the organization and the connector were asked during it. */
  const noted = async (step: string, call: () => Promise<unknown>, order = (requests: ReadonlyArray<unknown>) => requests) => {
    asked.length = 0;
    const reply = await note(step, call);
    if (asked.length > 0) await note(`${step}: it asked`, async () => order([...asked]));
    return reply;
  };
  // Machines scheduled together run side by side, so what they ask comes in no order of its own.
  const settle = () =>
    noted(
      "what was scheduled runs",
      () =>
        backend.finishAllScheduledFunctions(() => {
          jest.advanceTimersByTime(1);
          setSystemTime(new Date(now));
        }),
      (requests) => Arr.sortWith(requests, (request) => JSON.stringify(request), Order.String),
    );
  return {
    entries,
    control,
    note: noted,
    settle,
    now: () => now,
    pass: (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    },
    rows: () => backend.run(async ({ db }) => await db.query("computeLaunches").withIndex("by_creation_time").take(2048)),
    /** The launcher's own functions, as Convex runs them. */
    reserve: () => noted("launch, and nothing runs yet", () => backend.action(action("launcher:launch"), {})),
    launch: async (resume: object = {}) => {
      await noted("launch", () => backend.action(action("launcher:launch"), { ...resume }));
      await settle();
    },
    wake: (generation: string) => noted("wake", () => backend.mutation(mutation("launcher:wake"), { generation })),
    activate: () => noted("activate", () => backend.mutation(mutation("organization:activate"), {})),
    launched: (args: object) => noted(`launched ${JSON.stringify(args)}`, () => backend.query(query("launcher:launched"), { ...args })),
    claim: (args: object) => noted(`claim ${JSON.stringify(args)}`, () => backend.mutation(mutation("launcher:claim"), { workflow: WORKFLOW, ...args })),
    worker: (args: object) => noted(`worker ${JSON.stringify(args)}`, () => backend.action(action("launcher:worker"), { ...args })),
    settleRow: (args: object) => noted(`settle ${JSON.stringify(args)}`, () => backend.mutation(mutation("launcher:settle"), { ...args })),
    /** Changes one machine's row, as `change` gives it. */
    change: (worker: string, change: (row: Launch) => object) =>
      noted("its row is changed", () =>
        backend.run(async ({ db }) => {
          const maybeRow = Arr.findFirst(await db.query("computeLaunches").withIndex("by_creation_time").take(2048), (row) => row.worker === worker);
          if (Option.isSome(maybeRow)) await db.replace(maybeRow.value._id, { ...maybeRow.value, ...change(maybeRow.value) });
        }),
      ),
    /** Writes a row as another version, or another installation, left it. */
    leave: (row: object) =>
      noted("a row is there", () =>
        backend.run(async ({ db }) => {
          await db.insert("computeLaunches", { ...LAUNCH, startedAt: now, deadline: now + 600_000, ...row });
        }),
      ),
    enqueue: (event: string) => backend.mutation(component.tasks.create, { workflow: WORKFLOW, event, fields: {} }),
    /** Whether a machine's worker may take a step, and the task it is given. */
    take: (device: string, step: string, workflow = WORKFLOW) =>
      noted(`${device} takes ${workflow}.${step}`, () =>
        backend.run(async (ctx) => {
          const steps = [{ workflow, step }];
          const allowed = await computeTakeAllowed({
            db: ctx.db,
            device,
            steps,
            maybeWorkerScopedPool: maybeScope,
            definition,
            maybeRegistered: Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: WORKFLOW })),
            requirements: await requirementsFor(),
          });
          if (!allowed) return "refused";
          const maybeTaken = Option.fromNullOr(await ctx.runMutation(component.worker.take, { worker: device, steps, leaseMs: 60_000 }));
          return Option.match(maybeTaken, { onNone: () => jsonNull, onSome: (taken): unknown => taken });
        }),
      ),
    complete: (taken: unknown) => backend.mutation(component.worker.complete, { ...Schema.decodeUnknownSync(Taken)(taken), endState: "done" }),
    definition,
    pause: (paused: boolean) => backend.mutation(component.workflows.setPaused, { workflow: WORKFLOW, paused }),
  };
};
export type Launching = Awaited<ReturnType<typeof launching>>;

const URL_OF_ORGANIZATION = "https://organization-site.example";
const Asked = Schema.Struct({
  id: Schema.String,
  worker: Schema.OptionFromOptionalKey(Schema.String),
  spec: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.String })),
});
/** What a connector answers, with a machine's state where the scenario gives none. */
const Answer = Schema.StructWithRest(
  Schema.Struct({
    status: Schema.String,
    resource: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ state: "starting" }))),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const Taken = Schema.Struct({ run: Schema.String, workflow: Schema.String });
const LAUNCH = {
  worker: `${POOL}/left`,
  connection: "main",
  holder: "workflow:reports",
  workflow: WORKFLOW,
  resource: "machines",
  state: "running",
} as const;
