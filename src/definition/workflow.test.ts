import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { problemsOf } from "../graph"
import { AgentRunner } from "./agent-runner"
import * as TaskSchema from "./task-schema"
import * as Workflow from "./workflow"

const Fn = TaskSchema.make({ fields: Schema.Struct({ name: Schema.String, inputs: Schema.String }) })
const step = Workflow.stepsOf(Fn)

/** Steps a package exports on their own, as a compiled diagram binds its elements to them. */
export const gate = step.inputsChanged({
  settledBy: ["written"],
  read: function* (task) {
    return task.fields.inputs
  },
})
export const write = step.agent({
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
      { id: "write", access: { services: ["AgentRunner"] }, settledBy: undefined },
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
