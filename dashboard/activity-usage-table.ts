import { Array as Arr, Option, Record } from "effect";
import type { ActivityModel, ActivityModelWindow } from "../src/activity";
import { escape } from "./panel";

/** Quota names arrive as "5-hour", "7d" or "weekly Fable". The last word is the one model that limit covers. */
const quotaName = /^(?:(\d+)[- ]?(minute|min|m|hour|hr|h|day|d|week|w|month)s?|(daily|day|weekly|week|monthly|month))(?: (\S.*))?$/i;
const units: Readonly<Record<string, string>> = {
  minute: "min",
  min: "min",
  m: "min",
  hour: "hr",
  hr: "hr",
  h: "hr",
  day: "day",
  d: "day",
  daily: "day",
  week: "week",
  w: "week",
  weekly: "week",
  month: "month",
  monthly: "month",
};

export function windowText(window: string) {
  const maybeMatch = Option.fromNullOr(quotaName.exec(window.trim()));
  if (Option.isNone(maybeMatch)) return window;
  /** A group of the pattern; none when the name has no such part. */
  const part = (index: number) => Option.flatMap(Arr.get(maybeMatch.value, index), (text) => Option.fromUndefinedOr(text));
  const count = Option.match(part(1), { onNone: () => 1, onSome: Number });
  // The pattern matches only units this table has.
  const name = Option.getOrThrow(
    Option.flatMap(
      Option.orElse(part(2), () => part(3)),
      (word) => Record.get(units, word.toLowerCase()),
    ),
  );
  const length = name === "day" && count === 7 ? "1 week" : count + " " + name;
  return Option.match(part(4), { onNone: () => length, onSome: (model) => length + " " + model });
}

export function timeLeftText(ms: number) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "<1m";
  const hours = Math.round(minutes / 60);
  const parts =
    minutes < 24 * 60
      ? ([
          [Math.floor(minutes / 60), "h"],
          [minutes % 60, "m"],
        ] as const)
      : ([
          [Math.floor(hours / 24), "d"],
          [hours % 24, "h"],
        ] as const);
  return parts.flatMap(([amount, unit]) => (amount ? [amount + unit] : [])).join(" ");
}

const usedText = (remainingPercent: number) => {
  const used = 100 - remainingPercent;
  const rounded = Number(used.toFixed(1));
  // Rounding must not make a started or unfinished allowance look untouched or exhausted.
  if (rounded === 0 && used > 0) return "<0.1%";
  if (rounded === 100 && used < 100) return ">99.9%";
  return rounded + "%";
};

/** A reading from before its window started over no longer says what is used. */
export function windowUsage(reading: ActivityModelWindow, now: number) {
  const maybeResetsAt = Option.fromUndefinedOr(reading.resetsAt);
  const passed = Option.exists(maybeResetsAt, (resetsAt) => resetsAt <= now);
  const maybeRemaining = Option.filter(Option.fromNullOr(reading.remainingPercent), () => !passed);
  return {
    window: windowText(reading.window),
    used: Option.match(maybeRemaining, { onNone: () => "Unknown", onSome: usedText }),
    resets: Option.match(maybeResetsAt, { onNone: () => "Unknown", onSome: (resetsAt) => (passed ? "Passed" : timeLeftText(resetsAt - now)) }),
  };
}

/** The connector a model is bound to, by the name it may be shown under. */
export const connectorOf = (model: ActivityModel): Option.Option<string> => Option.filter(Option.fromUndefinedOr(model.connector), (name) => name.length > 0);
/** A model's readings: none when they aren't known, and an empty list when its connector reports none. */
export const windowsOf = (model: ActivityModel): Option.Option<readonly ActivityModelWindow[]> => Option.fromNullishOr(model.windows);
export const planOf = (model: ActivityModel): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(model.subscription), (subscription) => Option.fromUndefinedOr(subscription.plan));

/** Why a model has no readings to show; none when it has some. */
export const findUsageNote = (model: ActivityModel): Option.Option<string> => {
  if (Option.isNone(connectorOf(model))) return Option.some("Subscription unavailable");
  return Option.match(windowsOf(model), {
    onNone: () => Option.some("Usage unavailable"),
    onSome: (windows) => (windows.length > 0 ? Option.none() : Option.some("No usage windows")),
  });
};

/** Models on one subscription share its rows. Older reports have no ID, so only identical readings are combined. */
export function subscriptionUsage({ choices, now }: { choices: readonly ActivityModel[]; now: number }) {
  const subscriptions = new Map<string, ActivityModel>();
  for (const model of choices) {
    const maybeConnector = connectorOf(model);
    const maybeSubscription = Option.fromUndefinedOr(model.subscription);
    const key = JSON.stringify(
      Option.isNone(maybeConnector)
        ? ["model", model.name]
        : Option.isSome(maybeSubscription)
          ? ["id", maybeSubscription.value.id]
          : ["reading", maybeConnector.value, Option.getOrElse(windowsOf(model), () => "unknown")],
    );
    if (!subscriptions.has(key)) subscriptions.set(key, model);
  }
  /** What a model's subscription is called: its plan, or its connector where the plan isn't known. */
  const calledOf = (model: ActivityModel) =>
    Option.filter(
      Option.flatMap(connectorOf(model), (connector) => Option.orElse(planOf(model), () => Option.some(connector))),
      (name) => name.length > 0,
    );
  const models = [...subscriptions.values()];
  return models.map((model) => {
    const maybeNamed = Option.all({ called: calledOf(model), connector: connectorOf(model) });
    return {
      // An unbound choice has no account to name. Two accounts on one plan also need their connector names.
      name: Option.match(maybeNamed, {
        onNone: () => model.name,
        onSome: ({ called, connector }) => {
          const repeated = models.filter((other) => Option.contains(calledOf(other), called)).length > 1;
          return repeated && called !== connector ? `${called} (${connector})` : called;
        },
      }),
      maybeNote: findUsageNote(model),
      windows: Option.getOrElse(
        Option.flatMap(connectorOf(model), () => windowsOf(model)),
        () => [],
      ).map((window) => windowUsage(window, now)),
    };
  });
}

/** The contents of a group's table, with one body per subscription. */
export function usageTableHtml(input: Parameters<typeof subscriptionUsage>[0]) {
  const bodies = subscriptionUsage(input).map(({ name, maybeNote, windows }) => {
    const heading = `<th scope="rowgroup" rowspan="${Math.max(1, windows.length)}">${escape(name)}</th>`;
    const rows = Option.match(maybeNote, {
      onNone: () => windows.map(({ window, used, resets }) => `<td>${escape(window)}</td><td>${escape(used)}</td><td>${escape(resets)}</td>`),
      onSome: (note) => [`<td colspan="3">${note}</td>`],
    });
    return `<tbody>${rows.map((cells, index) => `<tr>${index ? "" : heading}${cells}</tr>`).join("")}</tbody>`;
  });
  const columns = ["Subscription", "Window", "Used", "Resets"].map((title) => `<th scope="col">${title}</th>`);
  return `<thead><tr>${columns.join("")}</tr></thead>${bodies.join("")}`;
}
