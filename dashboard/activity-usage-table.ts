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

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
// A calendar month has no fixed duration. A reset time alone cannot locate its start.
const durations: Readonly<Record<string, number>> = { min: minute, hr: hour, day, week: 7 * day };

function quotaWindow(window: string) {
  const maybeMatch = Option.fromNullOr(quotaName.exec(window.trim()));
  if (Option.isNone(maybeMatch)) return { label: window, maybeDuration: Option.none<number>() };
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
  return {
    label: Option.match(part(4), { onNone: () => length, onSome: (model) => length + " " + model }),
    maybeDuration: Option.map(Record.get(durations, name), (ms) => count * ms),
  };
}

export function timeLeftText(ms: number) {
  const minutes = Math.round(ms / minute);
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

const usedText = (used: number) => {
  const rounded = Number(used.toFixed(1));
  // Rounding must not make a started or unfinished allowance look untouched or exhausted.
  if (rounded === 0 && used > 0) return "<0.1%";
  if (rounded === 100 && used < 100) return ">99.9%";
  return rounded + "%";
};

interface ElapsedTime {
  readonly percent: number;
  readonly label: string;
}

function elapsedTime({ duration, left }: { duration: number; left: number }): Option.Option<ElapsedTime> {
  if (!Number.isSafeInteger(duration) || left <= 0 || left > duration) return Option.none();
  const elapsed = duration - left;
  const unit = duration > day && duration % day === 0 ? day : duration > hour && duration % hour === 0 ? hour : minute;
  const name = unit === day ? "day" : unit === hour ? "hour" : "minute";
  return Option.some({ percent: (elapsed / duration) * 100, label: `Now: ${name} ${Math.floor(elapsed / unit) + 1} of ${duration / unit}` });
}

/** A reading from before its window started over no longer says what is used. */
export function windowUsage(reading: ActivityModelWindow, now: number) {
  const { label, maybeDuration } = quotaWindow(reading.window);
  const maybeResetsAt = Option.filter(Option.fromUndefinedOr(reading.resetsAt), (time) => Number.isFinite(new Date(time).getTime()));
  const maybeLeft = Option.map(maybeResetsAt, (resetsAt) => resetsAt - now);
  const passed = Option.exists(maybeLeft, (left) => left <= 0);
  const maybeUsed = Option.map(
    Option.filter(Option.fromNullOr(reading.remainingPercent), () => !passed),
    (remaining) => 100 - remaining,
  );
  return {
    window: label,
    used: Option.match(maybeUsed, { onNone: () => "Unknown", onSome: usedText }),
    resets: Option.match(maybeLeft, { onNone: () => "Unknown", onSome: (left) => (passed ? "Passed" : timeLeftText(left)) }),
    maybeUsed,
    maybeResetsAt,
    maybeElapsed: Option.flatMap(Option.all({ duration: maybeDuration, left: maybeLeft }), elapsedTime),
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

interface SubscriptionSelection {
  readonly choices: readonly ActivityModel[];
  readonly model: ActivityModel;
  readonly now: number;
}

function subscriptionName({ choices, model }: SubscriptionSelection) {
  return Option.map(connectorOf(model), (connector) => {
    const plan = Option.getOrElse(planOf(model), () => connector);
    const maybeSubscription = Option.fromUndefinedOr(model.subscription);
    const others = choices.filter((other) => {
      if (other === model || Option.isNone(connectorOf(other))) return false;
      const maybePair = Option.all([maybeSubscription, Option.fromUndefinedOr(other.subscription)]);
      if (Option.exists(maybePair, ([one, two]) => one.id === two.id)) return false;
      return Option.contains(
        Option.orElse(planOf(other), () => connectorOf(other)),
        plan,
      );
    });
    if (!others.length) return plan;
    const label = plan === connector ? plan : plan + " (" + connector + ")";
    const position = choices.indexOf(model);
    return position >= 0 && others.some((other) => Option.contains(connectorOf(other), connector))
      ? label + " · " + (position + 1) + " of " + choices.length
      : label;
  });
}

const resetTime = new Intl.DateTimeFormat([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function windowHtml({ window, used, resets, maybeUsed, maybeResetsAt, maybeElapsed }: ReturnType<typeof windowUsage>) {
  const label = escape(window);
  const amount = escape(used);
  const reset = Option.match(maybeResetsAt, {
    onNone: () => "Reset time unknown",
    onSome: (time) => `${resets === "Passed" ? "Reset time passed" : "Resets in " + resets} · ${resetTime.format(time)}`,
  });
  const meter = Option.match(maybeUsed, {
    onNone: () => `role="img" aria-label="${label} usage unknown"`,
    onSome: (percent) =>
      `role="meter" aria-label="${label} used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-valuetext="${amount} used"`,
  });
  const fill = Option.match(maybeUsed, {
    onNone: () => "",
    onSome: (percent) => `<div class="usage-fill" style="width:${percent}%"></div>`,
  });
  const position = Option.isSome(maybeElapsed) ? ` style="--elapsed:${maybeElapsed.value.percent}%"` : "";
  const tick = Option.isSome(maybeElapsed) ? '<div class="usage-tick"></div>' : "";
  const caption = Option.isSome(maybeElapsed) ? `<div class="usage-now">${maybeElapsed.value.label}</div>` : "";
  return `<li class="usage-window">
    <strong>${label} usage</strong>
    <div class="usage-line"${position}>
      <div class="usage-track" ${meter}>${fill}${tick}</div>
      <div class="usage-percent" aria-hidden="true">${amount}</div>
      ${caption}
    </div>
    <div class="usage-reset">${escape(reset)}</div>
  </li>`;
}

export function subscriptionUsageHtml(selection: SubscriptionSelection) {
  const { model, now } = selection;
  const plan = Option.match(subscriptionName(selection), {
    onNone: () => "",
    onSome: (name) => `<div class="usage-plan">${escape(name)}</div>`,
  });
  const usage = Option.match(findUsageNote(model), {
    onSome: (note) => `<div class="usage-note">${note}</div>`,
    onNone: () => {
      const windows = Option.getOrElse(windowsOf(model), () => []);
      return `<ul>${windows.map((reading) => windowHtml(windowUsage(reading, now))).join("")}</ul>`;
    },
  });
  return `${plan}<div class="usage-model">${escape(model.name)}</div>${usage}`;
}
