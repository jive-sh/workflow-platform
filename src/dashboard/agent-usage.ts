/**
 * WHAT THE AGENTS' ACCOUNT HAS USED OF EACH OF ITS LIMITS, in words: generic to any project whose workflows call agents
 * on an account with usage limits. A project gives the figures (`AgentUsage`); every time is written here, on the reader's
 * device, in its own clock. Pure, with no React and no JSX, so a test reads it without a page.
 */
import { localTime, whenAgo } from '../views/format';

/** One limit of the account: a week's, a 5-hour window's. */
export interface UsageLimit {
  /** Its name in the project's words: "Week", "5-hour window". */
  readonly label: string;
  readonly usedPercent: number;
  /** When it starts again, unix seconds; none where the account does not say. */
  readonly resetsAt: number | null;
  /** Where use would stand now if it were spread evenly to the reset; none where no pace is kept for it. */
  readonly pacePercent: number | null;
  /** When it runs out at the rate so far, unix seconds; none where that is not worked out. */
  readonly runsOutAt: number | null;
}

export interface AgentUsage {
  readonly limits: ReadonlyArray<UsageLimit>;
  /** When the figures were read from the account, unix seconds; none before a first reading. */
  readonly readAt: number | null;
  /** Why the figures are not current, in words (a reading failed, or is late); none while they are. */
  readonly fault: string | null;
}

/** When a limit runs out at the rate so far, against its reset. */
const forecast = (l: UsageLimit, now: number): string | null => {
  if (l.runsOutAt === null || l.resetsAt === null) return null;
  if (l.runsOutAt >= l.resetsAt) return 'at this rate it lasts to the reset';
  return `at this rate it runs out ${localTime(l.runsOutAt, now)}, ${Math.round((l.resetsAt - l.runsOutAt) / 3600)} h before the reset`;
};

/** A limit's figure: "41% used". */
export const usedWords = (l: Pick<UsageLimit, 'usedPercent'>): string => `${Math.round(l.usedPercent)}% used`;

/** What stands beside a limit's figure: its pace line, its reset and when it runs out, each only where known. */
export const limitDetail = (l: UsageLimit, now: number): string => [
  l.pacePercent === null ? null : `pace line ${l.pacePercent.toFixed(1)}%`,
  l.resetsAt === null ? null : `resets ${localTime(l.resetsAt, now)}`,
  forecast(l, now),
].filter((x) => x !== null).join(' · ');

/** When the figures were read, or that none has been. */
export const readWords = (usage: Pick<AgentUsage, 'readAt'>, now: number): string =>
  usage.readAt === null ? 'never read' : `read ${whenAgo(usage.readAt, now)}`;
