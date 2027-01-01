import { Option } from "effect";
import { isTrue } from "../optional-field";
import { ORG_SESSION_TOKEN_PREFIX } from "../session";
import type { Launch } from "./tables";

/** How many machines of a step may end in a row before taking a task before the launcher holds the step. */
export const START_FAILURES_BEFORE_HOLD = 3;

/** How long a held step waits after its last machine ended before the launcher tries one machine of it again. */
export const HELD_STEP_RETRY_MS = 60 * 60_000;

/** How much of a machine's output its launch keeps when the machine ended before taking a task: the end of it. */
export const KEPT_OUTPUT_CHARACTERS = 500;

/** How a launched machine ended that says nothing about its resource: the launcher removed it, or it exited cleanly. */
const NEUTRAL_ENDS: ReadonlySet<string> = new Set(["removed", "succeeded"]);

/** Whether a launch's result says its resource failed: any end but a neutral one. A launch that never started counts. */
export const isFailedEnd = (result: string): boolean => !NEUTRAL_ENDS.has(result);

/** Whether a launch's result says a machine ran and then failed: a failed end of a launch the connector started. */
export const isFailedMachine = (result: string): boolean => isFailedEnd(result) && !result.startsWith("not started:");

const SESSION_TOKEN = new RegExp(`${ORG_SESSION_TOKEN_PREFIX}\\S*`, "g");

/** A machine's output with every organization session token in it removed, as a launch keeps any of it. Pure. */
export const withoutSessionTokens = (output: string): string => output.replaceAll(SESSION_TOKEN, "[session token removed]");

/**
 * The end of a machine's output as its launch keeps it, with every organization session token in it removed: the machine's
 * environment holds its session, and a custom command may print anything. None for output with nothing left in it.
 */
export const keptOutputOf = (output: string): Option.Option<string> =>
  Option.liftPredicate(withoutSessionTokens(output).slice(-KEPT_OUTPUT_CHARACTERS).trim(), (kept) => kept.length > 0);

/** What a step's machines are, as the launcher would start one now: its fingerprint and the platform version it would run. */
export interface StepAssignment {
  readonly step: string;
  readonly identity: string;
  readonly platformVersion: string;
}

/** What a hold reads of an ended launch. */
export type LaunchEnd = Pick<Launch, "step" | "assignment" | "result" | "endedAt" | "endedBeforeTask">;

/** A step whose last machines all ended before taking a task. */
export interface StartHold {
  /** How many in a row, the newest first. */
  readonly failures: number;
  /** When the launcher may try one machine of the step again. */
  readonly nextTryAt: number;
}

/**
 * The hold on a step, from its organization's ended launches, newest first: some once its last `START_FAILURES_BEFORE_HOLD`
 * machines with this same fingerprint and platform version all ended before taking a task. Any other end of such a machine
 * (it took a task, or exited cleanly or was removed, so its worker ran) ends the run of failures; machines of another
 * fingerprint or platform version, and launches the connector never started, don't count. Pure.
 */
export const findStartHold = (ended: ReadonlyArray<LaunchEnd>, assignment: StepAssignment): Option.Option<StartHold> => {
  let failures = 0;
  let maybeLastEnd = Option.none<number>();
  for (const row of ended) {
    const isSame = Option.exists(
      Option.fromUndefinedOr(row.assignment),
      (own) =>
        Option.contains(Option.fromUndefinedOr(row.step), assignment.step) &&
        Option.contains(Option.fromUndefinedOr(own.identity), assignment.identity) &&
        Option.contains(Option.fromUndefinedOr(own.platformVersion), assignment.platformVersion) &&
        !Option.exists(Option.fromUndefinedOr(row.result), (result) => result.startsWith("not started:")),
    );
    if (!isSame) continue;
    if (!isTrue(Option.fromUndefinedOr(row.endedBeforeTask))) break;
    failures++;
    maybeLastEnd = Option.orElse(maybeLastEnd, () => Option.fromUndefinedOr(row.endedAt));
  }
  if (failures < START_FAILURES_BEFORE_HOLD) return Option.none();
  return Option.map(maybeLastEnd, (lastEnd) => ({ failures, nextTryAt: lastEnd + HELD_STEP_RETRY_MS }));
};
