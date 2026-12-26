import { type Infer, v } from "convex/values";
import { Option } from "effect";
import { displayLabel } from "./activity-models";
import type { GraphStep, WorkflowGraph } from "./graph";
import { allows, declaredResource, isDecision, modelGroupOf, resourcesOf } from "./graph-reads";

/** Only the organization's permitted display name crosses into the run record. */
export const modelChoiceValidator = v.object({ resource: v.string(), model: v.string(), connector: v.string() });
export type SelectedModel = Infer<typeof modelChoiceValidator>;

/** The organization owns availability and live grants. Both the registered and the worker graph must allow its selection. */
export function acceptsModel(input: { graph: WorkflowGraph; step: GraphStep; maybeChoice: Option.Option<SelectedModel> }): boolean {
  const { graph, step, maybeChoice } = input;
  if (Option.isNone(Option.fromUndefinedOr(step.modelGroup))) return Option.isNone(maybeChoice);
  const maybeGroup = modelGroupOf(graph, step);
  if (Option.isNone(maybeChoice) || Option.isNone(maybeGroup)) return false;
  const choice = maybeChoice.value;
  const group = maybeGroup.value;
  if (!displayLabel(choice.connector) || !choice.model.trim() || !resourcesOf(step).includes(choice.resource)) return false;
  if (!group.choices.some((candidate) => candidate.resource === choice.resource && candidate.model === choice.model)) return false;
  const maybeDeclaration = declaredResource(graph, choice.resource);
  return group.kind === "agent"
    ? step.kind === "agent" &&
        Option.exists(maybeDeclaration, (one) => allows(one, { provider: "agentic", type: "generative-inference", permission: "generate" }))
    : step.kind === "code" &&
        isDecision(step) &&
        Option.exists(maybeDeclaration, (one) => allows(one, { provider: "classifier", type: "classifier", permission: "classify" }));
}
