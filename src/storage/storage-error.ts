/**
 * WHAT EVERY STORE FAILS WITH: a read or write it could not make. Every store method is an effect failing with this, so a
 * store on a remote database (Convex) answers the same calls the SQLite stores do, and a caller says what it does about a
 * store it cannot reach instead of the store throwing.
 */
import { Data, Effect, Schedule } from 'effect';

export class StorageError extends Data.TaggedError('StorageError')<{
  /** Which store and call: `step records: openStepRun`. */
  readonly operation: string;
  readonly reason: string;
}> {}

/** A held lock: what a connection that never waits inside SQLite throws when another holds it. */
const LOCKED = /database is locked|SQLITE_BUSY/i;

/**
 * A synchronous store's call as an effect: what it throws becomes a `StorageError` naming the call. A held lock is tried
 * again every 20 ms for up to 10 s, yielding between tries, never waiting inside SQLite: a wait there holds the thread,
 * and a transaction that thread holds on another connection of the same file could not finish (2026-11-01, `STORAGE.md`).
 */
export const storeCall = <A>(operation: string, call: () => A): Effect.Effect<A, StorageError> =>
  Effect.retry(
    Effect.try({ try: call, catch: (e) => new StorageError({ operation, reason: e instanceof Error ? e.message : String(e) }) }),
    { while: (e) => LOCKED.test(e.reason), times: 500, schedule: Schedule.spaced('20 millis') },
  );

/** A store's calls as a synchronous store makes them: each returns what its effect gives. */
export type SynchronousCalls<S> = {
  readonly [K in keyof S]: S[K] extends (...args: infer P) => Effect.Effect<infer A, StorageError> ? (...args: P) => A : never;
};

/** A synchronous store's calls as the interface's effects, each named in its failure (`storeCall`). */
export const storeCalls = <S>(store: string, calls: SynchronousCalls<S>): S =>
  Object.fromEntries(Object.entries(calls).map(([name, call]) => [name, (...args: ReadonlyArray<unknown>) => storeCall(`${store}: ${name}`, () => (call as (...a: ReadonlyArray<unknown>) => unknown)(...args))])) as S;
