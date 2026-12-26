import { expect, test } from "bun:test"
import { Schema, Option } from "effect"
import { problemsOf, versionOf } from "../graph"
import { modelGroupDeclarationProblems, type ModelGroups } from "../model-groups"
import { AgentRunner } from "./agent-runner"
import * as TaskSchema from "./task-schema"
import * as Workflow from "./workflow"

const task = TaskSchema.make({ fields: Schema.Struct({}) })
const generation = { provider: "agentic", type: "generative-inference" } as const
const resources = {
  primary: generation, spare: generation,
  judge: { provider: "classifier", type: "classifier" },
  files: { provider: "git-host", type: "repository" },
} as const
const groups = {
  drafting: { kind: "agent", title: "Drafting", choices: [
    { resource: "primary", model: "opus" },
    { resource: "spare", model: "opus" },
    { resource: "spare", model: "haiku" },
  ] },
  revision: { kind: "agent", choices: [{ resource: "spare", model: "haiku" }] },
  checking: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
} as const satisfies ModelGroups<typeof resources>
const activity = { ...Workflow.ACTIVITY_DEFAULTS, title: "Check", description: "Classify the response." } as const
const body = { ...Workflow.STEP_DEFAULTS, endStates: ["done"], run: function* () { return Workflow.outcome("done") } } as const
const agent = { ...body, access: { ...Workflow.NO_ACCESS, services: [AgentRunner], resources: ["files"] } } as const
const definition = {
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review", task, resources, modelGroups: groups, endStates: ["finished"],
  budgets: { agents: 1, cpu: 1 }, events: { start: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
} as const

const workflow = Workflow.make({
  ...definition,
  steps: step => ({
    draft: step.agent({ ...agent, modelGroup: "drafting" }),
    repeat: step.agent({ ...agent, modelGroup: "drafting" }),
    revise: step.agent({ ...agent, modelGroup: "revision" }),
    check: step.decision({ ...body, activity, modelGroup: "checking" }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "start" }, to: { step: "draft" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "done" }, to: { step: "repeat" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "repeat", endState: "done" }, to: { step: "revise" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "revise", endState: "done" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "finished" } },
  ],
})

test("the graph and runnable grant exactly the selected group's resources and explicit step resources", () => {
  const { graph, runnableSteps } = workflow
  expect(problemsOf(graph)).toEqual([])
  expect<unknown>(graph.modelGroups).toEqual(groups)
  expect(graph.steps.map(step => step.modelGroup)).toEqual(["drafting", "drafting", "revision", "checking"])
  expect(graph.steps.map(step => step.access?.resources)).toEqual([
    ["primary", "spare", "files"], ["primary", "spare", "files"], ["spare", "files"], ["judge"],
  ])
  for (const step of graph.steps) {
    expect(runnableSteps[step.id]?.maybeModelGroup).toEqual(Option.fromUndefinedOr(step.modelGroup))
    expect(runnableSteps[step.id]?.access.resources).toEqual(step.access?.resources)
  }
  const changed = structuredClone(graph)
  changed.modelGroups!["drafting"]!.choices.reverse()
  expect(versionOf(changed)).not.toBe(versionOf(graph))
})

test("a standalone step must use a compatible named group, including when imported by a workflow", () => {
  const step = Workflow.stepsWithModelsOf(task, groups)
  const invalidDeclarations = () => {
    // @ts-expect-error agent group is required
    step.agent(agent)
    // @ts-expect-error decision group is required
    step.decision({ ...body, activity })
    // @ts-expect-error a decision cannot run on a generation group
    step.decision({ ...body, activity, modelGroup: "revision" })
    // @ts-expect-error an agent cannot run on a classifier
    step.agent({ ...agent, modelGroup: "checking" })
    // @ts-expect-error group not declared
    step.agent({ ...agent, modelGroup: "other" })
    // @ts-expect-error ordinary code cannot choose a decision group
    step.code({ ...body, modelGroup: "checking" })
    // @ts-expect-error a step without a declared group list has no agent to build
    Workflow.stepsOf(task).agent({ ...agent, modelGroup: "drafting" })
    // @ts-expect-error choices must be nonempty
    Workflow.stepsWithModelsOf(task, { empty: { kind: "agent", choices: [] } })
    // @ts-expect-error a classifier is not a generation resource
    const wrong = { wrong: { kind: "agent", choices: [{ resource: "judge", model: "jev" }] } } satisfies ModelGroups<typeof resources>
    return wrong
  }
  void invalidDeclarations
  const draft = step.agent({ ...agent, modelGroup: "drafting" })
  // @ts-expect-error imported step names a group absent from the receiving workflow
  const invalidImport = () => Workflow.make({ ...definition, modelGroups: { revision: groups.revision }, steps: () => ({ draft }), lines: [] })
  expect(invalidImport).toThrow("requires a declared agent model group")
  expect(Option.isNone(step.code(body).maybeModelGroup)).toBe(true)
  expect(Option.isNone(step.code({ ...body, maybeActivity: Option.some({ ...activity, kind: "human" }) }).maybeModelGroup)).toBe(true)
})

test("untyped workflow declarations fail before a worker can run them", () => {
  const step = Workflow.stepsWithModelsOf(task, groups)
  const assemble = (modelGroups: unknown, maybeModelGroup: Option.Option<string>) => Reflect.apply(Workflow.make, Workflow, [{
    ...definition, modelGroups, lines: [],
    steps: () => ({ write: { ...step.agent({ ...agent, modelGroup: "drafting" }), maybeModelGroup } }),
  }])
  expect(() => assemble({}, Option.none())).toThrow("requires a declared agent model group")
  expect(() => assemble(groups, Option.some("checking"))).toThrow("requires a declared agent model group")
  expect(() => assemble(groups, Option.some("constructor"))).toThrow("requires a declared agent model group")
  const declared = (choices: unknown) => assemble({ drafting: { kind: "agent", choices } }, Option.some("drafting"))
  expect(() => declared([])).toThrow("at least one choice")
  expect(() => declared([{ resource: "files", model: "test" }])).toThrow("agentic/generative-inference")
  expect(() => declared([{ resource: "absent", model: "test" }])).toThrow("agentic/generative-inference")
  expect(() => declared([{ resource: "primary", model: " " }])).toThrow("must name a model")
  expect(() => declared([groups.drafting.choices[0], groups.drafting.choices[0]])).toThrow("twice")
})

test("registration validates group references and access while pre-group serialized workflows stay readable", () => {
  const graph = structuredClone(workflow.graph)
  graph.steps[0]!.access!.resources = ["primary"]
  expect(problemsOf(graph)).toContain("step draft lacks access to model resource spare")
  delete graph.modelGroups
  expect(problemsOf(graph)).toContain("agent step draft requires a declared agent model group")
  for (const step of graph.steps) delete step.modelGroup
  expect(problemsOf(graph)).toEqual([])
})

test("the compiler gets errors scoped to the owning group and step before access is projected", () => {
  const check = { id: "check", kind: "code", maybeActivityKind: Option.some("decision"), maybeModelGroup: Option.some("checking") }
  const draft = { id: "draft", kind: "agent", maybeActivityKind: Option.none(), maybeModelGroup: Option.some("checking") }
  const checking = { kind: "decision", maybeTitle: Option.none() }
  expect(modelGroupDeclarationProblems({ resources, modelGroups: { checking: { ...checking, choices: groups.checking.choices } }, steps: [check] })).toEqual([])
  const problems = modelGroupDeclarationProblems({
    resources, modelGroups: { checking: { ...checking, choices: [{ resource: "primary", model: "jev" }] } }, steps: [check, draft],
  })
  expect(problems).toEqual([
    { maybeStep: Option.none(), maybeGroup: Option.some("checking"), message: "model group checking requires primary to be a declared classifier/classifier resource" },
    { maybeStep: Option.some("draft"), maybeGroup: Option.some("checking"), message: "agent step draft requires a declared agent model group" },
  ])
})
