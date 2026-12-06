import { expect, test } from "bun:test"
import type { WorkflowGraph } from "../src/graph"
import { subWorkflowsWithoutDiagram, subWorkflowToEnter } from "./navigation"

const graph = {
  steps: [
    { id: "classify", kind: "agent", endStates: ["classified"] },
    { id: "draft", kind: "workflow", endStates: ["case verified"], workflow: { name: "draft" } },
    { id: "matchEach", kind: "workflow", endStates: ["ended"], workflow: { name: "matchAFunction", each: "functions" } },
  ],
} as unknown as WorkflowGraph

test("clicking a sub-workflow step whose workflow's diagram was given enters that workflow", () => {
  expect(subWorkflowToEnter({ graph, step: "draft", diagrams: { draft: "<draft/>" } })).toEqual({ workflow: "draft", bpmn: "<draft/>" })
})

test("a step that runs no workflow, or one with no diagram given, enters nothing, and the view names the latter", () => {
  expect(subWorkflowToEnter({ graph, step: "classify", diagrams: { draft: "<draft/>" } })).toBeUndefined()
  expect(subWorkflowToEnter({ graph, step: "matchEach", diagrams: { draft: "<draft/>" } })).toBeUndefined()
  expect(subWorkflowToEnter({ graph, step: "draft", diagrams: { toString: "x" } })).toBeUndefined()
  expect(subWorkflowsWithoutDiagram({ graph, diagrams: { draft: "<draft/>" } })).toEqual(["matchAFunction"])
})
