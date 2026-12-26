import { type Infer, v } from "convex/values";
import { Option, Schema } from "effect";
import { optionalField } from "./optional-field";

/**
 * THE ORGANIZATION'S SPENDING LIMIT: one number across every workflow, beside each workflow's own budgets. While the
 * newest good reading of what the organization has spent is at or past it, no agent step of any workflow is given out;
 * code steps go on. The organization keeps the limit and its readings (`jive-abstract-organization`) and holds agent
 * steps back in its `take`; this module is the rule both it and a page judge by.
 *
 * `used` and `limit` are in one unit, the unit of the reading that is recorded. A failed read never lifts a hold: the
 * rule judges the newest good reading, however old, and says when a read failed since. With no good reading yet, or no
 * limit set, nothing is held.
 */

/** The limit as set, and when (unix milliseconds). */
export const spendingLimitSetValidator = v.object({ limit: v.number(), setAt: v.number() });
export type SpendingLimitSet = Infer<typeof spendingLimitSetValidator>;

/** A good reading: how much is spent in the period it reads, when it was read, and when that period resets, where it does. */
export const spendingReadingValidator = v.object({ used: v.number(), readAt: v.number(), resetsAt: v.optional(v.number()) });
export type SpendingReading = Infer<typeof spendingReadingValidator>;

/** A read that failed, and why. */
export const spendingReadFailureValidator = v.object({ error: v.string(), at: v.number() });
export type SpendingReadFailure = Infer<typeof spendingReadFailureValidator>;

/** The limit against the newest reading: what a page shows, and whether agent steps are held. */
export const spendingLimitStateValidator = v.object({
  limit: v.union(v.null(), spendingLimitSetValidator),
  reading: v.union(v.null(), spendingReadingValidator),
  /** The newest read, where it failed after the newest good one. */
  failedSince: v.union(v.null(), spendingReadFailureValidator),
  /** Whether every agent step is held back now. */
  holds: v.boolean(),
});
export type SpendingLimitState = Infer<typeof spendingLimitStateValidator>;

const Missing = Schema.OptionFromNullOr(Schema.Never);
/** What the state says of a limit, a reading or a failure there isn't: null. */
const NOTHING_READ = Schema.encodeSync(Schema.Struct({ limit: Missing, reading: Missing, failedSince: Missing }))({
  limit: Option.none(),
  reading: Option.none(),
  failedSince: Option.none(),
});

/** The limit against the newest good reading. Pure. */
export const judgeSpending = (input: {
  readonly limit: Option.Option<SpendingLimitSet>;
  readonly reading: Option.Option<SpendingReading>;
  readonly failedSince: Option.Option<SpendingReadFailure>;
}): SpendingLimitState => ({
  ...NOTHING_READ,
  ...optionalField("limit", input.limit),
  ...optionalField("reading", input.reading),
  ...optionalField("failedSince", input.failedSince),
  holds: Option.isSome(input.limit) && Option.isSome(input.reading) && input.reading.value.used >= input.limit.value.limit,
});

/** Why agent steps are held, in words, for a step's queue and a log; none while nothing is held. Pure. */
export const spendingHoldReason = (state: SpendingLimitState): Option.Option<string> =>
  Option.map(
    Option.filter(Option.all({ limit: Option.fromNullOr(state.limit), reading: Option.fromNullOr(state.reading) }), () => state.holds),
    ({ limit, reading }) => `the organization's spending is ${reading.used}, at or past its spending limit of ${limit.limit}`,
  );

/** Whether `limit` may be set: a finite number, 0 or more. 0 holds every agent step from the first reading. Pure. */
export const isValidSpendingLimit = (limit: number): boolean => Number.isFinite(limit) && limit >= 0;
