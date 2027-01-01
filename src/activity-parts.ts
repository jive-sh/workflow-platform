import { Option, Record } from "effect";
import type { ActivityFinished, ActivityFinishedPlace, ActivityLive, ActivityNow, ActivityRuntime, ActivityWindows } from "./activity";
import { liveTasksOf, UNREAD_WINDOW } from "./activity-summary";
import { optionalField } from "./optional-field";

/**
 * A runtime comes in two parts: what its tasks do now (`ActivityNow`, which a page follows live) and what finished in its
 * windows (`ActivityFinished`, which a page reads when it shows it). This module turns a runtime into its history and
 * puts the two parts back together, so each reader shows the figures one whole runtime would.
 */

/** Windows no history was read for. */
const UNREAD_WINDOWS: ActivityWindows = { 1: UNREAD_WINDOW, 24: UNREAD_WINDOW, 168: UNREAD_WINDOW };

/** A runtime's history alone, as `activityFinished` answers. */
export const activityFinishedOf = (runtime: ActivityRuntime): ActivityFinished => {
  const historyOf = (place: { readonly windows: ActivityWindows }): ActivityFinishedPlace => ({ windows: place.windows });
  return {
    asOf: runtime.asOf,
    workflow: historyOf(runtime.workflow),
    steps: Record.map(runtime.steps, historyOf),
    edges: Record.map(runtime.edges, historyOf),
    ...optionalField(
      "ends",
      Option.map(Option.fromUndefinedOr(runtime.ends), (ends) => Record.map(ends, historyOf)),
    ),
  };
};

/**
 * One runtime from its two parts, as of `asOf`: each place's live tasks from `now`, and its windows from `maybeFinished`,
 * or windows that say nothing is known when no history was read. The ends have no live tasks, and are there only with a
 * history. A whole runtime can be given as `now`: only its live tasks are taken.
 */
export const activityRuntimeOf = (input: {
  readonly asOf: number;
  readonly now: ActivityNow;
  readonly maybeFinished: Option.Option<ActivityFinished>;
}): ActivityRuntime => {
  const { asOf, now, maybeFinished } = input;
  const windowsOf = (maybePlace: Option.Option<ActivityFinishedPlace>) =>
    Option.match(maybePlace, { onNone: () => UNREAD_WINDOWS, onSome: (place) => place.windows });
  const placesOf = (live: Readonly<Record<string, ActivityLive>>, history: (finished: ActivityFinished) => Readonly<Record<string, ActivityFinishedPlace>>) =>
    Record.map(live, (place, id) => ({
      ...liveTasksOf(place),
      windows: windowsOf(Option.flatMap(maybeFinished, (finished) => Record.get(history(finished), id))),
    }));
  return {
    asOf,
    ...optionalField("modelGroups", Option.fromUndefinedOr(now.modelGroups)),
    workflow: { ...liveTasksOf(now.workflow), windows: windowsOf(Option.map(maybeFinished, (finished) => finished.workflow)) },
    steps: placesOf(now.steps, (finished) => finished.steps),
    edges: placesOf(now.edges, (finished) => finished.edges),
    ...optionalField(
      "ends",
      Option.flatMap(maybeFinished, (finished) =>
        Option.map(Option.fromUndefinedOr(finished.ends), (ends) => Record.map(ends, (end) => ({ running: [], queued: [], windows: end.windows }))),
      ),
    ),
  };
};
