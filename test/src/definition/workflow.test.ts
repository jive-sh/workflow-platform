import { describe, expect, test } from "bun:test";
import { Option, pipe, Schema } from "effect";
import { problemsOf, type ResourceDeclaration, versionOf } from "../../../src/graph";
import { AgentRunner, RUN_DEFAULTS } from "../../../src/definition/agent-runner";
import * as TaskSchema from "../../../src/definition/task-schema";
import * as Workflow from "../../../src/definition/workflow";
import { nth } from "../../present";

const Fn = TaskSchema.make({ fields: Schema.Struct({ name: Schema.String, inputs: Schema.String }) });
const modelGroups = { writing: { kind: "agent", choices: [{ resource: "writer", model: "test" }] } } as const;
const step = Workflow.stepsWithModelsOf(Fn, modelGroups);

/** Steps a package exports on their own, as a compiled diagram binds its elements to them. */
const gate = step.inputsChanged({
  ...Workflow.STEP_DEFAULTS,
  settledBy: ["written"],
  read: function* (task) {
    return task.fields.inputs;
  },
});
const write = step.agent({
  ...Workflow.STEP_DEFAULTS,
  modelGroup: "writing",
  endStates: ["written"],
  access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
  run: function* (task) {
    const agents = yield* AgentRunner;
    yield* agents.run({ ...RUN_DEFAULTS, prompt: `write ${task.fields.name}`, files: [] });
    return Workflow.outcome("written");
  },
});

describe("steps built outside a workflow", () => {
  test("go into a workflow as they are, their access and gate kept in its graph", () => {
    const workflow = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "exported",
      modelGroups,
      resources: { writer: { provider: "agentic", type: "generative-inference" } },
      task: Fn,
      endStates: ["written", "unchanged"],
      budgets: { agents: 1, cpu: 1 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: () => ({ gate, write }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "gate" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "gate", endState: "changed" }, to: { step: "write" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "gate", endState: "unchanged" }, to: { end: "unchanged" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "written" }, to: { end: "written" } },
      ],
    });
    expect(problemsOf(workflow.graph)).toEqual([]);
    expect(workflow.graph.steps).toEqual([
      { id: "gate", kind: "code", endStates: ["changed", "unchanged"], access: { services: [] }, inputsSettledBy: ["written"] },
      { id: "write", kind: "agent", modelGroup: "writing", endStates: ["written"], access: { services: ["AgentRunner"], resources: ["writer"] } },
    ]);
  });

  test("type their runs by what their access lists", () => {
    const usesAgents = function* () {
      const agents = yield* AgentRunner;
      yield* agents.run({ ...RUN_DEFAULTS, prompt: "hello", files: [] });
      return Workflow.outcome("done");
    };
    const declared = step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], access: { ...Workflow.NO_ACCESS, services: [AgentRunner] }, run: usesAgents });
    expect(declared.access).toEqual({ ...Workflow.NO_ACCESS, services: [AgentRunner] });
  });
});

describe("a task's schema", () => {
  interface Named {
    readonly name: string;
  }
  class Titled extends Schema.Class<Titled>("Titled")({ title: Schema.String }) {}
  const ends = { ...Workflow.STEP_DEFAULTS, endStates: ["done"] } as const;

  test("may be of a type that has a name, an interface or a class, and its steps get that type", () => {
    const Fields: Schema.Codec<Named> = Schema.Struct({ name: Schema.String });
    const named = Workflow.stepsOf(TaskSchema.make({ fields: Fields })).code({
      ...ends,
      run: function* ({ fields }) {
        return pipe(Workflow.outcome("done"), Workflow.withFields({ name: fields.name.trim() }));
      },
    });
    const titled = Workflow.stepsOf(TaskSchema.make({ fields: Titled })).code({
      ...ends,
      run: function* ({ fields }) {
        return pipe(Workflow.outcome("done"), Workflow.withNote(fields.title.trim()));
      },
    });
    expect([named.endStates, titled.endStates]).toEqual([["done"], ["done"]]);
  });
});

describe("a workflow's resources", () => {
  const run = function* () {
    return Workflow.outcome("done");
  };
  const made = ({ resources, uses }: { readonly resources: Readonly<Record<string, ResourceDeclaration>>; readonly uses: ReadonlyArray<string> }) =>
    Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "reviewed",
      task: Fn,
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      resources,
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({ read: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], access: { ...Workflow.NO_ACCESS, resources: uses }, run }) }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "read" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "read", endState: "done" }, to: { end: "done" } },
      ],
    });

  test("are in its graph, with the names each step's access uses", () => {
    const { graph } = made({ resources: { source: { provider: "git-host", type: "repository" } }, uses: ["source"] });
    expect(Option.fromUndefinedOr(graph.resources)).toEqual(Option.some({ source: { provider: "git-host", type: "repository" } }));
    expect(Option.fromUndefinedOr(nth(graph.steps, 0).access)).toEqual(Option.some({ services: [], resources: ["source"] }));
    expect(problemsOf(graph)).toEqual([]);
  });

  test("carry the permissions its steps use them with, and a declaration without any keeps the graph it had", () => {
    const { graph } = made({ resources: { source: { provider: "git-host", type: "repository", permissions: ["read", "write"] } }, uses: ["source"] });
    expect(Option.fromUndefinedOr(graph.resources)).toEqual(
      Option.some({ source: { provider: "git-host", type: "repository", permissions: ["read", "write"] } }),
    );
    expect(problemsOf(graph)).toEqual([]);
    expect(Option.fromUndefinedOr(made({ resources: { source: { provider: "git-host", type: "repository" } }, uses: ["source"] }).graph.resources)).toEqual(
      Option.some({ source: { provider: "git-host", type: "repository" } }),
    );
  });

  test("accept declared worker permissions and refuse malformed or duplicate permissions", () => {
    const problems = (resources: Readonly<Record<string, ResourceDeclaration>>) => problemsOf(made({ resources, uses: [] }).graph);
    expect(problems({ machines: { provider: "compute", type: "worker", permissions: ["run"] } })).toEqual([]);
    expect(problems({ source: { provider: "git-host", type: "repository", permissions: ["read all"] } })).toEqual([
      'resource source declares the permission "read all", which is not a word of letters, digits, underscores and hyphens',
    ]);
    expect(problems({ source: { provider: "git-host", type: "repository", permissions: ["read", "read"] } })).toEqual([
      "resource source declares a permission twice",
    ]);
  });

  test("leave a workflow that declares none the graph and version it had before they existed", () => {
    const before = {
      name: "reviewed",
      endStates: ["done"],
      events: [{ id: "arrive", kind: "task" as const }],
      steps: [{ id: "read", kind: "code" as const, endStates: ["done"], access: { services: [] } }],
      lines: [
        { id: "event.arrive>step.read", from: { event: "arrive" }, to: { step: "read" } },
        { id: "step.read.done>end.done", from: { step: "read", endState: "done" }, to: { end: "done" } },
      ],
      budgets: { agents: 0, cpu: 1 },
    };
    const { graph } = made({ resources: {}, uses: [] });
    expect(JSON.stringify(graph)).toBe(JSON.stringify(before));
    expect(versionOf(graph)).toBe(versionOf(before));
  });
});

describe("a workflow's graph", () => {
  const Machine = TaskSchema.make({ fields: Schema.Struct({ machine: Schema.String }) });
  const run = function* () {
    return Workflow.outcome("done");
  };
  const child = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "child",
    task: Machine,
    endStates: ["done", "waiting"],
    budgets: { agents: 0, cpu: 1 },
    events: {
      arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
      answered: { ...Workflow.EVENT_DEFAULTS, kind: "change", field: "machine", maybeResumes: Option.some("waiting") },
    },
    steps: (step) => ({ ask: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], run }) }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "ask" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "answered" }, to: { step: "ask" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "ask", endState: "done" }, to: { end: "done" } },
    ],
  });
  const review = { step: "check", revision: "machine", approval: "done", rejection: "again", failure: "again" };
  const parent = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "parent",
    task: Machine,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    maybeInProgress: Option.some({ limit: 1, maybePer: Option.some("machine" as const) }),
    maybeReview: Option.some(review),
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      child: step.workflow({ maybeActivity: Option.none(), workflow: child, returns: [] }),
      check: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeActivity: Option.some({ ...Workflow.ACTIVITY_DEFAULTS, title: "Check", description: "" }),
        maybeRetention: Option.some({ days: 3 }),
        endStates: ["again", "done"],
        run,
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "child" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "child", endState: "done" }, to: { step: "check" } },
      { from: { step: "check", endState: "again" }, to: { step: "check" }, maybeLimit: Option.some({ times: 2, giveUp: "done" } as const) },
      { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
    ],
  });

  test("holds each part its author declared, and has no key for one they left out", () => {
    const { graph } = parent;
    expect(problemsOf(graph)).toEqual([]);
    // A child's end that a change event resumes is no end of its step: the parent waits on while the child is parked there.
    expect(graph.steps).toEqual([
      { id: "child", kind: "workflow", workflow: { name: "child" }, endStates: ["done"] },
      {
        id: "check",
        kind: "code",
        activity: { title: "Check", description: "" },
        endStates: ["again", "done"],
        access: { services: [] },
        retention: { days: 3 },
      },
    ]);
    expect(graph.steps.map((graphStep) => Option.map(Option.fromUndefinedOr(graphStep.activity), Object.keys))).toEqual([
      Option.none(),
      Option.some(["title", "description"]),
    ]);
    expect(graph.lines.map((line) => Option.fromUndefinedOr(line.limit))).toEqual([
      Option.none(),
      Option.none(),
      Option.some({ times: 2, giveUp: "done" }),
      Option.none(),
    ]);
    expect(Option.fromUndefinedOr(graph.inProgress)).toEqual(Option.some({ limit: 1, per: "machine" }));
    expect(parent.maybeReview).toEqual(Option.some(review));
  });
});

describe("the package a workflow comes from", () => {
  const settings = {
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "packaged",
    modelGroups,
    resources: { writer: { provider: "agentic", type: "generative-inference", permissions: ["generate"] } },
    task: Fn,
    endStates: ["written"],
    budgets: { agents: 1, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: () => ({ write }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "written" }, to: { end: "written" } },
    ],
  } as const;
  const writing = { name: "jive-agentic-workflow-writing", version: "1.2.3", repository: "https://github.com/jive-sh/jive-agentic-workflow-writing" };

  test("is carried on its definition, for an organization to record when it registers it", () => {
    expect(Workflow.make({ ...settings, maybePackage: Option.some(writing) }).package).toEqual(Option.some(writing));
  });

  test("is none for a workflow defined outside a package build", () => {
    expect(Workflow.make(settings).package).toEqual(Option.none());
  });

  test("stays out of its graph, so a new release of its package with the same diagram keeps the version it runs", () => {
    expect(versionOf(Workflow.make({ ...settings, maybePackage: Option.some(writing) }).graph)).toEqual(
      versionOf(Workflow.make({ ...settings, maybePackage: Option.some({ ...writing, version: "1.2.4" }) }).graph),
    );
  });
});
