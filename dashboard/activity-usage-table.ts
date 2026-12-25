import type { ActivityModel, ActivityModelWindow } from "../src/activity"
import { escape } from "./panel"

/** Quota names arrive as "5-hour", "7d" or "weekly Fable". The last word is the one model that limit covers. */
const quotaName = /^(?:(\d+)[- ]?(minute|min|m|hour|hr|h|day|d|week|w|month)s?|(daily|day|weekly|week|monthly|month))(?: (\S.*))?$/i
const units: Readonly<Record<string, string>> = {
  minute: "min", min: "min", m: "min", hour: "hr", hr: "hr", h: "hr",
  day: "day", d: "day", daily: "day", week: "week", w: "week", weekly: "week", month: "month", monthly: "month",
}

export function windowText(window: string) {
  const match = quotaName.exec(window.trim())
  if (!match) return window
  const [, amount, unit, period, model] = match
  const count = amount === undefined ? 1 : Number(amount)
  const name = units[(unit ?? period)!.toLowerCase()]!
  const length = name === "day" && count === 7 ? "1 week" : count + " " + name
  return model ? length + " " + model : length
}

export function timeLeftText(ms: number) {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return "<1m"
  const hours = Math.round(minutes / 60)
  const parts = minutes < 24 * 60
    ? [[Math.floor(minutes / 60), "h"], [minutes % 60, "m"]] as const
    : [[Math.floor(hours / 24), "d"], [hours % 24, "h"]] as const
  return parts.flatMap(([amount, unit]) => amount ? [amount + unit] : []).join(" ")
}

const usedText = (remainingPercent: number) => {
  const used = 100 - remainingPercent
  const rounded = Number(used.toFixed(1))
  // Rounding must not make a started or unfinished allowance look untouched or exhausted.
  if (rounded === 0 && used > 0) return "<0.1%"
  if (rounded === 100 && used < 100) return ">99.9%"
  return rounded + "%"
}

/** A reading from before its window started over no longer says what is used. */
export function windowUsage({ window, remainingPercent, resetsAt }: ActivityModelWindow, now: number) {
  const passed = resetsAt !== undefined && resetsAt <= now
  return {
    window: windowText(window),
    used: remainingPercent === null || passed ? "Unknown" : usedText(remainingPercent),
    resets: resetsAt === undefined ? "Unknown" : passed ? "Passed" : timeLeftText(resetsAt - now),
  }
}

export const usageNote = ({ connector, windows }: ActivityModel) => {
  if (!connector) return "Subscription unavailable"
  if (!windows) return "Usage unavailable"
  return windows.length ? undefined : "No usage windows"
}

/** Models on one subscription share its rows. Older reports have no ID, so only identical readings are combined. */
export function subscriptionUsage({ choices, now }: { choices: readonly ActivityModel[]; now: number }) {
  const subscriptions = new Map<string, ActivityModel>()
  for (const model of choices) {
    const { name, connector, windows, subscription } = model
    const key = JSON.stringify(!connector ? ["model", name] : subscription ? ["id", subscription.id] : ["reading", connector, windows])
    if (!subscriptions.has(key)) subscriptions.set(key, model)
  }
  const plans = Array.from(subscriptions.values(), model => model.connector && (model.subscription?.plan ?? model.connector))
  return Array.from(subscriptions.values(), (model, index) => {
    const plan = plans[index]
    const repeated = plans.filter(other => other === plan).length > 1
    return {
      // An unbound choice has no account to name. Two accounts on one plan also need their connector names.
      name: !plan ? model.name : repeated && plan !== model.connector ? `${plan} (${model.connector})` : plan,
      note: usageNote(model),
      windows: (model.connector && model.windows || []).map(window => windowUsage(window, now)),
    }
  })
}

/** The contents of a group's table, with one body per subscription. */
export function usageTableHtml(input: Parameters<typeof subscriptionUsage>[0]) {
  const bodies = subscriptionUsage(input).map(({ name, note, windows }) => {
    const heading = `<th scope="rowgroup" rowspan="${Math.max(1, windows.length)}">${escape(name)}</th>`
    const rows = note === undefined
      ? windows.map(({ window, used, resets }) => `<td>${escape(window)}</td><td>${escape(used)}</td><td>${escape(resets)}</td>`)
      : [`<td colspan="3">${note}</td>`]
    return `<tbody>${rows.map((cells, index) => `<tr>${index ? "" : heading}${cells}</tr>`).join("")}</tbody>`
  })
  const columns = ["Subscription", "Window", "Used", "Resets"].map(title => `<th scope="col">${title}</th>`)
  return `<thead><tr>${columns.join("")}</tr></thead>${bodies.join("")}`
}
