import type { ActivityHistory, ActivityModel, ActivityModelGroup, ActivityModelWindow, ActivityRuntimeModelGroup } from "./activity"
import type { WorkflowGraph } from "./graph"
import type { ModelChoice } from "./model-groups"

/** Resolve only authorized bindings. The installation determines eligibility for this exact resource and model. */
export interface ActivityModelBinding {
  readonly icon: string
  readonly connector: string
  readonly available: boolean
  readonly windows?: readonly ActivityModelWindow[] | null
}

type ResolveModel = (choice: ModelChoice) => ActivityModelBinding | undefined
type ModelGraph = Pick<WorkflowGraph, "resources" | "modelGroups">

// The caller supplies display labels. Never substitute a binding key, path or sign-in address.
export const displayLabel = (value: string) => value.trim().length > 0 && !/[\\/@\u0000-\u001f]/.test(value)

/** Use the same ordered selection at claim time and when reporting the next choice. Never publish the resource key. */
export const firstAvailableModel = ({ group, resolve }: {
  readonly group: { readonly choices: readonly ModelChoice[] }
  readonly resolve: ResolveModel
}) => {
  for (const [index, choice] of group.choices.entries()) {
    const binding = resolve(choice)
    if (binding?.available && displayLabel(binding.connector)) {
      return { resource: choice.resource, model: choice.model, connector: binding.connector, index }
    }
  }
  return null
}

export const displayModel = (name: string, binding?: Pick<ActivityModel, "icon" | "connector">): ActivityModel => ({
  name,
  icon: binding && displayLabel(binding.icon) ? binding.icon : "",
  ...(binding?.connector && displayLabel(binding.connector) ? { connector: binding.connector } : {}),
})

/** The model name and position belong to the declaration, even when no connector is bound. */
export const declaredModelGroups = ({ graph, models }: {
  readonly graph: ModelGraph
  readonly models: Readonly<Record<string, ActivityModel>>
}): Readonly<Record<string, ActivityModelGroup>> =>
  Object.fromEntries(Object.entries(graph.modelGroups ?? {}).map(([id, group]) => [id, {
    kind: group.kind,
    ...(group.title === undefined ? {} : { title: group.title }),
    choices: group.choices.map(({ resource, model }) => displayModel(model,
      Object.hasOwn(graph.resources ?? {}, resource) && Object.hasOwn(models, resource) ? models[resource] : undefined)),
  }]))

const displayWindows = (windows: ActivityModel["windows"]): readonly ActivityModelWindow[] | null => {
  if (!windows) return null
  if (!windows.length) return []
  const readings = windows.filter(({ window }) => displayLabel(window)).map(({ window, remainingPercent }) => ({
    window,
    remainingPercent: remainingPercent !== null && Number.isFinite(remainingPercent)
      && remainingPercent >= 0 && remainingPercent <= 100 ? remainingPercent : null,
  }))
  return readings.length ? readings : null
}

/** Project one authorized report. Reuse the connector reading across groups and models on the same resource. */
export const activityModelGroups = ({ graph, resolve }: {
  readonly graph: ModelGraph
  readonly resolve: ResolveModel
}): Readonly<Record<string, ActivityRuntimeModelGroup>> => {
  const bindings = new Map<string, ActivityModelBinding | undefined>()
  const allowances = new Map<string, readonly ActivityModelWindow[] | null>()
  const lookup: ResolveModel = choice => {
    if (!Object.hasOwn(graph.resources ?? {}, choice.resource)) return undefined
    const key = JSON.stringify([choice.resource, choice.model])
    if (!bindings.has(key)) {
      const binding = resolve(choice)
      bindings.set(key, binding && displayLabel(binding.connector) ? binding : undefined)
    }
    return bindings.get(key)
  }
  return Object.fromEntries(Object.entries(graph.modelGroups ?? {}).map(([id, group]) => {
    const active = firstAvailableModel({ group, resolve: lookup })?.index ?? null
    const choices = group.choices.map(choice => {
      const binding = lookup(choice)
      if (binding && !allowances.has(choice.resource)) allowances.set(choice.resource, displayWindows(binding.windows))
      return {
        ...displayModel(choice.model, binding),
        windows: binding ? allowances.get(choice.resource) ?? null : null,
      }
    })
    return [id, { active, choices }]
  }))
}

/** Drop stale or unrelated routing reports and copy only the declared display fields. */
export const runtimeModelGroups = ({ workflow, modelGroups }: ActivityHistory) => {
  const groups: Record<string, ActivityRuntimeModelGroup> = {}
  for (const [id, declaration] of Object.entries(workflow.modelGroups ?? {})) {
    const report = modelGroups && Object.hasOwn(modelGroups, id) ? modelGroups[id] : undefined
    if (!report || report.choices.length !== declaration.choices.length) continue
    if (report.choices.some((model, index) => model.name !== declaration.choices[index]?.name)) continue
    const choices = report.choices.map(model => ({
      ...displayModel(model.name, model),
      windows: model.connector && displayLabel(model.connector) ? displayWindows(model.windows) : null,
    }))
    const { active } = report
    if (active !== null && (!Number.isInteger(active) || !choices[active]?.connector)) continue
    groups[id] = { active, choices }
  }
  return groups
}
