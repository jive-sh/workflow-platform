import { Effect, Option, Record, Result, Schema, Struct, pipe } from "effect";
import { AgentRunner, RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { FileStore } from "../../src/definition/file-store";
import { OutsideServiceUnavailable } from "../../src/definition/outside-service";
import { ProgramBuild } from "../../src/definition/program-build";
import { Resources } from "../../src/definition/resources";
import * as TaskSchema from "../../src/definition/task-schema";
import { FIND_DEFAULTS, Tasks } from "../../src/definition/tasks";
import * as Workflow from "../../src/definition/workflow";
import { type CommentConversation, type WorkflowComment, WorkflowComments } from "../../src/definition/workflow-comments";
import type { BoundResource } from "../../src/graph";
import { optionalField } from "../../src/optional-field";
import type { Organization } from "./organization";

/**
 * The workflows the worker's transcript runs. The steps are written as an author writes them; what a step does is named by
 * its task's `does`, and what it is given and gets back is written down beside what the organization receives.
 */

const task = TaskSchema.make({ fields: Schema.Struct({ does: Schema.String, n: Schema.NumberFromString }) });
const bytes = (text: string) => new TextEncoder().encode(text);

/** A conversation in the JSON a step of 4.3.0 was given. */
const asSent = (conversation: CommentConversation) => {
  const comment = ({ maybeEditedAt, ...rest }: WorkflowComment) => ({ ...rest, ...optionalField("editedAt", maybeEditedAt) });
  return { ...conversation, comment: comment(conversation.comment), comments: conversation.comments.map(comment) };
};
/** What a step is told of its resources, as 4.3.0 said it: nothing where there are none. */
const boundTo = (resources: Readonly<Record<string, BoundResource>>) => (Record.isEmptyReadonlyRecord(resources) ? {} : { resources });
/** Writes down what a call answered or why it failed, and goes on. */
const tried = <A, E extends { readonly message: string }, R>(server: Organization, what: string, call: () => Effect.fn.Return<A, E, R>) =>
  Effect.map(Effect.result(Effect.gen(call)), (result) =>
    server.note(what, Result.isSuccess(result) ? { answered: result.success } : { failed: result.failure.message }),
  );

/** A workflow of one code step that uses every service, and one that syncs a list. */
export const working = (server: Organization) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "working",
    task,
    endStates: ["finished"],
    budgets: { agents: 0, cpu: 1 },
    resources: { source: { provider: "git-host", type: "repository" }, local: { provider: "git-host", type: "repository" } },
    events: {
      arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
      tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1000, turnFields: Workflow.turnWith({ does: "sync", n: "0" }) },
      items: { ...Workflow.EVENT_DEFAULTS, kind: "list", key: "does", leftAs: "finished" },
    },
    steps: (step) => ({
      act: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done", "other"],
        access: {
          ...Workflow.NO_ACCESS,
          services: [FileStore, ProgramBuild, WorkflowComments, Resources],
          tasks: { read: ["working", "next"], write: ["working", "next"] },
          resources: ["source", "local"],
        },
        run: function* (given) {
          server.note("the step is given", {
            ...Struct.pick(given, ["taskId", "fields", "files", "notes"]),
            ...optionalField("lastFingerprint", given.lastFingerprint),
            ...boundTo(given.resources),
          });
          switch (given.fields.does) {
            case "everything":
              return pipe(
                Workflow.outcome("done"),
                Workflow.withFields({ n: 2 }),
                Workflow.withFiles([
                  { name: "report.json", bytes: bytes("{}") },
                  { name: "new.txt", bytes: bytes("new") },
                ]),
                Workflow.withUsed({
                  ...Workflow.NOTHING_USED,
                  childCpuSeconds: 1.5,
                  compiles: 2,
                  usage: [{ provider: "p", model: "m", unit: "usd", value: 0.5 }],
                }),
                Workflow.withNote("all of it"),
                Workflow.withFingerprint("f2"),
                Workflow.withOthers([
                  Workflow.writeTo({ taskId: "t2", note: "only a note" }),
                  pipe(
                    Workflow.writeTo({ taskId: "t3", note: "with everything" }),
                    Workflow.inWorkflow("next"),
                    Workflow.settingFields({ x: 1 }),
                    Workflow.addingFiles([{ name: "other.txt", bytes: bytes("other") }]),
                    Workflow.requeuedBy("arrive"),
                  ),
                  pipe(Workflow.writeTo({ taskId: "t4", note: "without files" }), Workflow.addingFiles([])),
                ]),
              );
            case "empty lists":
              return pipe(
                Workflow.outcome("other"),
                Workflow.withFields({}),
                Workflow.withFiles([]),
                Workflow.withUsed({ ...Workflow.NOTHING_USED }),
                Workflow.withNote(""),
                Workflow.withOthers([]),
              );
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
              yield* tried(server, "tasks of its own workflow", () => tasks.find({ ...FIND_DEFAULTS, limit: 1 }));
              yield* tried(server, "tasks of another", () =>
                tasks.find({ maybeWorkflow: Option.some("next"), maybeWhere: Option.some({ x: 1 }), maybeAt: Option.some({ step: "s" }), limit: 2 }),
              );
              yield* tried(server, "tasks of one it may not read", () =>
                tasks.find({ ...FIND_DEFAULTS, maybeWorkflow: Option.some("secret"), maybeAt: Option.some({ inFrontOf: "s" }), limit: 3 }),
              );
              yield* tried(server, "a key it holds", () => tasks.claimKey({ key: "mine", takeOverFrom: [] }));
              yield* tried(server, "a key another task holds", () => tasks.claimKey({ key: "theirs", takeOverFrom: ["finished"] }));
              yield* tried(server, "a key it may not claim", () => tasks.claimKey({ key: "refused", takeOverFrom: [] }));
              return Workflow.outcome("done");
            }
            case "comments": {
              const comments = yield* WorkflowComments;
              const read = function* (comment: string) {
                return asSent(yield* comments.get({ comment }));
              };
              yield* tried(server, "a comment", () => read("c1"));
              yield* tried(server, "a comment that isn't there", () => read("gone"));
              yield* tried(server, "a reaction", () => comments.react({ comment: "c1", agent: "a", emoji: "e", on: true }));
              yield* tried(server, "a reply", () => comments.reply({ conversation: "c1", agent: "a", text: "t", key: "k" }));
              yield* tried(server, "an edit", () => comments.edit({ comment: "c2", text: "u" }));
              return Workflow.outcome("done");
            }
            case "calls resources": {
              const resources = yield* Resources;
              const get = { module: "repositories", function: "get" };
              yield* tried(server, "a call with arguments", () => resources.call({ ...get, resource: "source", args: { id: "x" } }));
              yield* tried(server, "a call without arguments", () => resources.call({ ...get, resource: "source", args: {} }));
              yield* tried(server, "a call the organization refuses", () => resources.call({ ...get, function: "delete", resource: "source", args: {} }));
              yield* tried(server, "a call of a resource it doesn't list", () => resources.call({ ...get, resource: "other", args: {} }));
              yield* tried(server, "a call of a resource on the machine", () => resources.call({ ...get, resource: "local", args: {} }));
              return Workflow.outcome("done");
            }
            case "builds": {
              const build = yield* ProgramBuild;
              yield* tried(server, "a build", () => build.build({ changedFunctions: ["f"] }));
              yield* tried(server, "a unit", () => build.compileUnit({ address: 1 }));
              return pipe(Workflow.outcome("done"), Workflow.withUsed({ ...Workflow.NOTHING_USED, compiles: 1 }));
            }
            case "keeps files": {
              const store = yield* FileStore;
              yield* tried(server, "a file is kept", () => store.write({ name: "a.txt", bytes: bytes("a") }));
              yield* tried(server, "a file is read", function* () {
                return new TextDecoder().decode(yield* store.read({ name: "a.txt", ref: "r" }));
              });
              return Workflow.outcome("done");
            }
            default:
              return Workflow.outcome("done");
          }
        },
      }),
      sync: step.syncList({
        ...Workflow.STEP_DEFAULTS,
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
        ...Workflow.STEP_DEFAULTS,
        settledBy: ["finished"],
        read: function* (given) {
          return `f${given.fields.n}`;
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "act" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "tick" }, to: { step: "sync" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "items" }, to: { step: "changed" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "act", endState: "done" }, to: { end: "finished" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "act", endState: "other" }, to: { end: "finished" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "sync", endState: "synced" }, to: { end: "finished" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "changed", endState: "changed" }, to: { step: "act" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "changed", endState: "unchanged" }, to: { end: "finished" } },
    ],
  });

const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
const classification = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;

/** A workflow whose agent step chooses between two writers and may ask a classifier, and whose decision step uses it. */
export const choosing = (server: Organization) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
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
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      write: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "writing",
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner, Resources], resources: ["primary", "spare", "judge", "source"] },
        run: function* (given) {
          server.note("the step is given", {
            ...optionalField("modelChoice", given.maybeModelChoice),
            ...boundTo(given.resources),
          });
          const runner = yield* AgentRunner;
          yield* runner.run({ ...RUN_DEFAULTS, prompt: given.fields.does, files: [] });
          yield* runner.run({ ...RUN_DEFAULTS, prompt: "priced", files: [] });
          const resources = yield* Resources;
          for (const resource of ["primary", "spare", "judge", "source"]) {
            yield* tried(server, `it calls ${resource}`, () =>
              resources.call({ resource, module: "inference", function: "generate", args: { prompt: "p", model: "mine" } }),
            );
          }
          return Workflow.outcome("done");
        },
      }),
      decide: step.decision({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "judging",
        activity: { ...Workflow.ACTIVITY_DEFAULTS, title: "Decide", description: "Decides" },
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [Resources] },
        run: function* () {
          const resources = yield* Resources;
          yield* tried(server, "it classifies", () => resources.call({ resource: "judge", module: "classifiers", function: "classify", args: { text: "t" } }));
          yield* tried(server, "it generates", () => resources.call({ resource: "judge", module: "inference", function: "generate", args: {} }));
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { step: "decide" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "decide", endState: "done" }, to: { end: "finished" } },
    ],
  });

/** The same workflow as a package built before model groups made it: the step only lists the resources it may write with. */
export const choosingWithoutGroups = (server: Organization) => {
  const made = choosing(server);
  return {
    ...made,
    graph: { ...Struct.omit(made.graph, ["modelGroups"]), steps: made.graph.steps.map((step) => Struct.omit(step, ["modelGroup"])) },
    runnableSteps: Record.map(made.runnableSteps, (step) => ({ ...step, maybeModelGroup: Option.none() })),
  };
};

/** A workflow whose only step runs on a compute resource's machine. */
export const computing = (server: Organization) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "computing",
    task,
    endStates: ["finished"],
    budgets: { agents: 0, cpu: 1 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      onMachine: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [FileStore], resources: ["machines"] },
        run: function* (given) {
          const store = yield* FileStore;
          for (const file of given.files) {
            yield* tried(server, "a file is read", function* () {
              return new TextDecoder().decode(yield* store.read(file));
            });
          }
          return pipe(Workflow.outcome("done"), Workflow.withFiles([{ name: "result.txt", bytes: bytes("result") }]));
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "done" }, to: { end: "finished" } },
    ],
  });
