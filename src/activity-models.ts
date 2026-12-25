import type {
  ActivityHistory, ActivityModel, ActivityModelGroup, ActivityModelWindow, ActivityRuntimeModelGroup, ActivitySubscription,
} from "./activity"
import type { WorkflowGraph } from "./graph"
import type { ModelChoice } from "./model-groups"

/** Resolve only authorized bindings. The installation determines eligibility for this exact resource and model. */
export interface ActivityModelBinding {
  readonly icon: string
  readonly connector: string
  readonly available: boolean
  readonly windows?: readonly ActivityModelWindow[] | null
  /** The public plan name, when the provider gives one. */
  readonly plan?: string
  /** Private. Resources on the same account share their readings. Defaults to the declared resource. Never published. */
  readonly account?: string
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
  const readings = windows.filter(({ window }) => displayLabel(window)).map(({ window, remainingPercent, resetsAt }) => ({
    window,
    remainingPercent: remainingPercent !== null && Number.isFinite(remainingPercent)
      && remainingPercent >= 0 && remainingPercent <= 100 ? remainingPercent : null,
    ...(validReset(resetsAt) ? { resetsAt } : {}),
  }))
  return readings.length ? readings : null
}

export const validReset = (resetsAt: number | null | undefined): resetsAt is number =>
  typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0

const displaySubscription = ({ id, plan }: { id: number; plan: string | undefined }): ActivitySubscription =>
  ({ id, ...(plan && displayLabel(plan) ? { plan } : {}) })

/** Project one authorized report. Reuse the connector reading across groups and models on the same resource. */
export const activityModelGroups = ({ graph, resolve }: {
  readonly graph: ModelGraph
  readonly resolve: ResolveModel
}): Readonly<Record<string, ActivityRuntimeModelGroup>> => {
  const bindings = new Map<string, ActivityModelBinding | undefined>()
  const subscriptions = new Map<string, Pick<ActivityModel, "subscription" | "windows">>()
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
      if (!binding) return { ...displayModel(choice.model), windows: null }
      const account = JSON.stringify(binding.account === undefined ? { resource: choice.resource } : { account: binding.account })
      if (!subscriptions.has(account)) subscriptions.set(account, {
        subscription: displaySubscription({ id: subscriptions.size, plan: binding.plan }),
        windows: displayWindows(binding.windows),
      })
      return { ...displayModel(choice.model, binding), ...subscriptions.get(account) }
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
      ...(model.connector && displayLabel(model.connector) ? {
        windows: displayWindows(model.windows),
        ...(model.subscription && Number.isInteger(model.subscription.id) ? {
          subscription: displaySubscription({ id: model.subscription.id, plan: model.subscription.plan }),
        } : {}),
      } : { windows: null }),
    }))
    const { active } = report
    if (active !== null && (!Number.isInteger(active) || !choices[active]?.connector)) continue
    groups[id] = { active, choices }
  }
  return groups
}
