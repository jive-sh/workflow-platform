import { type Effect, Option } from "effect"
import { displayLabel, validReset } from "../src/activity-models"
import type { WorkflowDefinition } from "../src/definition/workflow"
import { generativeResourceNames, type BoundResource, type GraphStep, type WorkflowGraph } from "../src/graph"
import { acceptsModel } from "../src/model-selection"
import { optionalField } from "../src/optional-field"
import type { TakenStep, TakeInput, WorkerModelOffer } from "./platform-client"
import type { WorkerOptions } from "./worker"

/** Only transport declared choices, even when a machine serves several workflows or has other accounts configured. */
export function* modelCapabilities(input: {
  options: WorkerOptions
  steps: TakeInput["steps"]
}): Effect.fn.Return<Pick<TakeInput, "modelGroups" | "modelPriority" | "modelOffers">, unknown> {
  const offers: Array<WorkerModelOffer & { workflow: string }> = []
  let grouped = false
  let legacy = false
  for (const workflow of input.options.workflows) {
    const steps = workflow.graph.steps.filter(step => input.steps.some(one => one.workflow === workflow.name && one.step === step.id))
    if (steps.some(step => step.modelGroup === undefined && generativeResourceNames(workflow.graph, step).length)) legacy = true
    if (!steps.some(step => step.modelGroup !== undefined)) continue
    grouped = true
    if (!input.options.modelOffers) continue
    const groups = workflow.graph.modelGroups ?? {}
    const choices = steps.flatMap(step => {
      if (step.modelGroup === undefined) return []
      const own = groups[step.modelGroup]?.choices ?? []
      if (step.kind !== "agent") return own
      const classifiers = Object.values(groups).flatMap(group => group.kind === "decision"
        ? group.choices.filter(choice => step.access?.resources?.includes(choice.resource)) : [])
      return [...own, ...classifiers]
    })
    const reported = yield* input.options.modelOffers(workflow)
    for (const { resource, model, connector, available, windows, plan } of reported) {
      if (!displayLabel(connector) || !choices.some(choice => choice.resource === resource && choice.model === model)) continue
      offers.push({
        workflow: workflow.name, resource, model, connector, available,
        ...(windows === undefined ? {} : { windows: windows?.filter(row => displayLabel(row.window))
          .map(({ window, remainingPercent, resetsAt }) => ({
            window, remainingPercent, ...optionalField("resetsAt", validReset(Option.fromUndefinedOr(resetsAt))),
          })) ?? null }),
        ...(plan && displayLabel(plan) ? { plan } : {}),
      })
    }
  }
  return {
    ...(legacy && { modelPriority: true as const }),
    ...(grouped && { modelGroups: true as const }),
    ...(grouped && input.options.modelOffers && { modelOffers: offers }),
  }
}

interface BoundModel {
  resource: string
  binding: BoundResource
}

/** A grouped claim cannot silently downgrade to a legacy or ambient runner. */
export function selectedModel(input: {
  workflow: WorkflowDefinition<any, any, any>
  step: GraphStep
  taken: TakenStep
  offers: TakeInput["modelOffers"]
}): BoundModel | "unselected" | "refused" {
  const { workflow: { graph }, step, taken, offers } = input
  const choice = taken.modelChoice
  if (!acceptsModel({ graph, step, maybeChoice: Option.fromUndefinedOr(choice) })) return "refused"
  const resource = choice?.resource ?? taken.modelResource
  if (!choice) {
    const candidates = generativeResourceNames(graph, step)
    if (!resource && !candidates.length && taken.modelResource === undefined) return "unselected"
    if (!resource || !candidates.includes(resource)) return "refused"
  }
  if (!resource || (taken.modelResource !== undefined && taken.modelResource !== resource)) return "refused"
  const binding = taken.resources?.[resource]
  const declaration = graph.resources?.[resource]
  if (!declaration || !binding?.connection.trim() || !binding.instance.trim() || binding.instance === "*" ||
      binding.provider !== declaration.provider || binding.type !== declaration.type) return "refused"
  if (binding.connection === "worker") {
    if (!choice || binding.instance !== choice.model || !offers?.some(offer => offer.workflow === taken.workflow &&
      offer.resource === resource && offer.model === choice.model && offer.connector === choice.connector && offer.available)) return "refused"
    // A writer can also need a local classifier. Its grant is independent of the writer selection.
    if (step.kind === "agent") {
      for (const name of step.access?.resources ?? []) {
        const extra = graph.resources?.[name]
        if (extra?.provider !== "classifier" || extra.type !== "classifier") continue
        const classifier = taken.resources?.[name]
        if (!extra.permissions?.includes("classify") || classifier?.connection !== "worker" ||
            classifier.provider !== extra.provider || classifier.type !== extra.type ||
            !offers.some(offer => offer.workflow === taken.workflow && offer.resource === name &&
              offer.model === classifier.instance && offer.available)) return "refused"
      }
    }
  }
  if (choice && step.activity?.kind === "decision" && binding.instance !== choice.model) return "refused"
  return { resource, binding }
}

export const scopedResourceNames = (input: { graph: WorkflowGraph; step: GraphStep; taken: TakenStep }) => {
  const { graph, step, taken } = input
  const group = step.modelGroup === undefined ? undefined : graph.modelGroups?.[step.modelGroup]
  const selected = taken.modelChoice?.resource ?? taken.modelResource
  return (step.access?.resources ?? []).filter(name => name === selected ||
    (!group?.choices.some(choice => choice.resource === name) && graph.resources?.[name]?.type !== "generative-inference"))
}
