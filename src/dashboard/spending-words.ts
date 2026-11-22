/**
 * THE SPENDING LIMIT IN WORDS (`spending-limit.ts`): what it is set to, the week's reading against it, and whether it holds.
 * Each state is said in words, first in its line; a colour on the page only repeats it. Pure, with no React and no JSX, so a
 * test reads it without a page.
 */
import type { SpendingLimitState } from '../spending-limit';
import { percentCut, whenAgo } from '../views/format';

/** What the limit is set to: "agents stop at 95% of the week (the default)". */
export const spendingSettingWords = (s: Pick<SpendingLimitState, 'limitPercent' | 'setAt'>): string =>
  `Spending limit: agents stop at ${s.limitPercent}% of the week${s.setAt === null ? ' (the default)' : ''}`;

/** The week's reading against the limit, and whether it withholds every agent. */
export const spendingVerdictWords = (s: SpendingLimitState, now: number): string => {
  if (s.reading === null) {
    return s.failedSince === null
      ? "Holds nothing: there is no reading of the week's use yet."
      : `Holds nothing: there is no good reading of the week's use yet; the newest read failed at ${whenAgo(s.failedSince.at, now)}: ${s.failedSince.error}`;
  }
  const reading = `the week's use is ${percentCut(s.reading.usedPercent)}, read ${whenAgo(s.reading.readAt, now)}`;
  return s.holds
    ? `Withholding every agent: ${reading}, at or past the limit. No run is given one, and a run holding one ends before its next agent call, its task back in its queue, until a reading is below ${s.limitPercent}%.`
    : `Holds nothing: ${reading}, below the limit.`;
};

/** Why the reading is stale and what the limit does meanwhile; none while it is current. */
export const spendingStaleWords = (s: SpendingLimitState, now: number): string | null => {
  if (!s.stale) return null;
  return s.failedSince === null
    ? "The reading is stale: none came since. The limit keeps that reading's verdict until a new one."
    : `The reading is stale: the newest read failed at ${whenAgo(s.failedSince.at, now)} (${s.failedSince.error}). The limit keeps the last good reading's verdict until a read succeeds.`;
};
