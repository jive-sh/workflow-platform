import { Effect, Option, Record, Result, Schema, Struct } from "effect";
import { AgentRunner } from "../../src/definition/agent-runner";
import { FileStore } from "../../src/definition/file-store";
import { OutsideServiceUnavailable } from "../../src/definition/outside-service";
import { ProgramBuild } from "../../src/definition/program-build";
import { Resources } from "../../src/definition/resources";
import * as TaskSchema from "../../src/definition/task-schema";
import { Tasks } from "../../src/definition/tasks";
import * as Workflow from "../../src/definition/workflow";
import { WorkflowComments } from "../../src/definition/workflow-comments";
import { optionalField } from "../../src/optional-field";
import type { Organization } from "./organization";

/**
 * The workflows the worker's transcript runs. The steps are written as an author writes them; what a step does is named by
 * its task's `does`, and what it is given and gets back is written down beside what the organization receives.
 */

const task = TaskSchema.make({ fields: Schema.Struct({ does: Schema.String, n: Schema.NumberFromString }) });
const bytes = (text: string) => new TextEncoder().encode(text);

/** Writes down what a call answered or why it failed, and goes on. */
const tried = <A, E extends { readonly message: string }, R>(server: Organization, what: string, call: () => Effect.fn.Return<A, E, R>) =>
  Effect.map(Effect.result(Effect.gen(call)), (result) =>
    server.note(what, Result.isSuccess(result) ? { answered: result.success } : { failed: result.failure.message }),
  );

/** A workflow of one code step that uses every service, and one that syncs a list. */
export const working = (server: Organization) =>
  Workflow.make({
    name: "working",
    task,
    endStates: ["finished"],
    budgets: { agents: 0, cpu: 1 },
    resources: { source: { provider: "git-host", type: "repository" }, local: { provider: "git-host", type: "repository" } },
    events: {
      arrive: { kind: "task" },
      tick: { kind: "timer", everyMs: 1000, fields: { does: "sync", n: "0" } },
      items: { kind: "list", key: "does", leftAs: "finished" },
    },
    steps: (step) => ({
      act: step.code({
        endStates: ["done", "other"],
        access: {
          services: [FileStore, ProgramBuild, WorkflowComments, Resources],
          tasks: { read: ["working", "next"], write: ["working", "next"] },
          resources: ["source", "local"],
        },
        run: function* (given) {
          server.note("the step is given", {
            ...Struct.pick(given, ["taskId", "fields", "files", "notes"]),
            ...optionalField("lastFingerprint", given.lastFingerprint),
            ...optionalField("resources", Option.fromUndefinedOr(given.resources)),
          });
          switch (given.fields.does) {
            case "everything":
              return {
                endState: "done",
                fields: { n: 2 },
                files: [
                  { name: "report.json", bytes: bytes("{}") },
                  { name: "new.txt", bytes: bytes("new") },
                ],
                used: { childCpuSeconds: 1.5, compiles: 2, usage: [{ provider: "p", model: "m", unit: "usd", value: 0.5 }] },
                note: "all of it",
                fingerprint: "f2",
                others: [
                  { taskId: "t2", note: "only a note" },
                  {
                    workflow: "next",
                    taskId: "t3",
                    note: "with everything",
                    fields: { x: 1 },
                    files: [{ name: "other.txt", bytes: bytes("other") }],
                    requeue: { event: "arrive" },
                  },
                  { taskId: "t4", note: "without files", files: [] },
                ],
              };
            case "empty lists":
              return { endState: "other", fields: {}, files: [], used: {}, note: "", others: [] };
            case "fails":
              return yield* Effect.fail(new Error("the step broke"));
            case "dies":
              throw new Error("the step died");
            case "an outside service":
              return yield* Effect.fail(new OutsideServiceUnavailable({ service: "s", reason: "a limit", retryAt: Option.some(5) }));
            case "an outside service without a time":
              return yield* Effect.fail(new OutsideServiceUnavailable({ service: "s", reason: "a limit", retryAt: Option.none() }));
            case "reads tasks": {
              const tasks = yield* Tasks;
              yield* tried(server, "tasks of its own workflow", () => tasks.find({ limit: 1 }));
              yield* tried(server, "tasks of another", () => tasks.find({ workflow: "next", where: { x: 1 }, at: { step: "s" }, limit: 2 }));
              yield* tried(server, "tasks of one it may not read", () => tasks.find({ workflow: "secret", at: { inFrontOf: "s" }, limit: 3 }));
              return { endState: "done" };
            }
            case "comments": {
              const comments = yield* WorkflowComments;
              yield* tried(server, "a comment", () => comments.get({ comment: "c1" }));
              yield* tried(server, "a comment that isn't there", () => comments.get({ comment: "gone" }));
              yield* tried(server, "a reaction", () => comments.react({ comment: "c1", agent: "a", emoji: "e", on: true }));
              yield* tried(server, "a reply", () => comments.reply({ conversation: "c1", agent: "a", text: "t", key: "k" }));
              yield* tried(server, "an edit", () => comments.edit({ comment: "c2", text: "u" }));
              return { endState: "done" };
            }
            case "calls resources": {
              const resources = yield* Resources;
              const get = { module: "repositories", function: "get" };
              yield* tried(server, "a call with arguments", () => resources.call({ ...get, resource: "source", args: { id: "x" } }));
              yield* tried(server, "a call without arguments", () => resources.call({ ...get, resource: "source" }));
              yield* tried(server, "a call the organization refuses", () => resources.call({ ...get, function: "delete", resource: "source" }));
              yield* tried(server, "a call of a resource it doesn't list", () => resources.call({ ...get, resource: "other" }));
              yield* tried(server, "a call of a resource on the machine", () => resources.call({ ...get, resource: "local" }));
              return { endState: "done" };
            }
            case "builds": {
              const build = yield* ProgramBuild;
              yield* tried(server, "a build", () => build.build({ changedFunctions: ["f"] }));
              yield* tried(server, "a unit", () => build.compileUnit({ address: 1 }));
              return { endState: "done", used: { compiles: 1 } };
            }
            case "keeps files": {
              const store = yield* FileStore;
              yield* tried(server, "a file is kept", () => store.write({ name: "a.txt", bytes: bytes("a") }));
              yield* tried(server, "a file is read", function* () {
                return new TextDecoder().decode(yield* store.read({ name: "a.txt", ref: "r" }));
              });
              return { endState: "done" };
            }
            default:
              return { endState: "done" };
          }
        },
      }),
      sync: step.syncList({
        list: "items",
        read: function* (given) {
          return given.fields.n === 0
            ? []
            : [
                { does: "one", n: 1 },
                { does: "two", n: 2 },
              ];
        },
      }),
      changed: step.inputsChanged({
        settledBy: ["finished"],
        read: function* (given) {
          return `f${given.fields.n}`;
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "act" } },
      { from: { event: "tick" }, to: { step: "sync" } },
      { from: { event: "items" }, to: { step: "changed" } },
      { from: { step: "act", endState: "done" }, to: { end: "finished" } },
      { from: { step: "act", endState: "other" }, to: { end: "finished" } },
      { from: { step: "sync", endState: "synced" }, to: { end: "finished" } },
      { from: { step: "changed", endState: "changed" }, to: { step: "act" } },
      { from: { step: "changed", endState: "unchanged" }, to: { end: "finished" } },
    ],
  });

const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
const classification = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;

/** A workflow whose agent step chooses between two writers and may ask a classifier, and whose decision step uses it. */
export const choosing = (server: Organization) =>
  Workflow.make({
    name: "choosing",
    task,
    endStates: ["finished"],
    budgets: { agents: 1, cpu: 1 },
    resources: { primary: generation, spare: generation, unlisted: generation, judge: classification, source: { provider: "git-host", type: "repository" } },
    modelGroups: {
      writing: {
        kind: "agent",
        choices: [
          { resource: "primary", model: "writer" },
          { resource: "spare", model: "editor" },
        ],
      },
      judging: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
    },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      write: step.agent({
        modelGroup: "writing",
        endStates: ["done"],
        access: { services: [AgentRunner, Resources], resources: ["primary", "spare", "judge", "source"] },
        run: function* (given) {
          server.note("the step is given", {
            ...optionalField("modelChoice", Option.fromUndefinedOr(given.modelChoice)),
            ...optionalField("resources", Option.fromUndefinedOr(given.resources)),
          });
          const runner = yield* AgentRunner;
          yield* runner.run({ prompt: given.fields.does, files: [] });
          yield* runner.run({ prompt: "priced", files: [] });
          const resources = yield* Resources;
          for (const resource of ["primary", "spare", "judge", "source"]) {
            yield* tried(server, `it calls ${resource}`, () =>
              resources.call({ resource, module: "inference", function: "generate", args: { prompt: "p", model: "mine" } }),
            );
          }
          return { endState: "done" };
        },
      }),
      decide: step.code({
        modelGroup: "judging",
        activity: { kind: "decision", title: "Decide", description: "Decides" },
        endStates: ["done"],
        access: { services: [Resources] },
        run: function* () {
          const resources = yield* Resources;
          yield* tried(server, "it classifies", () => resources.call({ resource: "judge", module: "classifiers", function: "classify", args: { text: "t" } }));
          yield* tried(server, "it generates", () => resources.call({ resource: "judge", module: "inference", function: "generate", args: {} }));
          return { endState: "done" };
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "write" } },
      { from: { step: "write", endState: "done" }, to: { step: "decide" } },
      { from: { step: "decide", endState: "done" }, to: { end: "finished" } },
    ],
  });

/** The same workflow as a package built before model groups made it: the step only lists the resources it may write with. */
export const choosingWithoutGroups = (server: Organization) => {
  const made = choosing(server);
  return {
    ...made,
    graph: { ...Struct.omit(made.graph, ["modelGroups"]), steps: made.graph.steps.map((step) => Struct.omit(step, ["modelGroup"])) },
    runnableSteps: Record.map(made.runnableSteps, (step) => Struct.omit(step, ["modelGroup"])),
  };
};

/** A workflow whose only step runs on a compute resource's machine. */
export const computing = (server: Organization) =>
  Workflow.make({
    name: "computing",
    task,
    endStates: ["finished"],
    budgets: { agents: 0, cpu: 1 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      onMachine: step.code({
        endStates: ["done"],
        access: { services: [FileStore], resources: ["machines"] },
        run: function* (given) {
          const store = yield* FileStore;
          for (const file of given.files) {
            yield* tried(server, "a file is read", function* () {
              return new TextDecoder().decode(yield* store.read(file));
            });
          }
          return { endState: "done", files: [{ name: "result.txt", bytes: bytes("result") }] };
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "onMachine" } },
      { from: { step: "onMachine", endState: "done" }, to: { end: "finished" } },
    ],
  });
