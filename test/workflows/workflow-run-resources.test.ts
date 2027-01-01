import { describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Struct } from "effect";
import { componentFunction } from "../../src/compute/component-function";
import { BOUND, CODE_ID, ORGANIZATION, SERVER, start, type Server } from "./workflow-server";

/** What a run may do with the resources its step lists: which it reaches, and the connector's function it calls on one. */
const running = { run: "r1", status: "running", workflow: "review", step: "write" };
const RUNNING: Server = { ...SERVER, runs: { r1: running } };
const CHOICE = { resource: "opus", model: "big", connector: "The claude" };
const GROUPS = {
  writer: {
    kind: "agent",
    choices: [
      { resource: "opus", model: "big" },
      { resource: "spare", model: "small" },
    ],
  },
  judging: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
};
/** A run that took the first model of its step's group, and one of a step that names its models without a group. */
const TAKEN: Server = {
  ...SERVER,
  maybeGroup: Option.some("writer"),
  groups: GROUPS,
  runs: { r1: { ...running, modelChoice: CHOICE } },
  claims: [{ model: "big" }],
};
const LEGACY: Server = { ...RUNNING, isAgent: true, claims: [{}] };
/** What a connector is told beside a call's own arguments: the organization, and nothing of who calls. */
const organization = ORGANIZATION;

/** What a run's call answers, and the connectors' functions it reached, in order. */
const call = async (server: Server, args: object) => {
  const { act, calls } = await start(server);
  const answer = await act("callResource", { workflow: "review", step: "write", run: "r1", ...args });
  return { answer, calls: calls.filter(({ name }) => name.includes(".")) };
};
const no = (reason: string) => ({ status: "refused", reason: expect.stringContaining(reason) });
const get = { resource: "code", module: "repositories", function: "get" };
const generate = { resource: "opus", module: "inference", function: "generate", args: { model: "big", prompt: "hello" } };
const classify = { resource: "judge", module: "classifiers", function: "classify", args: { state: { text: "turn" } } };

describe("a run's call", () => {
  test("runs the connector's function on the bound resource's immutable id, with the run's own arguments", async () => {
    for (const args of [{}, { args: { id: "acme/app" } }, { args: { id: "Acme/App" } }]) {
      expect(await call(RUNNING, { ...get, ...args })).toEqual({
        answer: { status: "found" },
        calls: [{ name: "repositories.get", args: { id: CODE_ID, connection: "g1", organization } }],
      });
    }
    const mixed = { ...RUNNING, bindings: [{ ...BOUND.code, instance: "Acme/App" }] };
    expect((await call(mixed, { ...get, args: { id: "acme/APP" } })).calls).toMatchObject([{ args: { id: CODE_ID } }]);
    expect((await call(RUNNING, classify)).calls).toEqual([
      { name: "classifiers.classify", args: { ...classify.args, id: "jev", connection: "a1", organization } },
    ]);
  });

  test("asks the organization's rule for the function on the connection its resource is bound to", async () => {
    const { act, asked } = await start(RUNNING);
    await act("callResource", { workflow: "review", step: "write", run: "r1", ...get, args: { id: "Acme/App" } });
    expect(asked("findResourceFunction")).toEqual([{ connection: "github:g1", module: "repositories", function: "get", args: { id: "Acme/App" } }]);
  });

  test("is refused, and reaches no connector, where the organization's rule lets no caller reach the function", async () => {
    const reason = "setup runs only through organization deploy setup.";
    expect(await call({ ...RUNNING, maybeFunctionRefusal: Option.some(reason) }, get)).toEqual({ answer: { status: "refused", reason }, calls: [] });
  });

  test("asks the model the run took, by its own instance", async () => {
    expect(await call(TAKEN, generate)).toEqual({
      answer: { status: "found" },
      calls: [{ name: "inference.generate", args: { ...generate.args, id: "one", connection: "a1", organization } }],
    });
    const { calls } = await call(LEGACY, { ...generate, args: { prompt: "hello", id: "two" } });
    expect(calls).toEqual([{ name: "inference.generate", args: { prompt: "hello", id: "one", connection: "a1", organization } }]);
  });

  test("asks the classifier the run took only as that model", async () => {
    const judged: Server = {
      ...TAKEN,
      maybeGroup: Option.some("judging"),
      lists: ["judge"],
      runs: { r1: { ...running, modelChoice: { resource: "judge", model: "jev", connector: "The claude" } } },
      claims: [
        { resource: "judge", instance: "jev", model: "jev", binding: { connection: "models:a1", provider: "classifier", type: "classifier", instance: "jev" } },
      ],
    };
    expect((await call(judged, classify)).calls).toEqual([
      { name: "classifiers.classify", args: { ...classify.args, id: "jev", connection: "a1", organization } },
    ]);
    expect(await call({ ...judged, claims: [] }, classify)).toEqual({ answer: no("the run did not take this inference resource"), calls: [] });
  });

  test("classifies with the organization's classifier an agent's step lists beside its group, on its binding and nothing else", async () => {
    expect((await call(TAKEN, classify)).calls).toEqual([
      { name: "classifiers.classify", args: { ...classify.args, id: "jev", connection: "a1", organization } },
    ]);
    for (const other of [{ function: "get" }, { args: { ...classify.args, id: "other" } }, { args: { ...classify.args, model: "other" } }]) {
      expect(await call(TAKEN, { ...classify, ...other })).toEqual({ answer: no(""), calls: [] });
    }
  });

  test("reads the filesystem its step is bound to, and does nothing else on a compute connector", async () => {
    const files = { resource: "data", module: "filesystems", function: "get" };
    for (const args of [{}, { args: { id: "pool/data" } }])
      expect((await call(RUNNING, { ...files, ...args })).calls).toEqual([
        { name: "filesystems.get", args: { id: "pool/data", connection: "c1", organization } },
      ]);
    for (const other of [{ args: { id: "pool/other" } }, { function: "remove", args: { id: "pool/data" } }, { module: "repositories" }]) {
      expect(await call(RUNNING, { ...files, ...other })).toEqual({
        answer: { status: "refused", reason: "A step can read only its bound filesystem." },
        calls: [],
      });
    }
  });

  const outside = "The requested operation is outside this resource binding.";
  test.each([
    { name: "another repository", args: { args: { id: "acme/other" } }, reason: outside },
    { name: "what the workflow doesn't declare to do", args: { function: "remove" }, reason: outside },
    { name: "every repository", args: { function: "list" }, reason: outside },
    { name: "another type of the same connector", args: { module: "organizations" }, reason: outside },
    { name: "a resource its step doesn't list", args: { resource: "judge" }, reason: "does not list the resource judge in its access" },
    { name: "a step the workflow doesn't have", args: { step: "gone" }, reason: "review has no step gone on this organization's server" },
    { name: "a run that has ended", args: { run: "r2" }, reason: "the resource call does not belong to the current run" },
    { name: "a run nobody knows", args: { run: "gone" }, reason: "the resource call does not belong to the current run" },
  ])("is refused for $name, and reaches no connector", async ({ args, reason }) => {
    const server = { ...RUNNING, lists: ["code"], runs: { r1: running, r2: { ...running, status: "ended" } } };
    expect(await call(server, { ...get, ...args })).toEqual({ answer: { status: "refused", reason: expect.stringContaining(reason) }, calls: [] });
  });

  test("generates with nothing but a model", async () => {
    expect(await call(RUNNING, { ...get, module: "inference", function: "generate" })).toEqual({
      answer: no("inference requires the run's selected model resource"),
      calls: [],
    });
  });

  test("is refused without a run", async () => {
    const { act, calls } = await start({ ...RUNNING, isAgent: true });
    const asked = { workflow: "review", step: "write" };
    expect(await act("callResource", { ...asked, ...get })).toEqual(no("resource calls require a running step"));
    expect(await act("callResource", { ...asked, ...generate })).toEqual(no("requires a running step's model selection"));
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "another model than the run took", server: TAKEN, args: { model: "small" }, reason: outside },
    { name: "no model by name", server: TAKEN, args: {}, reason: outside },
    { name: "another instance of it", server: TAKEN, args: { model: "big", id: "one" }, reason: outside },
    {
      name: "a model without room",
      server: { ...TAKEN, capacity: () => ({ available: false }) },
      args: { model: "big" },
      reason: "the claimed model is no longer authorized or available",
    },
    { name: "a model it never took", server: { ...LEGACY, claims: [] }, args: {}, reason: "the run did not take this inference resource" },
    {
      name: "a model of a run that has ended",
      server: { ...LEGACY, runs: { r1: { ...running, status: "ended" } } },
      args: {},
      reason: "the inference resource requires a live run of this step",
    },
    { name: "a model from a step that is no agent's", server: RUNNING, args: {}, reason: "inference requires the run's selected model resource" },
  ])("generates nothing for $name", async ({ server, args, reason }) => {
    expect(await call(server, { ...generate, args })).toEqual({ answer: { status: "refused", reason }, calls: [] });
  });
});

describe("what a run reaches", () => {
  const ofRun = async (server: Server, args: object) => (await start(server)).read("resourceOfRun", { workflow: "review", step: "write", run: "r1", ...args });
  const { workflow: _workflow, resource: _resource, ...code } = BOUND.code;
  const { workflow: _other, resource: _named, ...jev } = BOUND.judge;
  const opus = { connection: "models:a1", provider: "agentic", type: "generative-inference", instance: "one" };

  test("is what its step's resource is bound to, with the model it took", async () => {
    expect(await ofRun(RUNNING, { resource: "code" })).toEqual({ status: "bound", bound: code });
    expect(await ofRun(TAKEN, { resource: "opus" })).toEqual({ status: "bound", bound: opus, model: "big", modelInstance: "one" });
    expect(await ofRun(LEGACY, { resource: "opus" })).toEqual({ status: "bound", bound: opus, modelInstance: "one" });
    expect(await ofRun(RUNNING, { resource: "judge" })).toEqual({ status: "bound", bound: jev });
  });

  test("is no resource to generate with but the model it took", async () => {
    expect(await ofRun(RUNNING, { resource: "code", generation: true })).toEqual(no("inference requires the run's selected model resource"));
    expect(await ofRun(RUNNING, { resource: "opus" })).toEqual(no("inference requires the run's selected model resource"));
    expect(await ofRun(TAKEN, { resource: "spare" })).toEqual(no("the run did not take this inference resource"));
  });

  test.each([
    { name: "of another workflow", run: { ...running, workflow: "tally" } },
    { name: "of another step", run: { ...running, step: "check" } },
    { name: "that has ended", run: { ...running, status: "ended" } },
  ])("is nothing for a run $name", async ({ run }) => {
    expect(await ofRun({ ...RUNNING, runs: { r1: run } }, { resource: "code" })).toEqual(no("the resource call does not belong to the current run"));
  });

  test("is no classifier beside the model a run chose, unless its step names it", async () => {
    const chose = { ...RUNNING, runs: { r1: { ...running, modelChoice: CHOICE } } };
    expect(await ofRun(chose, { resource: "judge" })).toEqual(no("the resource call does not belong to the current run"));
    expect(await ofRun(chose, { resource: "code" })).toEqual({ status: "bound", bound: code });
  });

  test("is the organization's classifier an agent's step lists beside its group, as the model it is bound to", async () => {
    expect(await ofRun(TAKEN, { resource: "judge" })).toEqual({ status: "bound", bound: jev, model: "jev" });
  });

  const NOT_THE_RUNS = "the resource call does not belong to the current run";
  const NO_LONGER = "the classifier is no longer authorized or available";
  const WORKERS = "A worker-provided model has no connector operations.";
  const runOf = (run: object): Server => ({ ...TAKEN, runs: { r1: { ...running, modelChoice: CHOICE, ...run } } });
  const rebound = [...Object.values(BOUND).filter(({ resource }) => resource !== "judge"), { ...BOUND.judge, instance: "other" }];
  /** A step whose own group is the classifier's, with a run that took it, though not by a claim of it. */
  const judging: Server = { ...runOf({ modelChoice: { resource: "judge", model: "jev", connector: "The claude" } }), maybeGroup: Option.some("judging") };
  test.each([
    { name: "to generate with", server: TAKEN, args: { generation: true }, reason: "inference requires the run's selected model resource" },
    { name: "for a run nobody knows", server: TAKEN, args: { run: "gone" }, reason: NOT_THE_RUNS },
    { name: "for a run that has ended", server: runOf({ status: "ended" }), args: {}, reason: NOT_THE_RUNS },
    { name: "for a run of another step", server: runOf({ step: "check" }), args: {}, reason: NOT_THE_RUNS },
    { name: "while its model has no room", server: { ...TAKEN, capacity: () => ({ available: false }) }, args: {}, reason: NO_LONGER },
    { name: "once it is bound to a model the workflow doesn't choose", server: { ...TAKEN, bindings: rebound }, args: {}, reason: NO_LONGER },
    { name: "where the organization declares it the worker's", server: { ...TAKEN, workerModels: ["judge"] }, args: {}, reason: WORKERS },
    { name: "that its step's own group chooses from", server: judging, args: {}, reason: "the run did not take this inference resource" },
  ])("is no classifier beside an agent's group $name", async ({ server, args, reason }) => {
    expect(await ofRun(server, { resource: "judge", ...args })).toEqual(no(reason));
  });

  const claim = (more: object) => [{ model: "big", binding: { ...opus, ...more } }];
  test.each([
    { name: "connection", claims: claim({ connection: "models:a2" }) },
    { name: "instance", claims: claim({ instance: "two" }) },
    { name: "provider", claims: claim({ provider: "classifier" }) },
    { name: "type", claims: claim({ type: "classifier" }) },
    { name: "pin", claims: claim({ immutableId: "x" }) },
  ])("is no model whose $name changed after the run took it", async ({ claims }) => {
    expect(await ofRun({ ...TAKEN, claims }, { resource: "opus" })).toEqual(no("the inference resource binding changed after the run took it"));
  });

  test.each([
    { name: "the run chose another resource's", server: { ...TAKEN, runs: { r1: { ...running, modelChoice: { ...CHOICE, resource: "spare" } } } } },
    {
      name: "the run chose the same of another resource's",
      server: {
        ...TAKEN,
        groups: {
          writer: {
            kind: "agent",
            choices: [
              { resource: "opus", model: "big" },
              { resource: "spare", model: "big" },
            ],
          },
        },
        runs: { r1: { ...running, modelChoice: { ...CHOICE, resource: "spare" } } },
      },
    },
    { name: "neither the run nor the claim names one", server: { ...TAKEN, runs: { r1: running }, claims: [{}] } },
    { name: "the run chose none of a step without a group", server: { ...LEGACY, claims: [{ model: "big" }] } },
    { name: "the run chose another", server: { ...TAKEN, runs: { r1: { ...running, modelChoice: { ...CHOICE, model: "small" } } } } },
    { name: "the run chose none", server: { ...TAKEN, runs: { r1: running } } },
    { name: "the claim names none", server: { ...TAKEN, claims: [{}] } },
    { name: "the run is another workflow's", server: { ...TAKEN, runs: { r1: { ...running, workflow: "tally", modelChoice: CHOICE } } } },
    { name: "its step names no group any more", server: { ...TAKEN, maybeGroup: Option.none(), isAgent: true } },
    { name: "its group is gone", server: { ...TAKEN, groups: Record.remove(GROUPS, "writer") } },
  ])("is no model where $name", async ({ server }) => {
    expect(await ofRun(server, { resource: "opus" })).toEqual(no("the claimed model is no longer authorized or available"));
  });

  test("is no model of a run of another step", async () => {
    expect(await ofRun({ ...TAKEN, runs: { r1: { ...running, step: "check", modelChoice: CHOICE } } }, { resource: "opus" })).toEqual(
      no("the inference resource requires a live run of this step"),
    );
  });
});

describe("what only the platform refuses, where its connectors refuse nothing", () => {
  const reached = (calls: ReadonlyArray<{ readonly name: string; readonly args: unknown }>) => calls.filter(({ name }) => name.includes("."));
  const ask = (args: object = {}) => ({ workflow: "review", step: "write", run: "r1", ...get, ...args });
  const outside = "The requested operation is outside this resource binding.";

  test("is a repository renamed since the deploy, which it reaches by its bound id, never one that took its old name", async () => {
    // GitHub renamed the repository bound as acme/app, whose id the deploy read, to acme/new, and another took acme/app.
    const { act, calls } = await start(RUNNING);
    for (const args of [{}, { args: { id: "acme/app" } }]) expect(await act("callResource", ask(args))).toEqual({ status: "found" });
    expect(await act("callResource", ask({ args: { id: "acme/new" } }))).toEqual(no(outside));
    expect(reached(calls)).toEqual([
      { name: "repositories.get", args: { id: CODE_ID, connection: "g1", organization } },
      { name: "repositories.get", args: { id: CODE_ID, connection: "g1", organization } },
    ]);
  });

  test("is a repository bound without the immutable id its type has, until a deploy reads it", async () => {
    const server = { ...RUNNING, bindings: [Struct.omit(BOUND.code, ["immutableId"])] };
    expect(await call(server, get)).toEqual({ answer: no("and none is stored: deploy the organization, which reads it"), calls: [] });
  });

  test("follows a binding changed while its step runs, and refuses one taken away", async () => {
    const { act, change, owner, calls } = await start(RUNNING);
    expect(await act("callResource", ask())).toEqual({ status: "found" });
    const docs = { resource: "code", connection: "github:g2", instance: "acme/docs", immutableId: "202" };
    await change("bindResources", { workflow: "review", bindings: [docs] });
    expect(await act("callResource", ask())).toEqual({ status: "found" });
    await owner.change("unbind", { workflow: "review", resource: "code" });
    expect(await act("callResource", ask())).toEqual(no("is unbound: the organization bound it to nothing"));
    expect(reached(calls)).toEqual([
      { name: "repositories.get", args: { id: CODE_ID, connection: "g1", organization } },
      { name: "repositories.get", args: { id: "202", connection: "g2", organization } },
    ]);
  });

  test.each([
    { name: "a connection that is no longer the organization's", binding: { connection: "github:gone" }, reason: "is no longer one of the organization's" },
    {
      name: "a binding of another type than the workflow now declares",
      binding: { provider: "agentic", type: "generative-inference" },
      reason: "the workflow now declares a git-host repository",
    },
  ])("is $name", async ({ binding, reason }) => {
    expect(await call({ ...RUNNING, bindings: [{ ...BOUND.code, ...binding }] }, get)).toEqual({ answer: no(reason), calls: [] });
  });
});

describe("a connector of another release", () => {
  /** What a connector's functions take before `jive-abstract-connector` 0.35: the caller whose grant it checks. */
  const BEFORE = { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }), id: v.string() };
  /** What they take from then on: the organization, and nothing of who calls. */
  const SINCE = { connection: v.string(), organization: v.string(), id: v.string() };

  test("that checks grants refuses this platform's call for its arguments, and does nothing", async () => {
    const { act, calls } = await start({ ...RUNNING, maybeConnectorArgs: Option.some(BEFORE) });
    await expect(act("callResource", { workflow: "review", step: "write", run: "r1", ...get })).rejects.toThrow(/caller|organization/);
    expect(calls.filter(({ name }) => name.includes("."))).toEqual([]);
  });

  test("that checks none takes this platform's call, and refuses 6.x's, which names the workflow as its caller", async () => {
    const { act } = await start({ ...RUNNING, maybeConnectorArgs: Option.some(SINCE) });
    expect(await act("callResource", { workflow: "review", step: "write", run: "r1", ...get })).toEqual({ status: "found" });
    // 6.13.1's `runResourceCaller` called the connector with these arguments.
    const before = { id: "acme/app", connection: "g1", caller: { holder: "workflow:review", organization: ORGANIZATION } };
    const reference = componentFunction<"action">(componentsGeneric(), { mount: "github", module: "repositories", name: "get" });
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/platform.ts": () => Promise.resolve({ call: actionGeneric(async (ctx) => ctx.runAction(reference, before)) }),
    });
    app.registerComponent("github", defineSchema({}), {
      "./github/_generated/api.ts": () => Promise.resolve({}),
      "./github/repositories.ts": () => Promise.resolve({ get: actionGeneric({ args: SINCE, handler: async () => ({ status: "found" }) }) }),
    });
    await expect(app.action(makeFunctionReference<"action">("platform:call"))).rejects.toThrow(/caller|organization/);
  });
});
