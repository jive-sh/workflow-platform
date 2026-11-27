/**
 * A RUN AN OUTSIDE SERVICE FAILED IS NO TRY. A task is blocked after `BLOCK_AFTER_TRIES` failed tries (`tasks.ts`), and
 * only a run that did its work and ended without success is one. A run that failed because a service outside it could
 * not do the work (a Claude usage limit, a model server that does not answer) says nothing about its item: counted, two
 * weekly-limit failures took an item of skill-sync's skill refinement workflow from 9 tries to 11, and it was blocked
 * for good once the limit reset (2026-11-25).
 *
 * A step says so by failing with `OutsideServiceUnavailable`. Claude's own usage-limit and rate-limit words are read the
 * same way whatever error carries them, so outcomes recorded before this error existed count right too.
 *
 * The task store counts tries in SQL, from each outcome's text (`storage/sqlite-store.ts`): `OUTSIDE_FAILURE_PATTERNS`
 * are its `LIKE` patterns, which SQLite matches without regard to ASCII case, and `isOutsideFailure` reads them the same
 * way in code.
 */
import { Data } from 'effect';

/** What a step fails with when a service outside it could not do its work: its run's outcome is no try. */
export class OutsideServiceUnavailable extends Data.TaggedError('OutsideServiceUnavailable')<{
  /** The service, by its own name: `claude`, `jev`. */
  readonly service: string;
  /** Its own words on why, such as "You've hit your weekly limit · resets 6am (UTC)". */
  readonly reason: string;
}> {}

/** The outcomes of runs an outside service failed, as SQL `LIKE` patterns on an outcome's text. */
export const OUTSIDE_FAILURE_PATTERNS: ReadonlyArray<string> = [
  'failed: OutsideServiceUnavailable:%',
  // Claude's own words: "You've hit your weekly limit · resets 6am (UTC)", "Claude usage limit reached", a 429's "rate limit".
  'failed: %hit your % limit%',
  'failed: %usage limit%',
  'failed: %rate limit%',
];

const asRegExp = (pattern: string): RegExp =>
  new RegExp(`^${pattern.split('%').map((part) => part.replace(/[.*+?^$()|[\]\\{}_]/g, (c) => (c === '_' ? '.' : `\\${c}`))).join('.*')}$`, 'is');
const OUTSIDE_FAILURES = OUTSIDE_FAILURE_PATTERNS.map(asRegExp);

/** Whether a run's outcome says an outside service failed it, as the task store reads it. */
export const isOutsideFailure = (outcome: string): boolean => OUTSIDE_FAILURES.some((p) => p.test(outcome));
