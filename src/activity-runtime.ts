import type { ActivityHistory, ActivityRuntime } from "./activity"
import { Option } from "effect"
import { summarizeHistory } from "./activity-summary"

/**
 * By default each place reports metrics for runs that finished there during the window.
 * Pass `{ metrics: "finished" }` for the dashboard. Steps and incoming queues then report
 * `finishedThrough` and metrics for runs that finished the workflow during the window,
 * including earlier attempts through that finish. If only finished runs were read, pass
 * `localCounts: "unavailable"` so partial local arrivals and completions are never displayed.
 */
export const activityRuntime = (history: ActivityHistory, options?: {
  readonly metrics: "finished"
  readonly localCounts?: "unavailable"
}): ActivityRuntime =>
  summarizeHistory({
    workflow: history.workflow,
    asOf: history.asOf,
    maybeModelGroups: Option.fromUndefinedOr(history.modelGroups),
    maybeAttempts: Option.fromNullOr(history.attempts),
    maybeCompletions: Option.fromNullOr(history.completions),
    maybeRunning: Option.fromNullOr(history.running),
    maybeQueued: Option.fromNullOr(history.queued),
    maybeArrivals: Option.fromUndefinedOr(history.arrivals),
  }, { metrics: options?.metrics ?? "local", localCounts: options?.localCounts ?? "available" })
