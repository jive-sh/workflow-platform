/**
 * Holds a mirror's lock in a process of its own until it is killed, and says `held` on stdout once it has it. The lock
 * test kills it, as a machine dies while it writes.
 */
import { Array as Arr, Effect, Option } from "effect";
import { flockMirrorLocks } from "../../worker/mirror-lock";

const lockPath = Option.getOrThrowWith(Arr.get(Bun.argv, 2), () => new Error("usage: mirror-lock-holder.fixture.ts <lock path>"));

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.gen(() => flockMirrorLocks.hold({ lockPath, timeoutMs: 5_000 }));
      yield* Effect.sync(() => process.stdout.write("held\n"));
      return yield* Effect.never;
    }),
  ),
);
