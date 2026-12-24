import { expect, test } from "bun:test"
import { Schema } from "effect"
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
const activity = { kind: "decision", title: "Check", description: "Classify the response." } as const
const body = { endStates: ["done"], run: function* () { return { endState: "done" as const } } } as const
const agent = { ...body, access: { services: [AgentRunner], resources: ["files"] } } as const
const definition = {
  name: "review", task, resources, modelGroups: groups, endStates: ["finished"],
  budgets: { agents: 1, cpu: 1 }, events: { start: { kind: "task" } },
} as const

const workflow = Workflow.make({
  ...definition,
  steps: step => ({
    draft: step.agent({ ...agent, modelGroup: "drafting" }),
    repeat: step.agent({ ...agent, modelGroup: "drafting" }),
    revise: step.agent({ ...agent, modelGroup: "revision" }),
    check: step.code({ ...body, activity, modelGroup: "checking" }),
  }),
  lines: [
    { from: { event: "start" }, to: { step: "draft" } },
    { from: { step: "draft", endState: "done" }, to: { step: "repeat" } },
    { from: { step: "repeat", endState: "done" }, to: { step: "revise" } },
    { from: { step: "revise", endState: "done" }, to: { step: "check" } },
    { from: { step: "check", endState: "done" }, to: { end: "finished" } },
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
    expect(runnableSteps[step.id]?.modelGroup).toBe(step.modelGroup)
    expect(runnableSteps[step.id]?.access.resources).toEqual(step.access?.resources)
  }
  const changed = structuredClone(graph)
  changed.modelGroups!["drafting"]!.choices.reverse()
  expect(versionOf(changed)).not.toBe(versionOf(graph))
})

test("a standalone step must use a compatible named group, including when imported by a workflow", () => {
  const step = Workflow.stepsOf(task, groups)
  const invalidDeclarations = () => {
    // @ts-expect-error agent group is required
    step.agent(agent)
    // @ts-expect-error decision group is required
    step.code({ ...body, activity })
    // @ts-expect-error a decision cannot run on a generation group
    step.code({ ...body, activity, modelGroup: "revision" })
    // @ts-expect-error an agent cannot run on a classifier
    step.agent({ ...agent, modelGroup: "checking" })
    // @ts-expect-error group not declared
    step.agent({ ...agent, modelGroup: "other" })
    // @ts-expect-error ordinary code cannot choose a decision group
    step.code({ ...body, modelGroup: "checking" })
    // @ts-expect-error choices must be nonempty
    Workflow.stepsOf(task, { empty: { kind: "agent", choices: [] } })
    // @ts-expect-error a classifier is not a generation resource
    const wrong = { wrong: { kind: "agent", choices: [{ resource: "judge", model: "jev" }] } } satisfies ModelGroups<typeof resources>
    return wrong
  }
  void invalidDeclarations
  const draft = step.agent({ ...agent, modelGroup: "drafting" })
  // @ts-expect-error imported step names a group absent from the receiving workflow
  const invalidImport = () => Workflow.make({ ...definition, modelGroups: { revision: groups.revision }, steps: () => ({ draft }), lines: [] })
  expect(invalidImport).toThrow("requires a declared agent model group")
  expect(step.code(body).modelGroup).toBeUndefined()
  expect(step.code({ ...body, activity: { ...activity, kind: "human" } }).modelGroup).toBeUndefined()
})

test("untyped workflow declarations fail before a worker can run them", () => {
  const step = Workflow.stepsOf(task, groups)
  const assemble = (modelGroups: unknown, modelGroup?: string) => Reflect.apply(Workflow.make, undefined, [{
    ...definition, modelGroups, lines: [],
    steps: () => ({ write: { ...step.agent({ ...agent, modelGroup: "drafting" }), modelGroup } }),
  }])
  expect(() => assemble(undefined)).toThrow("requires a declared agent model group")
  expect(() => assemble(groups, "checking")).toThrow("requires a declared agent model group")
  expect(() => assemble(groups, "constructor")).toThrow("requires a declared agent model group")
  const declared = (choices: unknown) => assemble({ drafting: { kind: "agent", choices } }, "drafting")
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
  const check = { id: "check", kind: "code", activity, modelGroup: "checking" }
  expect(modelGroupDeclarationProblems({ resources, modelGroups: groups, steps: [check] })).toEqual([])
  const problems = modelGroupDeclarationProblems({
    resources, modelGroups: { checking: { kind: "decision", choices: [{ resource: "primary", model: "jev" }] } },
    steps: [check, { id: "draft", kind: "agent", modelGroup: "checking" }],
  })
  expect(problems).toEqual([
    { group: "checking", message: "model group checking requires primary to be a declared classifier/classifier resource" },
    { step: "draft", group: "checking", message: "agent step draft requires a declared agent model group" },
  ])
})
