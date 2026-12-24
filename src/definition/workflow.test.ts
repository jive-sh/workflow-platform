import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { problemsOf, versionOf } from "../graph"
import { AgentRunner } from "./agent-runner"
import * as TaskSchema from "./task-schema"
import * as Workflow from "./workflow"

const Fn = TaskSchema.make({ fields: Schema.Struct({ name: Schema.String, inputs: Schema.String }) })
const modelGroups = { writing: { kind: "agent", choices: [{ resource: "writer", model: "test" }] } } as const
const step = Workflow.stepsOf(Fn, modelGroups)

/** Steps a package exports on their own, as a compiled diagram binds its elements to them. */
export const gate = step.inputsChanged({
  settledBy: ["written"],
  read: function* (task) {
    return task.fields.inputs
  },
})
export const write = step.agent({
  modelGroup: "writing",
  endStates: ["written"],
  access: { services: [AgentRunner] },
  run: function* (task) {
    const agents = yield* AgentRunner
    yield* agents.run({ prompt: `write ${task.fields.name}`, files: [] })
    return { endState: "written" as const }
  },
})

describe("steps built outside a workflow", () => {
  test("go into a workflow as they are, their access and gate kept in its graph", () => {
    const workflow = Workflow.make({
      name: "exported",
      modelGroups,
      resources: { writer: { provider: "agentic", type: "generative-inference" } },
      task: Fn,
      endStates: ["written", "unchanged"],
      budgets: { agents: 1, cpu: 1 },
      events: { arrive: { kind: "task" } },
      steps: () => ({ gate, write }),
      lines: [
        { from: { event: "arrive" }, to: { step: "gate" } },
        { from: { step: "gate", endState: "changed" }, to: { step: "write" } },
        { from: { step: "gate", endState: "unchanged" }, to: { end: "unchanged" } },
        { from: { step: "write", endState: "written" }, to: { end: "written" } },
      ],
    })
    expect(problemsOf(workflow.graph)).toEqual([])
    expect(workflow.graph.steps.map((graphStep) => ({ id: graphStep.id, access: graphStep.access, settledBy: graphStep.inputsSettledBy }))).toEqual([
      { id: "gate", access: { services: [] }, settledBy: ["written"] },
      { id: "write", access: { services: ["AgentRunner"], resources: ["writer"] }, settledBy: undefined },
    ])
  })

  test("type their runs by what their access lists", () => {
    const usesAgents = function* () {
      const agents = yield* AgentRunner
      yield* agents.run({ prompt: "hello", files: [] })
      return { endState: "done" as const }
    }
    // @ts-expect-error a step that lists no services may not use the agent runner
    const undeclared = step.code({ endStates: ["done"], run: usesAgents })
    const declared = step.code({ endStates: ["done"], access: { services: [AgentRunner] }, run: usesAgents })
    expect([undeclared.access, declared.access]).toEqual([{ services: [] }, { services: [AgentRunner] }])
  })
})

describe("a workflow's resources", () => {
  const run = function* () {
    return { endState: "done" as const }
  }
  const made = (input: { readonly resources?: Readonly<Record<string, { readonly provider: string; readonly type: string }>>; readonly uses?: ReadonlyArray<string> }) =>
    Workflow.make({
      name: "reviewed",
      task: Fn,
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      ...(input.resources !== undefined ? { resources: input.resources } : {}),
      events: { arrive: { kind: "task" } },
      steps: (step) => ({ read: step.code({ endStates: ["done"], ...(input.uses !== undefined ? { access: { resources: input.uses } } : {}), run }) }),
      lines: [
        { from: { event: "arrive" }, to: { step: "read" } },
        { from: { step: "read", endState: "done" }, to: { end: "done" } },
      ],
    })

  test("are in its graph, with the names each step's access uses", () => {
    const { graph } = made({ resources: { source: { provider: "git-host", type: "repository" } }, uses: ["source"] })
    expect(graph.resources).toEqual({ source: { provider: "git-host", type: "repository" } })
    expect(graph.steps[0]!.access).toEqual({ services: [], resources: ["source"] })
    expect(problemsOf(graph)).toEqual([])
  })

  test("carry the permissions its steps use them with, and a declaration without any keeps the graph it had", () => {
    const { graph } = made({ resources: { source: { provider: "git-host", type: "repository", permissions: ["read", "write"] } as never }, uses: ["source"] })
    expect(graph.resources).toEqual({ source: { provider: "git-host", type: "repository", permissions: ["read", "write"] } })
    expect(problemsOf(graph)).toEqual([])
    expect(made({ resources: { source: { provider: "git-host", type: "repository" } }, uses: ["source"] }).graph.resources).toEqual({ source: { provider: "git-host", type: "repository" } })
  })

  test("accept declared worker permissions and refuse malformed or duplicate permissions", () => {
    const problems = (resources: Readonly<Record<string, unknown>>) => problemsOf(made({ resources: resources as never }).graph)
    expect(problems({ machines: { provider: "compute", type: "worker", permissions: ["run"] } })).toEqual([])
    expect(problems({ source: { provider: "git-host", type: "repository", permissions: ["read all"] } })).toEqual([
      'resource source declares the permission "read all", which is not a word of letters, digits, underscores and hyphens',
    ])
    expect(problems({ source: { provider: "git-host", type: "repository", permissions: ["read", "read"] } })).toEqual(["resource source declares a permission twice"])
  })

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
    }
    for (const workflow of [made({}), made({ resources: {} }), made({ uses: [] })]) {
      expect(JSON.stringify(workflow.graph)).toBe(JSON.stringify(before))
      expect(versionOf(workflow.graph)).toBe(versionOf(before))
    }
  })
})

describe("the package a workflow comes from", () => {
  const settings = {
    name: "packaged",
    modelGroups,
    resources: { writer: { provider: "agentic", type: "generative-inference", permissions: ["generate"] } },
    task: Fn,
    endStates: ["written"],
    budgets: { agents: 1, cpu: 1 },
    events: { arrive: { kind: "task" } },
    steps: () => ({ write }),
    lines: [
      { from: { event: "arrive" }, to: { step: "write" } },
      { from: { step: "write", endState: "written" }, to: { end: "written" } },
    ],
  } as const
  const writing = { name: "jive-agentic-workflow-writing", version: "1.2.3", repository: "https://github.com/jive-sh/jive-agentic-workflow-writing" }

  test("is carried on its definition, for an organization to record when it registers it", () => {
    expect(Workflow.make({ ...settings, package: writing }).package).toEqual(Option.some(writing))
  })

  test("is none for a workflow defined outside a package build", () => {
    expect(Workflow.make(settings).package).toEqual(Option.none())
  })

  test("stays out of its graph, so a new release of its package with the same diagram keeps the version it runs", () => {
    expect(versionOf(Workflow.make({ ...settings, package: writing }).graph)).toEqual(versionOf(Workflow.make({ ...settings, package: { ...writing, version: "1.2.4" } }).graph))
  })
})
