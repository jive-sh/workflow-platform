import type { ActivityModel, ActivityRuntime, ActivityRuntimeModelGroup, ActivityStep, ActivityWorkflow } from "../src/activity"
import type { SymbolName } from "./activity-icons"
import type { Detail } from "./activity-legend"
import { usageNote, windowUsage } from "./activity-usage-table"

interface ModelData {
  workflow: Pick<ActivityWorkflow, "modelGroups">
  runtime: Pick<ActivityRuntime, "modelGroups"> | undefined
}

/** Runtime choices address declaration slots, including repeated names on different accounts. */
export function resolveModelGroup({ id, workflow, runtime }: ModelData & { id: string }) {
  const groups = workflow.modelGroups
  if (!groups || !Object.hasOwn(groups, id)) return
  const { kind, title = id, choices } = groups[id]!
  const readings = runtime?.modelGroups
  const current = readings && Object.hasOwn(readings, id) ? readings[id] : undefined
  const declared = { kind, title, choices, active: undefined }
  if (!current || current.choices.length !== choices.length) return declared
  const aligned = choices.every((model, index) => {
    const live = current.choices[index]!
    return model.name === live.name && (!model.connector || !live.connector || model.connector === live.connector)
  })
  if (!aligned) return declared
  const { active } = current
  return {
    kind, title,
    choices: current.choices,
    active: active === null || (Number.isInteger(active) && active >= 0 && active < choices.length) ? active : undefined,
  }
}

const usageText = (model: ActivityModel, now: number) => usageNote(model) ?? model.windows!.map(reading => {
  const { window, used, resets } = windowUsage(reading, now)
  return window + " · " + (used === "Unknown" ? "Use unknown" : used + " used")
    + " · " + (resets === "Unknown" ? "Reset time unknown" : resets === "Passed" ? "Reset time passed" : "Resets in " + resets)
}).join("\n")

export function allowanceText({ windows }: ActivityModel) {
  if (!windows) return "Subscription unavailable"
  if (!windows.length) return "Subscription windows unsupported"
  return windows.map(({ window, remainingPercent }) =>
    window + " · " + (remainingPercent === null ? "Unavailable" : remainingPercent + "% remaining")
  ).join("\n")
}

const providers = [
  { family: "gpt", symbol: "openai", provider: "OpenAI" },
  { family: "claude", symbol: "anthropic", provider: "Anthropic" },
  { family: "jev", symbol: "typesafe", provider: "TypeSafe" },
] as const

export function modelProvider({ icon, name }: ActivityModel): { symbol: SymbolName; provider: string } {
  const family = !icon && /^([a-z]+)(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/i.exec(name)?.[1]?.toLowerCase()
  const known = providers.find(entry => icon ? entry.symbol === icon : entry.family === family)
  return known ? { symbol: known.symbol, provider: known.provider } : { symbol: "model", provider: icon }
}

export interface ModelReadout {
  group: string
  model: ActivityModel
  symbol: SymbolName
  active: boolean
  detail: Detail
}

interface ModelPreferences {
  group: string
  choices: readonly ActivityModel[]
  active: ActivityRuntimeModelGroup["active"] | undefined
  now?: number
}

export function modelReadouts({ group, choices, active, now = Date.now() }: ModelPreferences): ModelReadout[] {
  return choices.map((model, index) => {
    const status = active === undefined ? "Active choice unknown"
      : active === null ? "No eligible model for new tasks"
      : active === index ? "Active for new tasks" : "Not selected for new tasks"
    const description = [
      model.connector || "Connector unavailable",
      group + " · " + (index + 1) + " of " + choices.length,
      status,
      ...(model.connector && model.subscription?.plan ? [model.subscription.plan] : []),
      usageText(model, now),
    ].join("\n")
    return { group, model, symbol: modelProvider(model).symbol, active: active === index, detail: { title: model.name, description } }
  })
}

export function stepModelReadouts({ step, workflow, runtime, now }: ModelData & { step: ActivityStep; now?: number }): ModelReadout[] {
  if (step.kind !== "agent" && step.kind !== "decision") return []
  const id = step.modelGroup
  const group = id && resolveModelGroup({ id, workflow, runtime })
  if (group) {
    if (group.kind !== step.kind) return []
    return modelReadouts({ group: group.title, choices: group.choices, active: group.active, ...(now === undefined ? {} : { now }) })
  }
  // Older snapshots supply only the provider and configured priority, with no live routing.
  if (!id && step.models?.every(model => !model.connector && model.windows === undefined)) {
    return step.models.map((model, index) => {
      const { symbol, provider } = modelProvider(model)
      const role = step.kind === "decision" ? "Decision model" : index === 0 ? "First choice" : "Fallback " + index
      return { group: "Group unavailable", model, symbol, active: false, detail: { title: model.name, description: provider + " · " + role } }
    })
  }
  return modelReadouts({ group: id ?? "Group unavailable", choices: step.models ?? [], active: undefined })
}
