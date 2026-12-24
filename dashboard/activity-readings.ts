import type { ActivityHours, ActivityMeasurements, ActivityStats, ActivityUsageStats } from "../src/activity"

export const statistics = ["average", "p50", "p90", "p99"] as const satisfies readonly (keyof ActivityStats)[]
export type Statistic = typeof statistics[number]
export interface Filters {
  metric: "time" | "usage" | "cpu"
  stat: Statistic
  hours: ActivityHours
  mode: "now" | "finished"
}

export const periods = { 1: "1h", 24: "24h", 168: "7d" }

export const durationText = (ms: number) => {
  if (ms < 1 && ms > 0) return "<1ms"
  if (ms < 999.5) return Math.round(ms) + "ms"
  if (ms < 59_950) return Number((ms / 1000).toFixed(1)) + "s"
  const total = Math.round(ms / 1000)
  const unit = total >= 3600 ? 3600 : 60
  const rest = Math.floor((total % unit) / (unit / 60))
  return Math.floor(total / unit) + (unit === 3600 ? "h" : "m") +
    (rest ? " " + rest + (unit === 3600 ? "m" : "s") : "")
}

export const statisticLabel = (stat: Statistic) => stat === "average" ? "Average" : stat

export const timing = ({ stats, stat }: { stats: ActivityStats | null | undefined; stat: Statistic }) => {
  const value = stats?.[stat]
  return statisticLabel(stat) + ": " + (!stats ? "Not measured" : value == null ? "Unavailable" : durationText(value))
}

export const usageLine = ({ row, stat }: { row: ActivityUsageStats; stat: Statistic }) => {
  const value = row.stats[stat]
  const model = row.provider + " · " + row.model
  const label = statisticLabel(stat) + ": "
  const account = row.unit === "percent" ? row.subscription + " · " + row.window : ""
  if (value == null) return { model, account, amount: label + "Unavailable" }
  if (row.unit === "usd") {
    const amount = value > 0 && value < 0.000001 ? "<$0.000001"
      : value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 })
    return { model, account, amount: label + amount }
  }
  return { model, account, amount: label + Number(value.toPrecision(4)) + "%" }
}

export const taskStatusLabel = { running: "running", queued: "waiting" } as const
export type TaskStatus = keyof typeof taskStatusLabel

export const taskCountText = ({ status, value }: { status: TaskStatus; value: number | undefined }) =>
  value === undefined ? taskStatusLabel[status] + " unavailable" : value + " " + taskStatusLabel[status]

export const taskCount = ({ data, status }: { data: ActivityMeasurements | undefined; status: TaskStatus }) => {
  const measured = status === "running" ? data?.runningCount : data?.queuedCount
  return measured ?? data?.[status]?.length
}
