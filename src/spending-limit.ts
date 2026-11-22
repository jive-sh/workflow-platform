/**
 * THE SPENDING LIMIT: ONE SETTING FOR THE WHOLE ACCOUNT, "AGENTS STOP AT X% OF THE WEEK". Alex, 2026-11-20: "ideally the
 * workflow platform offers a configurable spending limit", and, of this design, "yes to building the spending limit".
 *
 * While the project's newest good reading of its week (`WorkflowProject.weekUsage`) is at or past X, no run of any workflow
 * is given an agent claim (`steps.ts` `claimAgentsOrEnd`), and a run already holding one ends before its next agent call
 * (`beforeAgentCall`), as at an agents' limit of 0: its task goes to the back of its queue, marked as needing an agent,
 * with why in words. Nothing waits, and an agent call already going is never cut off. Runs take claims again once a reading
 * is below X, which the week's reset brings: the project tells the platform of each reading it takes (`readingTaken`), and
 * a verdict that changed has the run planner plan again and wakes every Pick. None is set: X is 95
 * (`DEFAULT_SPENDING_LIMIT_PERCENT`).
 *
 * IT JUDGES THE ACCOUNT'S WEEK, NOT A COUNT OF TOKENS, because the week is the one figure that also counts spending the
 * platform cannot see: agent threads run by hand, outside any workflow, which no step record holds. They were 73% of the
 * spending of the week that ran out on 2026-11-01, 57 hours before its reset (the first project's `usage/pace.ts`).
 *
 * A READING THAT FAILS OR GROWS OLD NEVER LIFTS IT. The rule judges the newest good reading, however old, so a hold stands
 * until a good reading below X, and a page says the reading is stale and why. That holds past the reset the reading named
 * too: with every read failing, no agent is given until one succeeds, rather than spend on a week nobody can see. A week that
 * cannot be read at all holds the same way. With no good reading yet there is nothing to judge, and nothing is held. A
 * project that reads no week has no spending limit.
 */
import { Effect, pipe, Result } from 'effect';
import type { PickWakes } from './pick-wakes';
import type { WeekUsage, WeekUsageNow, WeekUsageReading } from './project';
import { SET_SPENDING_LIMIT_SQL, type LimitStore, type StoredSpendingLimit } from './storage/budgets';
import type { StorageError } from './storage/storage-error';
import { percentCut } from './views/format';

/** The percent of the week at which agents stop where none is set. */
export const DEFAULT_SPENDING_LIMIT_PERCENT = 95;

/** The spending limit against the newest reading of the week, for a page and for the rule. */
export interface SpendingLimitState {
  /** The percent of the week at which agents stop. */
  readonly limitPercent: number;
  /** When it was set, unix seconds; none while it is the default. */
  readonly setAt: number | null;
  /** The newest good reading, which the verdict rests on; none before the first. */
  readonly reading: WeekUsageReading | null;
  /** The newest read, where it failed after that one. */
  readonly failedSince: WeekUsageNow['failedSince'];
  /** Whether the reading is stale: a read failed since, or it is older than the project's time between readings allows. */
  readonly stale: boolean;
  /** Whether it withholds every agent now. */
  readonly holds: boolean;
}

/** The limit against the week now. Pure. */
export const judgeSpending = (input: {
  readonly limit: StoredSpendingLimit | null;
  readonly usage: WeekUsageNow;
  readonly staleAfterSeconds: number;
  readonly now: number;
}): SpendingLimitState => {
  const limitPercent = input.limit === null ? DEFAULT_SPENDING_LIMIT_PERCENT : input.limit.weekPercent;
  const good = input.usage.good;
  return {
    limitPercent,
    setAt: input.limit === null ? null : input.limit.changedAt,
    reading: good,
    failedSince: input.usage.failedSince,
    stale: good !== null && (input.usage.failedSince !== null || input.now - good.readAt > input.staleAfterSeconds),
    holds: good !== null && good.usedPercent >= limitPercent,
  };
};

export interface SpendingLimit {
  /**
   * Why no agent can be had now, in words, until a reading or the limit changes; none while it holds nothing. The reason a
   * run ends and marks its task as needing an agent (`steps.ts` `claimAgentsOrEnd`).
   */
  readonly holdsAgents: () => Effect.Effect<string | null>;
  /** The limit against the newest reading, for a page; none for a project that reads no week. */
  readonly state: (now: number) => Effect.Effect<SpendingLimitState | null, StorageError>;
  /**
   * The project took a reading of its week. Where the verdict changed since the last one, or a run found the week
   * unreadable since, the run planner plans again and every Pick is woken: a reading below the limit lets runs claim again.
   */
  readonly readingTaken: () => Effect.Effect<void>;
  /**
   * THE ONE WAY TO SET IT, for the project's route: checks the percent asked, stores it with the platform's statement
   * through the project's `write`, wakes every Pick (relayed to the process its runs go in), and says in the log
   * who asked (`from`), as the routes that set a workflow's limits do. A refused one changes nothing.
   */
  readonly set: <E>(r: {
    readonly weekPercent: unknown;
    readonly from: string;
    readonly write: (statement: { readonly sql: string; readonly params: ReadonlyArray<number> }) => Effect.Effect<unknown, E>;
  }) => Effect.Effect<{ readonly ok: true; readonly weekPercent: number } | { readonly ok: false; readonly error: string }, E>;
}

export const makeSpendingLimit = (deps: { readonly store: LimitStore; readonly usage: WeekUsage | null; readonly wakes: PickWakes }): SpendingLimit => {
  const { usage } = deps;
  const state = (now: number): Effect.Effect<SpendingLimitState | null, StorageError> =>
    usage === null ? Effect.succeed(null) : Effect.map(
      Effect.all({ limit: deps.store.spendingLimit(), week: usage.now() }),
      ({ limit, week }) => judgeSpending({ limit, usage: week, staleAfterSeconds: usage.staleAfterSeconds, now }),
    );
  /** What the last reading told held, in this process; none before the first. */
  let heldAtLastReading: boolean | null = null;
  /** A run found the week unreadable since the last reading, so the next reading wakes every Pick, whatever its verdict. */
  let unreadSinceLastReading = false;
  return {
    holdsAgents: () => pipe(
      state(Date.now() / 1000),
      Effect.map((s): string | null => (s === null || !s.holds || s.reading === null ? null
        : `the week's use is ${percentCut(s.reading.usedPercent)}, at or past the spending limit of ${s.limitPercent}%`)),
      Effect.catchTag('StorageError', (e) => Effect.sync((): string => {
        unreadSinceLastReading = true;
        return `the week's use could not be read (${e.reason}), so the spending limit holds`;
      })),
    ),
    state,
    readingTaken: () => Effect.gen(function* () {
      const judged = yield* Effect.result(state(Date.now() / 1000));
      if (Result.isFailure(judged)) return yield* Effect.logError(`[spending limit] a reading was taken and could not be judged: ${judged.failure.reason}`);
      const holds = judged.success !== null && judged.success.holds;
      if (holds === heldAtLastReading && !unreadSinceLastReading) return;
      if (holds !== heldAtLastReading && judged.success !== null) {
        yield* Effect.log(`[spending limit] ${holds ? 'withholds every agent' : 'holds nothing'}: the week's use is ${judged.success.reading === null ? 'not read yet' : percentCut(judged.success.reading.usedPercent)}, the limit ${judged.success.limitPercent}%`);
      }
      heldAtLastReading = holds;
      unreadSinceLastReading = false;
      // It changes whether any run can take work (`steps.ts` `whyNoRunCanTakeWork`): the run planner plans again too.
      deps.wakes.runPlanChanged({ workflow: null, source: holds ? 'a reading at or past the spending limit' : 'a reading below the spending limit' });
    }),
    set: (r) => Effect.gen(function* () {
      const weekPercent = r.weekPercent;
      if (typeof weekPercent !== 'number' || !Number.isInteger(weekPercent) || weekPercent < 0 || weekPercent > 100) {
        return { ok: false as const, error: 'weekPercent must be a whole number from 0 to 100' };
      }
      yield* r.write({ sql: SET_SPENDING_LIMIT_SQL, params: [weekPercent, Date.now() / 1000] });
      deps.wakes.runPlanChanged({ workflow: null, source: 'the spending limit set' });
      yield* Effect.log(`[spending limit] ${weekPercent}%, from ${r.from}`);
      return { ok: true as const, weekPercent };
    }),
  };
};
