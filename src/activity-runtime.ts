import type { ActivityHistory, ActivityRuntime } from "./activity";
import { Option } from "effect";
import { type HistoryRead, summarizeHistory } from "./activity-summary";

/** A history as its source sent it, which doesn't say whether it read every run of a finished task. */
const readHistory = (history: ActivityHistory): HistoryRead => ({
  workflow: history.workflow,
  asOf: history.asOf,
  maybeModelGroups: Option.fromUndefinedOr(history.modelGroups),
  maybeAttempts: Option.fromNullOr(history.attempts),
  maybeCompletions: Option.map(Option.fromNullOr(history.completions), (completions) =>
    completions.map((completion) => ({ ...completion, hasEveryRun: false })),
  ),
  maybeRunning: Option.fromNullOr(history.running),
  maybeQueued: Option.fromNullOr(history.queued),
  maybeArrivals: Option.fromUndefinedOr(history.arrivals),
});

/** What each place did: metrics for the runs that finished there during a window. */
export const activityRuntime = (history: ActivityHistory): ActivityRuntime =>
  summarizeHistory(readHistory(history), { metrics: "local", localCounts: "available" });

/**
 * The same for the dashboard's Finished view. Steps and incoming queues report `finishedThrough` and metrics for runs that
 * finished the workflow during the window, including earlier attempts through that finish. If only finished runs were read,
 * `localCounts: "unavailable"` keeps partial local arrivals and completions from being displayed.
 */
export const finishedActivityRuntime = (history: ActivityHistory, { localCounts }: { readonly localCounts: "available" | "unavailable" }): ActivityRuntime =>
  summarizeHistory(readHistory(history), { metrics: "finished", localCounts });
