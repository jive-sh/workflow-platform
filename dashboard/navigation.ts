// Which workflow the view draws in its place when a step is clicked: the workflow a sub-workflow step runs, when the
// page gave that workflow's diagram.
import type { WorkflowGraph } from "../src/graph"

/** The sub-workflow `step` of `graph` runs, with its diagram from `diagrams` (BPMN by registered name); none for any other step, or one with no diagram given. */
export const subWorkflowToEnter = (input: {
  readonly graph: WorkflowGraph
  readonly step: string
  readonly diagrams: Readonly<Record<string, string>>
}): { readonly workflow: string; readonly bpmn: string } | undefined => {
  const workflow = input.graph.steps.find((one) => one.id === input.step)?.workflow?.name
  if (workflow === undefined || !Object.hasOwn(input.diagrams, workflow)) return undefined
  return { workflow, bpmn: input.diagrams[workflow]! }
}

/** The sub-workflows `graph`'s steps run that `diagrams` has no diagram of, so clicking their steps opens only a panel. */
export const subWorkflowsWithoutDiagram = (input: { readonly graph: WorkflowGraph; readonly diagrams: Readonly<Record<string, string>> }): ReadonlyArray<string> => [
  ...new Set(input.graph.steps.flatMap((step) => (step.workflow !== undefined && !Object.hasOwn(input.diagrams, step.workflow.name) ? [step.workflow.name] : []))),
]
