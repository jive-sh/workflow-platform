import { type Infer, v } from "convex/values"
import { displayLabel } from "./activity-models"
import type { GraphStep, WorkflowGraph } from "./graph"

/** Only the organization's permitted display name crosses into the run record. */
export const modelChoiceValidator = v.object({ resource: v.string(), model: v.string(), connector: v.string() })
export type SelectedModel = Infer<typeof modelChoiceValidator>

/** The organization owns availability and live grants. Both the registered and the worker graph must allow its selection. */
export function acceptsModel(input: {
  graph: WorkflowGraph
  step: GraphStep
  choice: SelectedModel | undefined
}): boolean {
  const { graph, step, choice } = input
  if (step.modelGroup === undefined) return choice === undefined
  if (!choice || !displayLabel(choice.connector) || !choice.model.trim() || !step.access?.resources?.includes(choice.resource)) return false
  const group = graph.modelGroups?.[step.modelGroup]
  if (!group?.choices.some(candidate => candidate.resource === choice.resource && candidate.model === choice.model)) return false
  const declaration = graph.resources?.[choice.resource]
  if (group.kind === "agent") {
    return step.kind === "agent" && declaration?.provider === "agentic" && declaration.type === "generative-inference" &&
      declaration.permissions?.includes("generate") === true
  }
  return step.kind === "code" && step.activity?.kind === "decision" && declaration?.provider === "classifier" &&
    declaration.type === "classifier" && declaration.permissions?.includes("classify") === true
}
