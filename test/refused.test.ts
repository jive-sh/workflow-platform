import { describe, expect, test } from "bun:test";
import { compileErrorsOf } from "./compile";
import { nth } from "./present";

/** What the types of this folder refuse: a mistake here never reaches a worker. What is refused when it runs too has a test of its own. */
const PREAMBLE = `
  import { Context, Effect, Option, pipe, Schema } from "effect"
  import type { ModelGroups } from "../model-groups"
  import { AgentRunner, RUN_DEFAULTS } from "./agent-runner"
  import { FileStore } from "./file-store"
  import * as TaskSchema from "./task-schema"
  import * as Workflow from "./workflow"
  import type { WorkflowPlatformClient } from "../../worker/platform-client"
  import { WORKER_DEFAULTS, workOnce } from "../../worker/worker"
  const Report = TaskSchema.make({ fields: Schema.Struct({
    machine: Schema.String,
    state: Schema.Literals(["open", "done"]),
    names: Schema.Array(Schema.String),
    tries: Schema.optionalKey(Schema.Number),
    size: Schema.Struct({ files: Schema.Number, note: Schema.NullOr(Schema.String) }),
  }) })
  const reporting = Workflow.stepsOf(Report)
  const checking = { ...Workflow.STEP_DEFAULTS, endStates: ["checked", "failed"] } as const
  const timed = { ...Workflow.WORKFLOW_DEFAULTS, name: "timed", task: Report, budgets: { agents: 0, cpu: 1 }, endStates: ["done"], steps: () => ({}), lines: [] } as const
  const tick = { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1 } as const
  const task = TaskSchema.make({ fields: Schema.Struct({}) })
  const groups = {
    drafting: { kind: "agent", choices: [{ resource: "primary", model: "opus" }] },
    revision: { kind: "agent", choices: [{ resource: "primary", model: "haiku" }] },
    checking: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
  } as const
  const resources = { primary: { provider: "agentic", type: "generative-inference" }, judge: { provider: "classifier", type: "classifier" } } as const
  const activity = { ...Workflow.ACTIVITY_DEFAULTS, title: "Check", description: "Classify the response." } as const
  const body = { ...Workflow.STEP_DEFAULTS, endStates: ["done"], run: function* () { return Workflow.outcome("done") } } as const
  const agent = { ...body, access: { ...Workflow.NO_ACCESS, services: [AgentRunner] } } as const
  const step = Workflow.stepsWithModelsOf(task, groups)
  const asksForAgents = function* () {
    const agents = yield* AgentRunner
    yield* agents.run({ ...RUN_DEFAULTS, prompt: "hello", files: [] })
    return Workflow.outcome("done")
  }
  const twoSteps = Workflow.make({ ...timed, task, events: {}, steps: () => ({
    ask: Workflow.stepsOf(task).code({ ...body, access: { ...Workflow.NO_ACCESS, services: [AgentRunner] }, run: asksForAgents }),
    file: Workflow.stepsOf(task).code({ ...body, access: { ...Workflow.NO_ACCESS, services: [FileStore] } }),
  }) })
  const working = { ...WORKER_DEFAULTS, worker: "w", workflows: [twoSteps], leaseMs: 1 } as const
  declare const given: Context.Context<WorkflowPlatformClient | FileStore>
  declare const agents: typeof AgentRunner.Service
`;

const returning = (outcome: string) => `reporting.code({ ...checking, run: function* () { return ${outcome} } })`;
const changing = (fields: string) => returning(`pipe(Workflow.outcome("checked"), Workflow.withFields(${fields}))`);

/** A worker given the organization's server and the file store, running workflows with one step that asks for an agent too. */
const workingWith = (options: string, more: string) => `Effect.runPromise(pipe(Effect.gen(() => workOnce(${options})), ${more}Effect.provideContext(given)))`;

const REFUSED = [
  { why: "the step has no such end state", code: returning('Workflow.outcome("chekced")'), says: '"chekced"' },
  { why: "the task has no such field", code: changing('{ machin: "a" }'), says: "machin" },
  { why: "the task has only one of these fields", code: changing('{ machine: "a", other: 1 }'), says: "other" },
  { why: "the field holds a text", code: changing("{ machine: 1 }"), says: "'string'" },
  { why: "the field has no such value", code: changing('{ state: "gone" }'), says: '"gone"' },
  { why: "part of a field is missing", code: changing("{ size: { files: 1 } }"), says: "note" },
  { why: "a field set to nothing is no way to leave it as it was", code: changing("{ machine: undefined }"), says: "undefined" },
  {
    why: "a wrong field stays wrong when a right one follows it",
    code: returning('pipe(Workflow.outcome("checked"), Workflow.withFields({ machine: 1 }), Workflow.withFields({ names: [] }))'),
    says: "'string'",
  },
  { why: "fields nobody named can't be checked", code: `const some: Record<string, unknown> = {}; ${changing("some")}`, says: "never" },
  { why: "nor can fields that may be missing", code: `const some: Partial<typeof Report.fields.Type> = {}; ${changing("some")}`, says: "undefined" },
  {
    why: "an item of the list lacks fields its task needs",
    code: returning('pipe(Workflow.outcome("checked"), Workflow.withListed([{ machine: "a" }]))'),
    says: "state, names, size",
  },
  {
    why: "a timer's turn names a field the task hasn't",
    code: 'Workflow.make({ ...timed, events: { tick: { ...tick, turnFields: Workflow.turnWith({ machin: "a" }) } } })',
    says: "machin",
  },
  {
    why: "a timer's turn gives a field another type",
    code: "Workflow.make({ ...timed, events: { tick: { ...tick, turnFields: Workflow.turnWith({ machine: 1 }) } } })",
    says: "'string'",
  },
  {
    why: "the step has no such outcome to label",
    code: 'Workflow.withOutcomeLabels(reporting.code({ ...checking, run: function* () { return Workflow.outcome("checked") } }), { gone: "Gone" })',
    says: "never",
  },
  {
    why: "a step without outcomes has no route, even on failure",
    code: 'step.code({ ...Workflow.STEP_DEFAULTS, endStates: [], run: function* () { return Workflow.outcome("wrong") } })',
    says: "Source has 0 element",
  },
  {
    why: "the return value can't widen the outcome's name",
    code: 'step.code({ ...Workflow.STEP_DEFAULTS, endStates: [{ id: "only", label: "Only outcome" }], run: function* () { return Workflow.outcome("wrong") } })',
    says: '"wrong"',
  },
  { why: "an agent step names its group", code: "step.agent(agent)", says: "modelGroup" },
  { why: "a decision names its group", code: "step.decision({ ...body, activity })", says: "modelGroup" },
  { why: "a decision can't run on a generation group", code: 'step.decision({ ...body, activity, modelGroup: "revision" })', says: '"revision"' },
  { why: "an agent can't run on a classifier", code: 'step.agent({ ...agent, modelGroup: "checking" })', says: '"checking"' },
  { why: "a group nobody declared", code: 'step.agent({ ...agent, modelGroup: "other" })', says: '"other"' },
  { why: "ordinary code can't choose a decision group", code: 'step.code({ ...body, modelGroup: "checking" })', says: "modelGroup" },
  {
    why: "a step without a declared group list has no agent to build",
    code: 'Workflow.stepsOf(task).agent({ ...agent, modelGroup: "drafting" })',
    says: "never",
  },
  { why: "a group has at least one choice", code: 'Workflow.stepsWithModelsOf(task, { empty: { kind: "agent", choices: [] } })', says: "Source has 0 element" },
  {
    why: "a classifier is no generation resource",
    code: 'const wrong = { wrong: { kind: "agent", choices: [{ resource: "judge", model: "jev" }] } } satisfies ModelGroups<typeof resources>; return wrong',
    says: '"judge"',
  },
  {
    why: "a step brought in names a group the workflow lacks",
    code: 'Workflow.make({ ...timed, task, resources, modelGroups: { revision: groups.revision }, events: {}, steps: () => ({ draft: step.agent({ ...agent, modelGroup: "drafting" }) }) })',
    says: '"drafting"',
  },
  {
    why: "a step that lists no services may not use the agent runner",
    code: 'step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], run: asksForAgents })',
    says: "AgentRunner",
  },
  {
    why: "nor may an agent's step that lists none",
    code: 'step.agent({ ...Workflow.STEP_DEFAULTS, modelGroup: "drafting", endStates: ["done"], run: asksForAgents })',
    says: "AgentRunner",
  },
  {
    why: "a step that lists the file store may not use the agent runner",
    code: 'step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], access: { ...Workflow.NO_ACCESS, services: [FileStore] }, run: asksForAgents })',
    says: "AgentRunner",
  },
  { why: "a worker isn't given the agent runner that a step of its workflow lists", code: workingWith("working", ""), says: "AgentRunner" },
  {
    why: "nor may it lack it when it never takes that step: which steps it takes is known only when it runs",
    code: workingWith('{ ...working, maybeSteps: Option.some([{ workflow: "timed", step: "file" }]) }', ""),
    says: "AgentRunner",
  },
];

const ACCEPTED = [
  { why: "a worker that is given all that its workflow's steps list", code: workingWith("working", "Effect.provideService(AgentRunner, agents), ") },
  {
    why: "each end state, with some of the task's fields, all of them or none",
    code: `reporting.code({ ...checking, run: function* ({ fields }) {
    if (fields.machine === "a") return Workflow.outcome("failed")
    if (fields.machine === "b") return pipe(Workflow.outcome("checked"), Workflow.withFields({ state: "done", tries: 1 }))
    if (fields.machine === "c") return pipe(Workflow.outcome("checked"), Workflow.withFields({ ...fields, size: { files: 1, note: null } }))
    return pipe(Workflow.outcome(fields.state === "open" ? "failed" : "checked"), Workflow.withNote("ok"), Workflow.withFields({ names: [...fields.names, "d"] }))
  } })`,
  },
  {
    why: "an outcome a helper made",
    code: `
    const helper = function* (): Effect.fn.Return<Workflow.StepOutcome<"checked", typeof Report.fields.Type>> { return Workflow.outcome("checked") }
    reporting.code({ ...checking, run: function* () { return pipe(yield* Effect.gen(helper), Workflow.withFields({ machine: "a" })) } })`,
  },
  {
    why: "a timer's turn that names some of the fields",
    code: 'Workflow.make({ ...timed, events: { tick: { ...tick, turnFields: Workflow.turnWith({ machine: "a", tries: 1 }) } } })',
  },
  {
    why: "a step that lists the agent runner uses it",
    code: 'step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], access: { ...Workflow.NO_ACCESS, services: [AgentRunner] }, run: asksForAgents })',
  },
];

describe("the compiler", () => {
  const errors = compileErrorsOf({ folder: "src/definition", preamble: PREAMBLE, snippets: [...ACCEPTED, ...REFUSED] });
  const errorsOf = (index: number) => nth(errors.ofSnippets, index);

  test("knows everything the snippets build on", () => {
    expect(errors.ofPreamble).toEqual([]);
  });
  test.each(ACCEPTED.map((snippet, index) => ({ ...snippet, index })))("takes $why", ({ index }) => {
    expect(errorsOf(index)).toEqual([]);
  });
  test.each(REFUSED.map((snippet, index) => ({ ...snippet, index: index + ACCEPTED.length })))("refuses: $why", ({ index, says }) => {
    expect(errorsOf(index).join("\n")).toContain(says);
  });
});
