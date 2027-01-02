import { Clock, Data, Duration, Effect, Option, type Scope } from "effect";
import { programEnvironment } from "./program-environment";

/** Why a mirror's lock could not be held: another writer kept it past the wait, or this machine cannot lock at all. */
export class MirrorLockError extends Data.TaggedError("MirrorLockError")<{ readonly lockPath: string; readonly cause: string }> {
  override get message() {
    return `the mirror lock ${this.lockPath} could not be held: ${this.cause}`;
  }
}

/**
 * Exclusive locks on a mirror's lock file, held by every writer of a bare mirror on a volume that several machines mount.
 * A host capability: injectable so tests can count or refuse locks.
 */
export interface IMirrorLocks {
  /** Holds an exclusive lock on `lockPath` until the scope closes; fails once `timeoutMs` passes without getting it. */
  hold(input: { readonly lockPath: string; readonly timeoutMs: number }): Effect.fn.Return<void, MirrorLockError, Scope.Scope>;
}

/** How often a waiting writer asks for the lock again. */
const RETRY_EVERY_MS = 250;

interface HeldLock {
  readonly release: () => Promise<void>;
}

/**
 * One try at the lock with `flock(1)` (util-linux or busybox), without waiting: `none` while another holds it. On success,
 * `flock` keeps the lock while its child reads this process's pipe, so the lock ends when the pipe closes: on release, and
 * when this process dies. On NFS, Linux emulates `flock` as a byte-range lock on the whole file, which the server keeps for
 * the holder's lease and releases when a dead client's lease expires (flock(2); RFC 8881 §8.4.1).
 */
const tryFlock = async (lockPath: string): Promise<Option.Option<HeldLock>> => {
  const proc = Bun.spawn(["flock", "-x", "-n", lockPath, "sh", "-c", "echo held; exec cat"], {
    env: programEnvironment(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (!first.done && new TextDecoder().decode(first.value).startsWith("held")) {
    return Option.some({
      release: async () => {
        await proc.stdin.end();
        await proc.exited;
      },
    });
  }
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  // flock -n exits 1, saying nothing, when another holds the lock. busybox's flock also exits 1 when it can't open the
  // lock file, as when the machine's user may not write where it goes, but says so: that is no reason to wait.
  if (exitCode === 1 && stderr.trim() === "") return Option.none();
  throw new Error(`flock exited with code ${exitCode}: ${stderr.trim()}`);
};

/** The machine's own `flock`: works on a local disk and on the NFSv4.1 shares compute connectors mount. */
export const flockMirrorLocks: IMirrorLocks = {
  *hold(input) {
    const { lockPath, timeoutMs } = input;
    if (Option.isNone(Option.fromNullOr(Bun.which("flock")))) {
      return yield* Effect.fail(new MirrorLockError({ lockPath, cause: "flock is not on this machine's image; util-linux or busybox provides it" }));
    }
    const attempt = Effect.tryPromise({
      try: () => tryFlock(lockPath),
      catch: (cause) => new MirrorLockError({ lockPath, cause: String(cause) }),
    });
    const acquire = Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
      while (true) {
        const maybeHeld = yield* attempt;
        if (Option.isSome(maybeHeld)) return maybeHeld.value;
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return yield* Effect.fail(
            new MirrorLockError({
              lockPath,
              cause: `another writer held it for more than ${Math.round(timeoutMs / 1000)} s, so this run fails and its task is tried again`,
            }),
          );
        }
        yield* Effect.sleep(Duration.millis(RETRY_EVERY_MS));
      }
    });
    yield* Effect.acquireRelease(acquire, (held) => Effect.promise(() => held.release()));
  },
};
