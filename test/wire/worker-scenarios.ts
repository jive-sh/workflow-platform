import { Effect, Option, pipe, Record, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ActivityUsage } from "../../src/activity";
import { AgentRunFailed, AgentRunner, type AgentRunInput, type IAgentRunner } from "../../src/definition/agent-runner";
import { FileStore, type IFileStore } from "../../src/definition/file-store";
import { type IProgramBuild, ProgramBuild } from "../../src/definition/program-build";
import { optionalField } from "../../src/optional-field";
import { ComputeWorkerEnvironment, organizationWorkerPlatform, runComputeWorker } from "../../worker/compute-worker";
import { type IWorkflowPlatformClient, type WorkerModelOffer, WorkflowPlatformClient } from "../../worker/platform-client";
import { workOnce, type WorkResult, workUntilIdle, WORKER_DEFAULTS } from "../../worker/worker";
import { type Entry } from "./backend";
import { type Answers, bareClient, type Organization, organization, TOKEN, URL_OF_ROUTES, wholeClient } from "./organization";
import { choosing, choosingWithoutGroups, computing, working } from "./worker-workflows";
import { jsonNull } from "../nulls";
import { PLATFORM_VERSION } from "../../src/platform-version";

/**
 * Everything a worker sends an organization and gives a step, one scenario per kind of step. worker-transcript.json holds
 * the expected requests and step inputs.
 */

const spend = { fresh: 1, cacheWrite: 2, cacheRead: 3, output: 4, requests: 1, costUsd: 0.25 };

/** What a run reports of its charges, by its prompt. Any other run reports none. */
const PRICES: Readonly<Record<string, ReadonlyArray<ActivityUsage>>> = {
  priced: [{ provider: "p", model: "m", unit: "usd", value: 0.25 }],
  "priced at nothing": [],
};
/** An organization's agent runner. It writes down what it is bound to, and asks for text through the resource it is given. */
const agentRunner = (server: Organization): IAgentRunner => ({
  *run() {
    return yield* Effect.fail(new AgentRunFailed({ cause: "the runner isn't bound to a resource" }));
  },
  maybeForResource: Option.some(({ maybeModel, ...bound }) => ({
    maybeForResource: Option.none(),
    *run(input: AgentRunInput) {
      const generate = { module: "inference", function: "generate", args: { prompt: input.prompt, model: "the runner's own" } };
      server.note("the runner is bound to", { ...bound, ...optionalField("model", maybeModel), resources: "calls" });
      for (const resource of [bound.resource, "judge"]) {
        const answered = yield* Effect.result(Effect.gen(() => bound.resources.call({ ...generate, resource })));
        server.note(`the runner calls ${resource}`, Result.isSuccess(answered) ? { answered: answered.success } : { failed: answered.failure.message });
      }
      return {
        maybeUsage: Record.get(PRICES, input.prompt),
        output: "text",
        agent: `agent of ${input.prompt}`,
        transcript: { name: `${input.prompt}.json`, ref: "r" },
        stoppedAtTurnLimit: false,
        spend,
      };
    },
  })),
});
const programBuild: IProgramBuild = {
  *build() {
    return yield* Effect.succeed({ linked: true, functions: { total: 9, compiled: 4, failing: 0, excluded: 0 }, failure: Option.none() });
  },
  *compileUnit() {
    return yield* Effect.succeed({ compiles: true, error: Option.none() });
  },
};
/** The worker's own store of files, which a run without one of its own uses. */
const fileStore = (server: Organization, ref: string): IFileStore => ({
  *write({ name, bytes }) {
    server.note(`${ref} keeps ${name}`, new TextDecoder().decode(bytes));
    return yield* Effect.succeed({ name, ref });
  },
  *read(file) {
    server.note(`${ref} reads ${file.name}`, file);
    return yield* Effect.succeed(new TextEncoder().encode("stored"));
  },
});

type Work = Effect.fn.Return<WorkResult, unknown, WorkflowPlatformClient | FileStore | AgentRunner | ProgramBuild>;
/** Runs a worker on a client of the organization with every service there is, and writes down how it ended. */
const ran = async (server: Organization, what: string, client: IWorkflowPlatformClient, work: () => Work) => {
  const result = await Effect.runPromise(
    pipe(
      Effect.result(Effect.gen(work)),
      Effect.provideService(WorkflowPlatformClient, client),
      Effect.provideService(FileStore, fileStore(server, "the worker's store")),
      Effect.provideService(AgentRunner, agentRunner(server)),
      Effect.provideService(ProgramBuild, programBuild),
    ),
  );
  server.note(what, Result.isSuccess(result) ? summary(result.success) : { refused: String(result.failure) });
};
const summary = (result: WorkResult) => (result._tag === "Idle" ? result : { run: result.taken.run, outcome: result.outcome });

const files = [
  { name: "report.json", ref: "r0" },
  { name: "kept.txt", ref: "r1" },
];
const given = (does: string, n = "1") => ({
  id: "t1",
  fields: { does, n },
  files,
  notes: [
    { workflow: "w", step: "s", note: "n", at: 1 },
    { workflow: "w", note: "m", at: 2, by: { workflow: "v", step: "u", task: "t0" } },
  ],
});
const worker = "worker-1";
const leaseMs = 3_600_000;

/** Answers `take` with these, one at a time, and then with nothing to take. */
const handing = (taken: ReadonlyArray<unknown>, more: Answers = {}): Answers => {
  const waiting = [...taken];
  return { take: () => waiting.shift(), complete: () => jsonNull, fail: () => jsonNull, budgets: () => [], ...more };
};

const comment = {
  id: "c1",
  author: { kind: "person", account: "a" },
  text: "why?",
  createdAt: 1,
  reactions: [{ emoji: "e", by: { kind: "agent", agent: "a" } }],
};
const reply = { ...comment, id: "c2", author: { kind: "agent", agent: "a", workflow: "w", run: "r" }, editedAt: 3 };
const whole: Answers = {
  findTasks: (args) => {
    if (JSON.stringify(args).includes("secret")) throw new Error("not one it may read");
    return [
      { taskId: "t5", workflow: "next", fields: { x: 1 }, files, notes: [], at: { line: "l" } },
      { taskId: "t6", workflow: "next", fields: jsonNull, files: [], notes: [], at: { end: "e" } },
    ];
  },
  claimKey: (args) => {
    const sent = JSON.stringify(args);
    if (sent.includes("refused")) throw new Error("step act of working may not write tasks of working");
    return sent.includes("theirs") ? { kind: "heldByOther", taskId: "t7", at: { step: "s" } } : { kind: "held" };
  },
  commentGet: (args) =>
    JSON.stringify(args).includes("gone")
      ? jsonNull
      : {
          place: { workflow: "w", version: { kind: "proposal", ref: "b" }, element: "e", link: "l", graph: jsonNull },
          conversation: "c1",
          comment,
          comments: [comment, reply],
        },
  commentReact: () => jsonNull,
  commentReply: () => ({ comment: "c3", created: true }),
  commentEdit: () => jsonNull,
  resourceCall: (args) => {
    if (JSON.stringify(args).includes("delete")) throw new Error("the binding doesn't let it");
    return { status: "found" };
  },
};

const bound = (connection: string, instance: string) => ({ connection, provider: "git-host", type: "repository", instance });
const act = {
  run: "run-1",
  workflow: "working",
  step: "act",
  resources: { source: bound("c1", "i1"), local: bound("worker", "i2"), other: bound("c2", "i3") },
};
const does = [
  "nothing",
  "everything",
  "empty lists",
  "fails",
  "dies",
  "an outside service",
  "an outside service without a time",
  "reads tasks",
  "comments",
  "calls resources",
  "builds",
  "keeps files",
];

/** A step's code: each thing it can return, fail with or ask for. */
const codeSteps = async () => {
  const server = organization(
    handing(
      does.map((one) => ({ ...act, task: given(one) })),
      whole,
    ),
  );
  for (const one of does) {
    await ran(server, `the worker ran ${one}`, wholeClient(), () => workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], leaseMs }));
  }
  return server;
};

/** The steps the platform makes itself: a list's sync, and the gate of a turn's inputs. */
const builtSteps = async () => {
  const taken = [
    { run: "run-1", workflow: "working", step: "sync", task: given("sync") },
    { run: "run-2", workflow: "working", step: "sync", task: given("sync", "0") },
    { run: "run-3", workflow: "working", step: "changed", task: given("x") },
    { run: "run-4", workflow: "working", step: "changed", task: given("x"), lastFingerprint: "f1" },
    { run: "run-5", workflow: "working", step: "changed", task: given("x"), lastFingerprint: "f0" },
  ];
  const server = organization(handing(taken));
  for (const { run } of taken) {
    await ran(server, `the worker ran ${run}`, wholeClient(), () => workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], leaseMs }));
  }
  return server;
};

/** What an organization says before a step can run: nothing to take, no budget, a step this worker hasn't, a refused report. */
const taking = async () => {
  const budgets = (value: unknown): Answers => ({ budgets: () => value });
  const none = { workflow: "working", budgets: { agents: 1, cpu: 0 } };
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<unknown>, Answers]> = [
    ["nothing waits", [], {}],
    ["its workflow has no budget", [{ ...act, task: given("nothing") }], budgets([none])],
    ["another workflow has no budget", [{ ...act, task: given("nothing") }], budgets([{ ...none, workflow: "other" }])],
    ["its workflow isn't registered", [{ ...act, task: given("nothing") }], budgets([{ workflow: "working", budgets: jsonNull }])],
    [
      "the budgets can't be read",
      [{ ...act, task: given("nothing") }],
      {
        budgets: () => {
          throw new Error("no answer");
        },
      },
    ],
    ["the budgets make no sense", [{ ...act, task: given("nothing") }], budgets([{ workflow: 1 }])],
    ["it is given a workflow it hasn't", [{ ...act, workflow: "other", task: given("nothing") }], {}],
    ["it is given a step it hasn't", [{ ...act, step: "other", task: given("nothing") }], {}],
    ["it is given fields that aren't the task's", [{ ...act, task: { ...given("nothing"), fields: { does: 1 } } }], {}],
    [
      "its end state is refused",
      [{ ...act, task: given("everything") }],
      {
        complete: () => {
          throw new Error("no such end state");
        },
      },
    ],
  ];
  const entries: Array<Entry> = [];
  for (const [what, taken, more] of cases) {
    const server = organization(handing(taken, more));
    await ran(server, `the worker ran when ${what}`, wholeClient(), () => workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], leaseMs }));
    server.close();
    entries.push(...server.entries);
  }
  const server = organization(
    handing([
      { ...act, task: given("everything") },
      { run: "run-2", workflow: "working", step: "changed", task: given("x") },
    ]),
  );
  const steps = [
    { workflow: "working", step: "changed" },
    { workflow: "other", step: "act" },
  ];
  await ran(server, "a worker of one step ran", wholeClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], maybeSteps: Option.some(steps), leaseMs }),
  );
  await ran(server, "a worker of one step ran again", wholeClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], maybeSteps: Option.some(steps), leaseMs }),
  );
  await ran(server, "a worker of no step ran", wholeClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], maybeSteps: Option.some([]), leaseMs }),
  );
  await ran(server, "a worker of an organization without comments ran", bareClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], leaseMs }),
  );
  server.note("the last scenario", "ends");
  return { ...server, entries: [...entries, ...server.entries] };
};

/** Files kept per run, where the worker is told a store for each. */
const runFiles = async () => {
  const taken = ["everything", "keeps files"].map((one) => ({ ...act, task: given(one) }));
  const server = organization(handing(taken));
  const fileStoreOf = ({ run, task }: { readonly run: string; readonly task: { readonly id: string } }) =>
    fileStore(server, `the store of ${run} and ${task.id}`);
  await ran(server, "it ran", wholeClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], leaseMs, maybeFileStoreOf: Option.some(fileStoreOf) }),
  );
  await ran(server, "it ran", wholeClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server)], leaseMs, maybeFileStoreOf: Option.some(fileStoreOf) }),
  );
  return server;
};

const generation = { connection: "c1", provider: "agentic", type: "generative-inference", instance: "i1" };
const classification = { connection: "c3", provider: "classifier", type: "classifier", instance: "jev" };
const choice = { resource: "primary", model: "writer", connector: "Main" };
const bindings = { primary: generation, spare: { ...generation, connection: "c2" }, judge: classification, source: bound("c4", "i4"), unlisted: generation };
const write = { run: "run-1", workflow: "choosing", step: "write", task: given("unpriced"), modelChoice: choice, resources: bindings };
const decide = { ...write, step: "decide", modelChoice: { resource: "judge", model: "jev", connector: "Judge" } };
const local = { ...bindings, primary: { ...generation, connection: "worker", instance: "writer" }, judge: { ...classification, connection: "worker" } };
const withPrimary = (more: Readonly<Record<string, string>>) => ({ ...write, resources: { ...bindings, primary: { ...generation, ...more } } });
const withoutPrimary = Object.fromEntries(Object.entries(bindings).filter(([name]) => name !== "primary"));

/** Every selection a worker may be told, and the ones it must refuse. */
const selections: Readonly<Record<string, object>> = {
  "a choice": write,
  "a choice priced at nothing": { ...write, task: given("priced at nothing") },
  "the second choice": { ...write, modelChoice: { ...choice, resource: "spare", model: "editor" } },
  "a choice and its own resource": { ...write, modelResource: "primary" },
  "a choice and another resource": { ...write, modelResource: "spare" },
  "a choice of a model the group hasn't": { ...write, modelChoice: { ...choice, model: "editor" } },
  "a choice without a model": { ...write, modelChoice: { ...choice, model: " " } },
  "a choice of a resource the step doesn't list": { ...write, modelChoice: { ...choice, resource: "unlisted" } },
  "a choice of a classifier for a writer": { ...write, modelChoice: { resource: "judge", model: "jev", connector: "Judge" } },
  "a choice whose connector is a path": { ...write, modelChoice: { ...choice, connector: "/private" } },
  "a choice without a binding": { ...write, resources: withoutPrimary },
  "a choice bound to every instance": withPrimary({ instance: "*" }),
  "a choice bound to a blank instance": withPrimary({ instance: " " }),
  "a choice bound through a blank connection": withPrimary({ connection: " " }),
  "a choice bound to another provider": withPrimary({ provider: "classifier" }),
  "a choice bound to another type": withPrimary({ type: "classifier" }),
  "a choice on this machine, which offers none": { ...write, resources: local },
  "a decision": decide,
  "a decision bound to another model": { ...decide, resources: { ...bindings, judge: { ...classification, instance: "other" } } },
  "a decision chosen as a writer": { ...decide, modelChoice: choice },
};
const choosingModels = async () => {
  const server = organization(handing(Object.values(selections), whole));
  for (const what of Object.keys(selections)) {
    await ran(server, `the worker ran ${what}`, wholeClient(), () => workOnce({ ...WORKER_DEFAULTS, worker, workflows: [choosing(server)], leaseMs }));
  }
  const server2 = organization(handing([write], {}));
  // An organization that has no resource call can't let a runner reach its resource.
  await ran(server2, "a worker of an organization without resource calls ran", bareClient(), () =>
    workOnce({ ...WORKER_DEFAULTS, worker, workflows: [choosing(server2)], leaseMs }),
  );
  return { ...server, entries: [...server.entries, ...server2.entries] };
};

/** A package built before groups: the organization names the resource, or none. */
const withoutGroups = async () => {
  const taken = { run: "run-1", workflow: "choosing", step: "write", task: given("unpriced"), resources: bindings };
  const cases: Readonly<Record<string, object>> = {
    "a resource": { ...taken, modelResource: "primary" },
    "no resource": taken,
    "a resource the step doesn't list": { ...taken, modelResource: "unlisted" },
    "a resource that writes nothing": { ...taken, modelResource: "judge" },
    "a resource without a binding": { ...taken, modelResource: "primary", resources: {} },
    "a resource and no bindings": { ...taken, modelResource: "primary", resources: withoutPrimary },
    "a resource on this machine": { ...taken, modelResource: "primary", resources: local },
    "a choice": { ...taken, modelChoice: choice },
  };
  const server = organization(handing(Object.values(cases), whole));
  for (const what of Object.keys(cases)) {
    await ran(server, `the worker ran ${what}`, wholeClient(), () =>
      workOnce({ ...WORKER_DEFAULTS, worker, workflows: [choosingWithoutGroups(server)], leaseMs }),
    );
  }
  return server;
};

const writer: WorkerModelOffer = { ...choice, available: true };
const judge: WorkerModelOffer = { resource: "judge", model: "jev", connector: "Judge", available: true };
/** What a machine with models of its own offers, and which offers let it run a choice bound to itself. */
const offers: Readonly<Record<string, ReadonlyArray<WorkerModelOffer>>> = {
  "both models": [writer, judge],
  "readings of every kind": [
    {
      ...writer,
      windows: [
        { window: "5h", remainingPercent: 40, resetsAt: 5 },
        { window: "week", remainingPercent: 0, resetsAt: -1 },
        { window: "/path", remainingPercent: 1 },
      ],
      plan: "Max",
    },
    { ...judge, windows: [], plan: "a@b" },
    { ...writer, resource: "spare", model: "editor", windows: [], plan: "" },
  ],
  "a model the workflow hasn't": [writer, judge, { ...writer, model: "other" }, { ...writer, resource: "unlisted" }, { ...writer, connector: "/path" }],
  "no writer": [judge],
  "a writer that isn't available": [{ ...writer, available: false }, judge],
  "a writer of another connector": [{ ...writer, connector: "Other" }, judge],
  "no classifier": [writer],
  "a classifier that isn't available": [writer, { ...judge, available: false }],
  nothing: [],
};
const offeringModels = async () => {
  const names = Object.keys(offers);
  const server = organization(
    handing(
      [...names.map(() => ({ ...write, resources: local })), { ...write, resources: { ...local, judge: classification } }, { ...decide, resources: local }],
      whole,
    ),
  );
  const offering = (offered: ReadonlyArray<WorkerModelOffer>) =>
    function* () {
      return yield* Effect.succeed(offered);
    };
  for (const [what, offered] of Object.entries(offers)) {
    await ran(server, `a worker offering ${what} ran`, wholeClient(), () =>
      workOnce({ ...WORKER_DEFAULTS, worker, workflows: [working(server), choosing(server)], leaseMs, maybeModelOffers: Option.some(offering(offered)) }),
    );
  }
  for (const what of ["a writer beside a classifier elsewhere", "a decision here"]) {
    await ran(server, `a worker ran ${what}`, wholeClient(), () =>
      workOnce({ ...WORKER_DEFAULTS, worker, workflows: [choosing(server)], leaseMs, maybeModelOffers: Option.some(offering([writer, judge])) }),
    );
  }
  return server;
};

const environment = (more: object): ComputeWorkerEnvironment =>
  Schema.decodeUnknownSync(ComputeWorkerEnvironment)({
    JIVE_ORGANIZATION_URL: "https://organization.example",
    JIVE_ORGANIZATION_SITE_URL: URL_OF_ROUTES,
    JIVE_WORKER_MODULE: "workers",
    JIVE_ORG_SESSION_TOKEN: TOKEN,
    JIVE_WORKER_ID: "compute:one",
    JIVE_WORKFLOW: "computing",
    JIVE_WORKFLOW_MODULE: "a-package/workflows",
    JIVE_COMPUTE_RESOURCE: "machines",
    // What the launcher puts there since 6.3.0: the server's platform version, which the worker must run too.
    JIVE_PLATFORM_VERSION: PLATFORM_VERSION,
    ...more,
  });
/** A machine's worker, from its environment on: its token on every request, and its files under its run. */
const computeWorker = async () => {
  const taken = ["run-1", "run-2"].map((run) => ({
    run,
    workflow: "computing",
    step: "onMachine",
    task: { ...given("x"), files: [{ name: "in.txt", ref: "r" }] },
  }));
  const server = organization(handing([...taken, jsonNull, ...taken], whole));
  const cases = {
    "a machine": {},
    "a machine of one step": { JIVE_COMPUTE_STEP: "onMachine" },
    "a machine of a step the workflow hasn't": { JIVE_COMPUTE_STEP: "other" },
    "a machine of a workflow the package hasn't": { JIVE_WORKFLOW: "other" },
    "a machine of another resource": { JIVE_COMPUTE_RESOURCE: "other" },
  };
  for (const [what, more] of Object.entries(cases)) {
    const env = environment(more);
    const result = await Effect.runPromise(
      pipe(
        Effect.result(
          Effect.gen(() =>
            runComputeWorker({ environment: env, importWorkflowModule: async () => ({ version: 1, nothing: jsonNull, computing: computing(server) }) }),
          ),
        ),
        Effect.provideService(WorkflowPlatformClient, organizationWorkerPlatform(env)),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
    server.note(`${what} ran`, Result.isSuccess(result) ? { runs: result.success } : { refused: String(result.failure) });
  }
  return server;
};

/** Until nothing is left, across two workflows. */
const untilIdle = async () => {
  const server = organization(handing([{ ...act, task: given("nothing") }, write, decide], whole));
  await Effect.runPromise(
    pipe(
      Effect.gen(() => workUntilIdle({ ...WORKER_DEFAULTS, worker, workflows: [working(server), choosing(server)], leaseMs })),
      Effect.map((results) => server.note("it ran", results.map(summary))),
      Effect.provideService(WorkflowPlatformClient, wholeClient()),
      Effect.provideService(FileStore, fileStore(server, "the worker's store")),
      Effect.provideService(AgentRunner, agentRunner(server)),
      Effect.provideService(ProgramBuild, programBuild),
    ),
  );
  return server;
};

export const workerScenarios: Readonly<Record<string, () => Promise<Organization>>> = {
  codeSteps,
  builtSteps,
  taking,
  runFiles,
  choosingModels,
  withoutGroups,
  offeringModels,
  computeWorker,
  untilIdle,
};
