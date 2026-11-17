/**
 * THE ENGINE'S STORAGE, IN THE PROJECT'S ONE DATABASE, NEVER WAITING INSIDE SQLITE: effect/cluster's SQL message and runner
 * storage, each call tried again every 20 ms while yielding when it meets a held lock, on a client that waits 0 ms.
 *
 * Why: the engine ran in the project's database once, and on 2026-11-01 from 05:38 to 05:52 UTC every writer in every
 * process failed. A connection waiting inside SQLite holds its thread, and the transaction that thread holds on another
 * connection of the same file can then never finish (`STORAGE.md`). The engine's own client waited (`busyTimeout`), so it
 * kept a file of its own. Here no call waits inside SQLite: one that meets the lock fails at once and is tried again from
 * the Effect scheduler, so whatever this thread holds can finish meanwhile. Retrying a whole call is safe: a call that
 * meets the lock has written nothing, since every engine transaction takes the lock at its start (`BEGIN IMMEDIATE`).
 *
 * The same as `SingleRunner.layer` (`effect/cluster`) but for the two storages.
 */
import { Cause, Effect, Exit, Layer, Schedule } from 'effect';
import { MessageStorage, RunnerHealth, Runners, RunnerStorage, Sharding, ShardingConfig, Snowflake, SqlMessageStorage, SqlRunnerStorage } from 'effect/cluster';

/** A held lock, anywhere in a failure's chain of causes. */
export const isHeldLock = (failure: unknown): boolean => {
  const seen = new Set<unknown>();
  const look = (e: unknown): boolean => {
    if (e === null || e === undefined || seen.has(e)) return false;
    seen.add(e);
    if (typeof e === 'string') return /database is locked|SQLITE_BUSY/i.test(e);
    if (typeof e !== 'object') return false;
    const o = e as { readonly message?: unknown; readonly code?: unknown; readonly cause?: unknown; readonly reason?: unknown };
    return look(o.message) || look(o.code) || look(o.reason) || look(o.cause) || /database is locked|SQLITE_BUSY/i.test(String(e));
  };
  return look(failure);
};

/** An effect tried again every 20 ms for up to 30 s while it meets a held lock. */
export const retryHeldLock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.retry(effect, { while: isHeldLock, times: 1500, schedule: Schedule.spaced('20 millis') });

/**
 * The same for a storage's construction, whose migrations meet the lock as a defect (effect/cluster runs them `orDie`):
 * tried again while its failure or defect is a held lock.
 */
const retryHeldLockAtStart = <A, E, R>(effect: Effect.Effect<A, E, R>, triesLeft = 1500): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
    if (triesLeft > 0 && isHeldLock(Cause.squash(exit.cause))) return Effect.andThen(Effect.sleep('20 millis'), retryHeldLockAtStart(effect, triesLeft - 1));
    return Effect.failCause(exit.cause);
  });

/**
 * A storage whose every call, an effect or a function returning one, is tried again while it meets a held lock: each call a
 * span (`<storage>.<call>`) over all its tries, so a trace shows how long a call waited on the lock.
 */
const retrying = <S extends object>(storage: S, spanPrefix: string): S =>
  Object.fromEntries(Object.entries(storage).map(([name, member]) => {
    const traced = <A, E, R>(call: Effect.Effect<A, E, R>) => Effect.withSpan(retryHeldLock(call), `${spanPrefix}.${name}`);
    if (Effect.isEffect(member)) return [name, traced(member)];
    if (typeof member === 'function') {
      return [name, (...args: Array<unknown>) => {
        const out = (member as (...a: Array<unknown>) => unknown).apply(storage, args);
        return Effect.isEffect(out) ? traced(out) : out;
      }];
    }
    return [name, member];
  })) as S;

/** The message storage: effect/cluster's SQL one, its migrations included, with every call retried on a held lock. */
export const lockRetryingMessageStorage = Layer.effect(
  MessageStorage.MessageStorage,
  Effect.flatMap(retryHeldLockAtStart(SqlMessageStorage.makeEncoded()), (encoded) => MessageStorage.makeEncoded(retrying(encoded, 'MessageStorage'))),
).pipe(Layer.provide(Snowflake.layerGenerator));

/** The runner storage, the same way. */
export const lockRetryingRunnerStorage = Layer.effect(
  RunnerStorage.RunnerStorage,
  Effect.map(retryHeldLockAtStart(SqlRunnerStorage.make({})), (storage) => RunnerStorage.RunnerStorage.of(retrying(storage, 'RunnerStorage'))),
);

/** One process's runner on these two storages: `SingleRunner.layer` with `runnerStorage: 'sql'`, but never waiting. */
export const lockRetryingSingleRunner = (shardingConfig: Partial<ShardingConfig.ShardingConfig['Service']>) =>
  Sharding.layer.pipe(
    Layer.provideMerge(Runners.layerNoop),
    Layer.provideMerge(lockRetryingMessageStorage),
    Layer.provide([Layer.orDie(lockRetryingRunnerStorage), RunnerHealth.layerNoop]),
    Layer.provide(ShardingConfig.layerFromEnv(shardingConfig)),
  );
