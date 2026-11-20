/**
 * THE SPENDING LIMIT IN WORDS (`spending-limit.ts`): what it is set to, the week's reading against it, whether it holds, and
 * which agent steps wait on it. Each state is said in words, first in its line; a colour on the page only repeats it. Pure,
 * with no React and no JSX, so a test reads it without a page.
 */
import type { SpendingLimitState } from '../spending-limit';
import type { PhaseRunsNow } from '../views/runs-now';
import { percentCut, whenAgo } from '../views/format';

/** One agent step the limit holds runs at, and how many. */
export interface HeldStep {
  readonly workflow: string;
  readonly step: string;
  readonly runs: number;
}

/** Every agent step the limit holds a run at now, from where runs are now. */
export const heldSteps = (runsNow: ReadonlyArray<PhaseRunsNow>): ReadonlyArray<HeldStep> =>
  runsNow.flatMap((p) => p.workflows.flatMap((w) => w.steps.filter((s) => s.heldBySpendingLimit > 0).map((s) => ({ workflow: w.workflow, step: s.step, runs: s.heldBySpendingLimit }))));

/** What the limit is set to: "agents stop at 95% of the week (the default)". */
export const spendingSettingWords = (s: Pick<SpendingLimitState, 'limitPercent' | 'setAt'>): string =>
  `Spending limit: agents stop at ${s.limitPercent}% of the week${s.setAt === null ? ' (the default)' : ''}`;

/** The week's reading against the limit, and whether it holds every agent step. */
export const spendingVerdictWords = (s: SpendingLimitState, now: number): string => {
  if (s.reading === null) {
    return s.failedSince === null
      ? "Holds nothing: there is no reading of the week's use yet."
      : `Holds nothing: there is no good reading of the week's use yet; the newest read failed at ${whenAgo(s.failedSince.at, now)}: ${s.failedSince.error}`;
  }
  const reading = `the week's use is ${percentCut(s.reading.usedPercent)}, read ${whenAgo(s.reading.readAt, now)}`;
  return s.holds
    ? `Holding every agent step: ${reading}, at or past the limit. Each waits before its agent call until a reading is below ${s.limitPercent}%.`
    : `Holds nothing: ${reading}, below the limit.`;
};

/** Why the reading is stale and what the limit does meanwhile; none while it is current. */
export const spendingStaleWords = (s: SpendingLimitState, now: number): string | null => {
  if (!s.stale) return null;
  return s.failedSince === null
    ? "The reading is stale: none came since. The limit keeps that reading's verdict until a new one."
    : `The reading is stale: the newest read failed at ${whenAgo(s.failedSince.at, now)} (${s.failedSince.error}). The limit keeps the last good reading's verdict until a read succeeds.`;
};

/** Which agent steps wait on it; none to say while it holds nothing and nothing waits. */
export const heldStepsWords = (s: Pick<SpendingLimitState, 'holds'>, held: ReadonlyArray<HeldStep>): string | null => {
  if (held.length === 0) return s.holds ? 'No agent step has reached it yet.' : null;
  return `Waiting on it: ${held.map((h) => `${h.workflow}, step ${h.step} (${h.runs} run${h.runs === 1 ? '' : 's'})`).join('; ')}.`;
};
