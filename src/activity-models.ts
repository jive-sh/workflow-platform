import { Array as Arr, Option, Record, Schema } from "effect"
import type {
  ActivityHistory, ActivityModel, ActivityModelGroup, ActivityModelWindow, ActivityRuntimeModelGroup, ActivitySubscription, ActivityWorkflow,
} from "./activity"
import type { WorkflowGraph } from "./graph"
import { declaredResource } from "./graph-reads"
import type { ModelChoice } from "./model-groups"
import { optionalField } from "./optional-field"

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

/** A model as it is drawn: its name, and the icon and connector of its binding where they are fit to show. */
export const displayModel = (name: string, maybeBinding: Option.Option<Pick<ActivityModel, "icon" | "connector">>): ActivityModel => ({
  name,
  icon: Option.match(Option.filter(maybeBinding, ({ icon }) => displayLabel(icon)), { onNone: () => "", onSome: ({ icon }) => icon }),
  ...optionalField("connector", Option.filter(Option.flatMap(maybeBinding, (binding) => Option.fromUndefinedOr(binding.connector)), displayLabel)),
})

/** The model name and position belong to the declaration, even when no connector is bound. */
export const declaredModelGroups = ({ graph, models }: {
  readonly graph: ModelGraph
  readonly models: Readonly<Record<string, ActivityModel>>
}): Readonly<Record<string, ActivityModelGroup>> =>
  Record.map(groupsOf(graph), (group) => ({
    kind: group.kind,
    ...optionalField("title", Option.fromUndefinedOr(group.title)),
    choices: group.choices.map(({ resource, model }) =>
      displayModel(model, Option.flatMap(declaredResource(graph, resource), () => Record.get(models, resource)))),
  }))

const groupsOf = (graph: ModelGraph) => Option.getOrElse(Option.fromUndefinedOr(graph.modelGroups), () => ({}))

const encodeWindows = Schema.encodeSync(Schema.Struct({ windows: Schema.OptionFromNullOr(Schema.Array(Schema.Struct({
  window: Schema.String, remainingPercent: Schema.OptionFromNullOr(Schema.Number), resetsAt: Schema.OptionFromOptionalKey(Schema.Number),
}))) }))

/** The `windows` of a model as they are sent: null when no reading is fit to show, and an empty list for a connector that reports none. */
const displayWindows = (maybeWindows: Option.Option<readonly ActivityModelWindow[]>) => {
  const maybeReadings = Option.map(maybeWindows, (windows) => windows.filter(({ window }) => displayLabel(window)).map((reading) => ({
    window: reading.window,
    remainingPercent: Option.filter(Option.fromNullOr(reading.remainingPercent), (percent) => percent >= 0 && percent <= 100),
    resetsAt: validReset(Option.fromUndefinedOr(reading.resetsAt)),
  })))
  const reportsNone = Option.exists(maybeWindows, (windows) => windows.length === 0)
  return encodeWindows({ windows: Option.filter(maybeReadings, (readings) => readings.length > 0 || reportsNone) })
}

/** When a window starts over, where the provider says a time that can be one. */
export const validReset = (maybeResetsAt: Option.Option<number>): Option.Option<number> =>
  Option.filter(maybeResetsAt, (resetsAt) => Number.isFinite(resetsAt) && resetsAt > 0)

const displaySubscription = (id: number, maybePlan: Option.Option<string>): ActivitySubscription =>
  ({ id, ...optionalField("plan", Option.filter(maybePlan, displayLabel)) })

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
      if (!binding) return { ...displayModel(choice.model, Option.none()), ...displayWindows(Option.none()) }
      const account = JSON.stringify(binding.account === undefined ? { resource: choice.resource } : { account: binding.account })
      if (!subscriptions.has(account)) subscriptions.set(account, {
        subscription: displaySubscription(subscriptions.size, Option.fromUndefinedOr(binding.plan)),
        ...displayWindows(Option.fromNullishOr(binding.windows)),
      })
      return { ...displayModel(choice.model, Option.some(binding)), ...subscriptions.get(account) }
    })
    return [id, { active, choices }]
  }))
}

/** Drop stale or unrelated routing reports and copy only the declared display fields. */
export const runtimeModelGroups = ({ workflow, modelGroups }: {
  readonly workflow: ActivityWorkflow
  readonly modelGroups: NonNullable<ActivityHistory["modelGroups"]>
}): Readonly<Record<string, ActivityRuntimeModelGroup>> => {
  const declared = Option.getOrElse(Option.fromUndefinedOr(workflow.modelGroups), () => ({}))
  return Record.getSomes(Record.map(declared, (declaration: ActivityModelGroup, id) =>
    Option.flatMap(Record.get(modelGroups, id), (report) => displayReport(report, declaration))))
}

/** A group's report by its display fields; none when it is of another list of choices, or names an active one it can't. */
const displayReport = (report: ActivityRuntimeModelGroup, declaration: ActivityModelGroup): Option.Option<ActivityRuntimeModelGroup> => {
  const names = (choices: readonly ActivityModel[]) => JSON.stringify(choices.map(({ name }) => name))
  if (names(report.choices) !== names(declaration.choices)) return Option.none()
  const choices = report.choices.map((model): ActivityModel => {
    const maybeModel = Option.some(model)
    const shown = displayModel(model.name, maybeModel)
    if (!isBound(shown)) return { ...shown, ...displayWindows(Option.none()) }
    const maybeSubscription = Option.filter(Option.fromUndefinedOr(model.subscription), ({ id }) => Number.isInteger(id))
    return {
      ...shown,
      ...displayWindows(Option.fromNullishOr(model.windows)),
      ...optionalField("subscription", Option.map(maybeSubscription, (one) => displaySubscription(one.id, Option.fromUndefinedOr(one.plan)))),
    }
  })
  const maybeActive = Option.fromNullOr(report.active)
  if (Option.exists(maybeActive, (active) => !Number.isInteger(active) || !Option.exists(Arr.get(choices, active), isBound))) return Option.none()
  return Option.some({ ...encodeActive({ active: maybeActive }), choices })
}

/** The preference a group routes to now; null means that no choice is eligible. */
const encodeActive = Schema.encodeSync(Schema.Struct({ active: Schema.OptionFromNullOr(Schema.Number) }))

const isBound = (model: ActivityModel): boolean => Option.isSome(Option.fromUndefinedOr(model.connector))
