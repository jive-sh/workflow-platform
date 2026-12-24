import type { ActivityHours, ActivityRuntime, ActivityWindow } from "../src/activity"

type Visit = { kind: "step" | "edge"; id: string }
type Place = Visit | { kind: "end"; id: string } | { kind: "finished" }

interface Selection<P extends Place> {
  readonly runtime: ActivityRuntime
  readonly hours: ActivityHours
  readonly place: P
}

const measured = (count: number | null | undefined): count is number =>
  count != null && Number.isSafeInteger(count) && count >= 0

/** Older snapshots can have local metrics even when visits by finished runs are unknown. */
export function finishedWindow({ runtime, hours, place }: Selection<Visit>): ActivityWindow | undefined {
  const total = runtime.workflow.windows[hours].completed
  const places = place.kind === "step" ? runtime.steps : runtime.edges
  const window = places[place.id]?.windows?.[hours]
  const count = window?.finishedThrough
  return measured(total) && measured(count) && count <= total ? window : undefined
}

/** Round a complete breakdown together. Equal remainders follow the order of the ends. */
function share(counts: readonly number[], index: number, total: number, suffix = "") {
  const count = counts[index]! + suffix
  if (!total) return count + " · —"
  // Increase precision only when a small nonzero share could disappear.
  const smallest = counts.reduce((min, n) => n > 0 ? Math.min(min, n) : min, total)
  const scale = 10 ** Math.max(1, Math.ceil(Math.log10(total / smallest)) - 2)
  const units = 100 * scale
  const parts = counts.map((n, i) => ({
    index: i, whole: Math.floor(n * units / total), remainder: n * units % total,
  }))
  const left = units - parts.reduce((sum, part) => sum + part.whole, 0)
  const part = parts[index]!
  const rank = parts.filter(other => other.remainder > part.remainder ||
    (other.remainder === part.remainder && other.index < index)).length
  return count + " · " + (part.whole + (rank < left ? 1 : 0)) / scale + "%"
}

export function historicalCount({ runtime, hours, place }: Selection<Place>): string {
  const total = runtime.workflow.windows[hours].completed
  if (!measured(total)) return "Unavailable"
  if (place.kind === "finished") {
    return Object.keys(runtime.ends ?? {}).length ? "Unavailable" : share([total], 0, total)
  }
  if (place.kind === "end") {
    const ends = Object.entries(runtime.ends ?? {})
    const index = ends.findIndex(([id]) => id === place.id)
    const counts = ends.map(([, end]) => end.windows[hours].completed)
    if (index < 0 || !counts.every(measured) || counts.reduce((sum, n) => sum + n, 0) !== total) return "Unavailable"
    return share(counts, index, total)
  }
  const count = finishedWindow({ runtime, hours, place })?.finishedThrough
  // Visits overlap. The complement is the finished runs that never visited this one place.
  return count == null ? "Unavailable" : share([count, total - count], 0, total, place.kind === "step" ? " ran" : "")
}
