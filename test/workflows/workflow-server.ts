import { sessionOf, testCredential } from "../sessions";
import { actionGeneric, componentsGeneric, defineSchema, internalMutationGeneric, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v, type PropertyValidators } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Record, Schema, Struct } from "effect";
import {
  AgentRunner,
  MODEL_BINDING_DEFAULTS,
  TaskSchema,
  WORKFLOW_FUNCTIONS_DEFAULTS,
  Workflow,
  computeLauncherTables,
  machineLaunchUses,
  resourceTables,
  spendingLimitTables,
  workflowAdmissionTables,
  workerTables,
  workflowFunctions,
  type AuthorizeWorkflowPerson,
  type ConnectorAddress,
  type ConnectorConnection,
  type FindConnectorResourceFunction,
  type OrganizationWorkflow,
  type WorkflowConnectorInventory,
  type WorkflowGraph,
} from "../../src";
import { findComponentFunction } from "../../src/compute/component-function";
import { hashOf } from "../../src/registration-summary";
import { couldHandOut } from "../../src/workflows/waiting";
import { jsonNull } from "../nulls";
import { PROVIDERS } from "./providers";

/**
 * An organization's server over two workflows, with components and connectors made here: they answer what a test says,
 * and every call that would change something at one of them is recorded. A connector here checks nothing of who calls
 * and refuses nothing, as one of `jive-abstract-connector` 0.35 and later does: whatever a run may not reach, the
 * platform alone refuses. `review` depends on resources; `tally` on none.
 * The organization's own code stands where `jive-abstract-organization` would: who a person is (`authorizePerson`), its
 * connectors (`inventory`), its rule for which connector function a call may reach (`findResourceFunction`), and a guard
 * on `registerOne` that may refuse to register a workflow, as an organization's own registration guard does.
 */
export const ORGANIZATION = "acme";
export const NULL = jsonNull;

const person = (subject: string, role: "owner" | "member", organization = ORGANIZATION) => ({
  subject,
  issuer: "https://jive.sh",
  tokenIdentifier: `https://jive.sh|${subject}`,
  organization,
  role,
  kind: "person",
});
export const owner = person("owner-1", "owner");
export const member = person("member-1", "member");
const outsider = person("stranger-1", "owner", "other-org");
const worker = { subject: "laptop", issuer: "https://jive.sh", tokenIdentifier: "https://jive.sh|laptop", organization: ORGANIZATION, kind: "worker" };
const job = { subject: "repo:acme/app", issuer: "https://token.actions.githubusercontent.com", tokenIdentifier: "gh|1", kind: "job" };

/** Callers who are no person of this organization. */
export const OUTSIDE: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "an anonymous caller", maybeIdentity: Option.none() },
  { name: "an owner of another organization", maybeIdentity: Option.some(outsider) },
  { name: "a worker", maybeIdentity: Option.some(worker) },
  { name: "a CI job", maybeIdentity: Option.some(job) },
];

const Person = Schema.Struct({
  subject: Schema.String,
  organization: Schema.String,
  kind: Schema.Literal("person"),
  role: Schema.Literals(["owner", "member"]),
});
const decodePerson = Schema.decodeUnknownOption(Person);
export const READ_REFUSED = "Only a member of this organization may read its workflows.";
export const CHANGE_REFUSED = "Only an owner of this organization may change its workflows.";
/** A person of this organization, by their synced session; an owner for what changes its workflows. */
const authorizePerson: AuthorizeWorkflowPerson = async (_ctx, { ownerOnly, sessionToken }) => {
  const maybePerson = Option.flatMap(sessionOf(sessionToken), decodePerson);
  const isAllowed = Option.exists(maybePerson, (caller) => caller.organization === ORGANIZATION && (!ownerOnly || caller.role === "owner"));
  return isAllowed
    ? { status: "allowed", account: Option.getOrThrow(maybePerson).subject }
    : { status: "refused", reason: ownerOnly ? CHANGE_REFUSED : READ_REFUSED };
};

const step = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;
export const review = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review",
  maybePackage: Option.some({ name: "review-workflow", version: "1.0.0" }),
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 1, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (steps) => ({ write: steps.code(step), check: steps.code(step) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
  ],
});
export const tally = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "tally",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (steps) => ({ count: steps.code(step) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
  ],
});

type Resources = Readonly<Record<string, { readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>>;
export const RESOURCES: Resources = {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
  data: { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
  code: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
  opus: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  spare: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  judge: { provider: "classifier", type: "classifier", permissions: ["classify"] },
};
const bound = (resource: keyof typeof RESOURCES, connection: string, instance: string) => {
  const { provider, type } = Option.getOrThrow(Record.get(RESOURCES, resource));
  return { workflow: "review", resource, provider, type, connection, instance };
};
/** The immutable id GitHub knows the bound repository by, which the deploy read: every call reaches it by this id. */
export const CODE_ID = "101";
export const BOUND = {
  machines: bound("machines", "compute:c1", "pool"),
  data: bound("data", "compute:c1", "pool/data"),
  code: { ...bound("code", "github:g1", "acme/app"), immutableId: CODE_ID },
  opus: bound("opus", "models:a1", "one"),
  spare: bound("spare", "models:a1", "two"),
  judge: bound("judge", "models:a1", "jev"),
};
/** What the first model is bound to, as a run's claim of it keeps it. */
export const OPUS = { connection: "models:a1", provider: "agentic", type: "generative-inference", instance: "one" };

export interface Server {
  readonly resources: Resources;
  /** What `review`'s first step uses: resources, one of a group's models, and other workflows' tasks. The second uses nothing. */
  readonly lists: ReadonlyArray<string>;
  readonly maybeGroup: Option.Option<string>;
  readonly maybeTasks: Option.Option<{ readonly read: ReadonlyArray<string>; readonly write: ReadonlyArray<string> }>;
  readonly groups: object;
  /** Whether that step is an agent's. One that names a group always is. */
  readonly isAgent: boolean;
  readonly bindings: ReadonlyArray<object>;
  readonly computeSystem: string;
  readonly preparation: ReadonlyArray<object>;
  readonly launches: ReadonlyArray<object>;
  /** The spending limit and its newest reading, as they are stored. */
  readonly spending: ReadonlyArray<object>;
  /** The runs the workflow's component knows, by id, and the newest runs of every step. */
  readonly runs: Readonly<Record<string, object>>;
  readonly recent: ReadonlyArray<object>;
  readonly claims: ReadonlyArray<object>;
  /** What a connector says of an instance's capacity. */
  readonly capacity: (instance: string) => { readonly available: boolean };
  readonly provides: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
  readonly workerModels: ReadonlyArray<string>;
  /** `review`'s definition, of the one with this server's graph. */
  readonly define: (usual: OrganizationWorkflow) => OrganizationWorkflow;
  /** The definitions the organization installs, of the usual `review` and `tally`, under the names it installs them as. */
  readonly installs: (usual: ReadonlyArray<OrganizationWorkflow>) => ReadonlyArray<OrganizationWorkflow>;
  /** What `review` is registered as, of what its definition says. */
  readonly registered: (usual: object, graph: WorkflowGraph) => unknown;
  /** What a component says of a step for a waiting worker (`worker.waiting`), by `workflow/step`: none for one not registered. */
  readonly stepStates: Readonly<Record<string, object>>;
  /** When each workflow's oldest task began to wait. A workflow that isn't named has none waiting. */
  readonly waiting: Readonly<Record<string, number>>;
  /** The tasks every workflow has, by id, and what a component says of a write to one. */
  readonly tasks: Readonly<Record<string, object>>;
  readonly writes: unknown;
  /** What `review`'s component recorded of the tasks a sub-workflow step waits for, by their place in its list. */
  readonly recorded: Readonly<Record<string, object>>;
  /**
   * What a component says of the first task its sub-workflow step waits for in the newest flow there of the event asked
   * about: none when no such flow is the newest there or that task has ended, and `task` once that task was made.
   */
  readonly newestFlowFirst: unknown;
  /** Whether a component says a task of its own still waits for a step to take it. */
  readonly waitsToBeTaken: boolean;
  /** The model a component says it gave a run, of the one it was asked to. */
  readonly gives: (asked: Readonly<Record<string, unknown>>) => object;
  /** The workflows the organization's registration guard refuses, with the tag it refuses each with. */
  readonly guarded: Readonly<Record<string, string>>;
  /** The workflows whose component refuses its registration, with the message it throws. */
  readonly invalid: Readonly<Record<string, string>>;
  /** Why the organization's rule lets no caller reach the connector function a call names, where it does that. */
  readonly maybeFunctionRefusal: Option.Option<string>;
  /**
   * The arguments the connectors' resource functions declare, which Convex holds every call to: none declared takes any.
   * A connector of another release declares other ones.
   */
  readonly maybeConnectorArgs: Option.Option<PropertyValidators>;
  /** What `review`'s component answers each `takeReleasedFiles` in turn, then that nothing is queued. */
  readonly released: ReadonlyArray<object>;
}
/** What a workflow's component answers `takeReleasedFiles` with when it has nothing queued. */
const NOTHING_RELEASED = { files: [], more: false };

export const SERVER: Server = {
  resources: RESOURCES,
  lists: Object.keys(RESOURCES),
  maybeGroup: Option.none(),
  maybeTasks: Option.none(),
  groups: {},
  isAgent: false,
  bindings: Object.values(BOUND),
  computeSystem: "digitalocean",
  preparation: [{ organization: ORGANIZATION, mount: "compute", active: true, workerScopedPool: "pool" }],
  launches: [],
  spending: [],
  runs: {},
  released: [],
  recent: [],
  claims: [],
  capacity: () => ({ available: true }),
  provides: [
    { provider: "agentic", type: "generative-inference" },
    { provider: "classifier", type: "classifier" },
  ],
  workerModels: [],
  define: (usual) => usual,
  installs: (usual) => usual,
  registered: (usual) => usual,
  stepStates: {},
  waiting: { review: 1 },
  tasks: {},
  writes: NULL,
  recorded: {},
  newestFlowFirst: NULL,
  waitsToBeTaken: false,
  gives: (asked) => asked,
  guarded: {},
  invalid: {},
  maybeFunctionRefusal: Option.none(),
  maybeConnectorArgs: Option.none(),
};

export interface Call {
  readonly name: string;
  readonly args: unknown;
}
type Arguments = Readonly<Record<string, unknown>>;

const Steps = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
/** What a test says a component answers of one step (`stepStates`), as far as `couldHandOut` reads it. */
const StepState = Schema.Struct({ paused: Schema.Boolean, heads: Schema.Array(Schema.String), running: Schema.Number, limit: Schema.Number });
const Registering = Schema.Struct({ graph: Schema.Struct({ name: Schema.String }) });
const CallArguments = Schema.Record(Schema.String, Schema.Unknown);
const nothing = () => Promise.resolve({});
const answering = (answer: (args: Arguments) => unknown) => (_ctx: unknown, args: Arguments) => answer(args);

const Registered = Schema.Struct({ graph: Schema.Unknown, budgets: Schema.Unknown, package: Schema.optionalKey(Schema.Unknown) });
/**
 * What a component's `registrationSummary` says of what it is registered as: its graph's hash, its budgets and package, and
 * never paused, as no registration here pauses it; null for a workflow not registered.
 */
const summaryOf = (registered: unknown) => {
  const maybeRegistered = Schema.decodeUnknownOption(Registered)(registered);
  if (Option.isNone(maybeRegistered)) return NULL;
  const { graph, budgets, ...rest } = maybeRegistered.value;
  return { graphHash: hashOf(graph), budgets, paused: false, ...rest };
};

const Listed = Schema.Struct({ version: Schema.Unknown, package: Schema.optionalKey(Schema.Unknown) });
/** What a component's `overview` says of what it is registered as: its version and package with its counts; null for a workflow not registered. */
const overviewOf = (registered: unknown, counts: unknown) =>
  Option.match(Schema.decodeUnknownOption(Listed)(registered), { onNone: () => NULL, onSome: (listed) => ({ ...listed, counts }) });

/** Of the steps asked of a workflow, those whose `stepStates` say could hand out a task, as a component's `takeableSteps` answers. */
const takeableOf = (server: Server, { workflow, steps }: Arguments) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.String))(steps).flatMap((step) => {
    const maybeState = Option.flatMap(Record.get(server.stepStates, `${String(workflow)}/${step}`), Schema.decodeUnknownOption(StepState));
    return Option.isSome(maybeState) && couldHandOut(maybeState.value) ? [{ step, heads: [...maybeState.value.heads] }] : [];
  });

export const graphOf = (server: Server): WorkflowGraph => {
  const access = {
    services: Option.isSome(server.maybeGroup) || server.isAgent ? [AgentRunner.AgentRunner.key] : [],
    resources: [...server.lists],
    ...Record.getSomes({ tasks: Option.map(server.maybeTasks, ({ read, write }) => ({ read: [...read], write: [...write] })) }),
  };
  const isAgent = Option.isSome(server.maybeGroup) || server.isAgent;
  return {
    ...review.graph,
    resources: Record.map(server.resources, (declared) => ({ ...declared, permissions: [...declared.permissions] })),
    modelGroups: { ...server.groups },
    steps: review.graph.steps.map((one) =>
      one.id === "write"
        ? { ...one, access, ...(isAgent ? { kind: "agent" as const } : {}), ...Record.getSomes({ modelGroup: server.maybeGroup }) }
        : { ...one, access: { services: [], resources: [] } },
    ),
  };
};

/** The organization's own connectors: compute, GitHub and a model connector, each with two connections. */
interface Connector {
  readonly system: string;
  readonly connections: ReadonlyArray<string>;
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
}
const connectorsOf = (server: Server): Readonly<Record<string, Connector>> => ({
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
});

/** The functions of the server a test describes, before anyone calls them, and the organization's code that stands beside them. */
export const functionsOf = (server: Server, calls: Array<Call> = []) => {
  const connectors = connectorsOf(server);
  /** Where a connection id points, as an organization's inventory reads it: any id under an installed connector's mount. */
  const findAddress = (connection: string): Option.Option<ConnectorAddress> => {
    const separator = connection.indexOf(":");
    if (separator <= 0 || separator === connection.length - 1) return Option.none();
    const mount = connection.slice(0, separator);
    return Option.map(Record.get(connectors, mount), ({ system }) => ({
      connector: { mount, identity: { system } },
      componentConnection: connection.slice(separator + 1),
    }));
  };
  const connections = Object.entries(connectors).flatMap(([mount, { system, connections: ids, types }]): ReadonlyArray<ConnectorConnection> =>
    ids.map((id) => ({ connection: `${mount}:${id}`, system, types })),
  );
  const findConnection = (connection: string) => Arr.findFirst(connections, (one) => one.connection === connection);
  const inventory: WorkflowConnectorInventory = {
    findAddress,
    findConnection: async (_ctx, connection) => findConnection(connection),
    connections: async () => connections,
    providing: async (_ctx, provider) => Object.values(connectors).filter(({ types }) => types.some((type) => type.provider === provider)),
    findComputeConnection: async (_ctx, connection, type) =>
      Option.flatMap(
        Option.all({ address: findAddress(connection), attached: findConnection(connection) }),
        ({
          address: {
            connector: { mount },
          },
        }) =>
          mount === "compute" && (type === "worker" || type === "filesystem")
            ? Option.some({ mount, providerAccountId: "team", permissions: type === "worker" ? ["run"] : ["mount", "administer"] })
            : Option.none(),
      ),
    inferenceAvailable: async (_ctx, { id }) => server.capacity(id).available,
    findModelCapacity: async (_ctx, { id }) =>
      Option.some({ ...MODEL_BINDING_DEFAULTS, icon: "claude", connector: "The claude", available: server.capacity(id).available }),
  };
  const components = componentsGeneric();
  const findResourceFunction: FindConnectorResourceFunction = async (asked) => {
    calls.push({ name: "findResourceFunction", args: asked });
    if (Option.isSome(server.maybeFunctionRefusal)) return { status: "refused", reason: server.maybeFunctionRefusal.value };
    const maybeCallable = Option.flatMap(findAddress(asked.connection), (address) =>
      Option.map(findComponentFunction<"action">(components, { mount: address.connector.mount, module: asked.module, name: asked.function }), (reference) => ({
        address,
        reference,
      })),
    );
    if (Option.isNone(maybeCallable)) return { status: "refused", reason: `${asked.module}.${asked.function} is not a resource function a caller may call` };
    const args = Option.getOrElse(Schema.decodeUnknownOption(CallArguments)(asked.args), () => ({}));
    return { status: "callable", ...maybeCallable.value, args };
  };
  return workflowFunctions({
    ...WORKFLOW_FUNCTIONS_DEFAULTS,
    organization: ORGANIZATION,
    workflowNames: ["review", "tally"],
    workflows: server.installs([server.define({ ...review, graph: graphOf(server) }), tally]),
    components,
    workerModelResources: { review: [...server.workerModels] },
    inventory,
    otherUses: [machineLaunchUses],
    boundCalls: PROVIDERS,
    authorizePerson,
    findResourceFunction,
  });
};

/** The organization's guard on registration: it refuses the workflows the server names, and registers the rest. */
const guardedRegistration = (server: Server) =>
  internalMutationGeneric({
    args: { workflow: v.string(), hooks: v.any() },
    returns: v.null(),
    handler: async (ctx, args) => {
      const maybeTag = Record.get(server.guarded, args.workflow);
      if (Option.isSome(maybeTag)) throw new ConvexError({ tag: maybeTag.value, message: `${args.workflow} may not change versions now` });
      await ctx.runMutation(makeFunctionReference<"mutation">("workflows:registerDefinition"), args);
    },
  });

export const start = async (server: Server) => {
  const calls: Array<Call> = [];
  const oldestTakeableCalls: Array<Arguments> = [];
  const recording = (name: string, answer: (args: Arguments) => unknown) => (_ctx: unknown, args: Arguments) => {
    calls.push({ name, args });
    return answer(args);
  };
  const graph = graphOf(server);
  const functions = functionsOf(server, calls);
  const app = convexTest(defineSchema({ ...resourceTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables, ...workerTables }), {
    "./convex/_generated/api.ts": nothing,
    "./convex/workflows.ts": () => Promise.resolve({ ...functions, registerOne: guardedRegistration(server), registerDefinition: functions.registerOne }),
  });
  /** The batch `takeReleasedFiles` answers at its call just recorded: the next of the server's, then nothing. */
  const releasedBatch = () =>
    Option.getOrElse(Arr.get(server.released, calls.filter((one) => one.name === "takeReleasedFiles").length - 1), () => NOTHING_RELEASED);
  /** The platform's component of one workflow. */
  const register = (name: string, registered: () => unknown) => {
    const countsOf = () => ({
      lines: (name === "review" ? graph : tally.graph).lines.map(({ id }, index) => ({
        line: id,
        tasks: index === 0 && Record.has(server.waiting, name) ? 1 : 0,
      })),
      steps: [{ step: name === "review" ? "write" : "count", tasks: 0 }],
      ends: [],
      budgets: {},
    });
    return app.registerComponent(name, defineSchema({}), {
      [`./${name}/_generated/api.ts`]: nothing,
      [`./${name}/worker.ts`]: () =>
        Promise.resolve({
          runOf: queryGeneric(
            answering(({ run }) =>
              Option.getOrElse(
                Option.filter(Record.get(server.runs, String(run)), () => name === "review"),
                () => NULL,
              ),
            ),
          ),
          oldestTakeable: mutationGeneric(
            answering((args) => {
              oldestTakeableCalls.push(args);
              return Option.getOrElse(Record.get(server.waiting, name), () => NULL);
            }),
          ),
          take: mutationGeneric(
            recording("take", ({ steps }) => {
              const first = Option.getOrElse(Arr.head(Schema.decodeUnknownSync(Steps)(steps)), () => ({}));
              return { run: "new", task: { id: "t1" }, ...server.gives({ ...first }) };
            }),
          ),
          complete: mutationGeneric(recording("complete", () => NULL)),
          fail: mutationGeneric(recording("fail", () => NULL)),
          heartbeat: mutationGeneric(recording("heartbeat", () => NULL)),
          waiting: queryGeneric(
            answering(({ workflow, step }) => Option.getOrElse(Record.get(server.stepStates, `${String(workflow)}/${String(step)}`), () => NULL)),
          ),
          takeableSteps: queryGeneric(recording("takeableSteps", (args) => takeableOf(server, args))),
        }),
      [`./${name}/workflows.ts`]: () =>
        Promise.resolve({
          get: queryGeneric(answering(registered)),
          registrationSummary: queryGeneric(answering(() => summaryOf(registered()))),
          register: mutationGeneric(
            recording("register", (args) => {
              const maybeProblem = Option.flatMap(Schema.decodeUnknownOption(Registering)(args), ({ graph }) => Record.get(server.invalid, graph.name));
              if (Option.isSome(maybeProblem)) throw new ConvexError({ tag: "InvalidGraph", message: maybeProblem.value });
              return NULL;
            }),
          ),
          remove: mutationGeneric(recording("remove", () => NULL)),
          setBudgets: mutationGeneric(recording("setBudgets", () => NULL)),
          counts: queryGeneric(answering(countsOf)),
          overview: queryGeneric(answering(() => overviewOf(registered(), countsOf()))),
        }),
      [`./${name}/steps.ts`]: () =>
        Promise.resolve({ recentRuns: queryGeneric(answering((args) => (args["step"] === "write" ? server.recent.slice(0, Number(args["limit"])) : []))) }),
      [`./${name}/events.ts`]: () =>
        Promise.resolve({
          startTimerTurn: mutationGeneric(recording("startTimerTurn", () => NULL)),
          refuseTimerTurn: mutationGeneric(recording("refuseTimerTurn", () => NULL)),
          deliverResourceEvent: mutationGeneric(recording("deliverResourceEvent", () => ({ status: "started", taskId: "made" }))),
        }),
      [`./${name}/tasks.ts`]: () =>
        Promise.resolve({
          get: queryGeneric(answering(({ task }) => Option.getOrElse(Record.get(server.tasks, String(task)), () => NULL))),
          find: queryGeneric(recording("find", () => [{ taskId: "t1", fields: {} }])),
          create: mutationGeneric(recording("create", () => "made")),
          requeue: mutationGeneric(recording("requeue", () => NULL)),
          setFields: mutationGeneric(recording("setFields", () => NULL)),
          writeOther: mutationGeneric(recording("writeOther", () => server.writes)),
          subWorkflowTaskOf: queryGeneric(answering(({ entryIndex }) => Option.getOrElse(Record.get(server.recorded, String(entryIndex)), () => NULL))),
          recordSubWorkflowTask: mutationGeneric(recording("recordSubWorkflowTask", () => NULL)),
          subWorkflowTaskEnded: mutationGeneric(recording("subWorkflowTaskEnded", () => NULL)),
          moveToFront: mutationGeneric(recording("moveToFront", () => ({ moved: ["t1"], notWaiting: [] }))),
          sweepSubWorkflowSteps: mutationGeneric(recording("sweepSubWorkflowSteps", () => ({ restarted: 0, continued: 0 }))),
          unendedFirstSubWorkflowTaskOfNewestFlow: queryGeneric(recording("unendedFirstSubWorkflowTaskOfNewestFlow", () => server.newestFlowFirst)),
          waitsToBeTaken: queryGeneric(recording("waitsToBeTaken", () => server.waitsToBeTaken)),
        }),
      [`./${name}/retention.ts`]: () =>
        Promise.resolve({
          pruneNow: actionGeneric(recording("pruneNow", () => ({ runs: 1 }))),
          takeReleasedFiles: mutationGeneric(recording("takeReleasedFiles", releasedBatch)),
        }),
    });
  };
  register("review", () =>
    server.registered({ graph, version: "v", budgets: { agents: 1, cpu: 1 }, package: { name: "review-workflow", version: "1.0.0" } }, graph),
  );
  register("tally", () => ({ graph: tally.graph, version: "v", budgets: { agents: 0, cpu: 1 } }));

  /** A resource function of a connector, which answers that it did what it was asked, whatever it was asked. */
  const operation = (name: string) =>
    Option.match(server.maybeConnectorArgs, {
      onNone: () => actionGeneric(recording(name, () => ({ status: "found" }))),
      onSome: (args) => actionGeneric({ args, handler: recording(name, () => ({ status: "found" })) }),
    });
  app.registerComponent("compute", defineSchema({}), {
    "./compute/_generated/api.ts": nothing,
    "./compute/filesystems.ts": () => Promise.resolve({ get: operation("filesystems.get"), remove: operation("filesystems.remove") }),
  });
  app.registerComponent("github", defineSchema({}), {
    "./github/_generated/api.ts": nothing,
    "./github/repositories.ts": () =>
      Promise.resolve({ get: operation("repositories.get"), remove: operation("repositories.remove"), list: operation("repositories.list") }),
    "./github/organizations.ts": () => Promise.resolve({ get: operation("organizations.get") }),
  });
  app.registerComponent("models", defineSchema({}), {
    "./models/_generated/api.ts": nothing,
    "./models/inference.ts": () => Promise.resolve({ generate: operation("inference.generate") }),
    "./models/classifiers.ts": () => Promise.resolve({ classify: operation("classifiers.classify") }),
  });

  await app.run(async ({ db }) => {
    // A row is the code binding but for what it says, and stores an immutable id only where it says it does.
    for (const row of server.bindings) await db.insert("resourceBindings", { ...Struct.omit(BOUND.code, ["immutableId"]), ...row });
    for (const row of server.preparation) await db.insert("computePreparation", { organization: ORGANIZATION, mount: "compute", active: true, ...row });
    for (const row of server.claims)
      await db.insert("modelRunClaims", { workflow: "review", run: "r1", resource: "opus", connection: "models:a1", instance: "one", binding: OPUS, ...row });
    for (const row of server.launches)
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
    for (const row of server.spending) await db.insert("spendingLimit", { ...row });
  });

  /** The functions as one caller reaches them: with their token, or with none. The server's own code calls the internal ones. */
  const as = (maybeIdentity: Option.Option<object>) => {
    const credential = testCredential(maybeIdentity);
    const authenticated = (name: string, args: object) =>
      ["list", "requirements", "checkNeeds", "bind", "unbind", "modelGroups"].includes(name) ? { ...args, ...credential } : { ...args };
    return {
      read: (name: string, args: object = {}): Promise<unknown> => app.query(makeFunctionReference<"query">(`workflows:${name}`), authenticated(name, args)),
      change: (name: string, args: object = {}): Promise<unknown> =>
        app.mutation(makeFunctionReference<"mutation">(`workflows:${name}`), authenticated(name, args)),
      act: (name: string, args: object = {}): Promise<unknown> => app.action(makeFunctionReference<"action">(`workflows:${name}`), authenticated(name, args)),
    };
  };
  const rows = async () =>
    (await app.run(({ db }) => db.query("resourceBindings").withIndex("by_creation_time").take(256))).map(({ _id, _creationTime, ...row }) => row);
  /** Everything called of that name, in order. */
  const asked = (name: string): ReadonlyArray<unknown> => calls.filter((one) => one.name === name).map(({ args }) => args);
  return { app, calls, oldestTakeableCalls, asked, rows, as, ...as(Option.none()), owner: as(Option.some(owner)) };
};

/** What a refused call answers with. */
export const refused = (tag: string, message: string) => ({ data: { tag, message } });
