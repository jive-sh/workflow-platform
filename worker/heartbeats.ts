import { Effect, Option, pipe, Result } from "effect";
import type { FromHeartbeatThread, HeartbeatsOfRun, ToHeartbeatThread } from "./heartbeat-thread";
import { PlatformCallFailed, type TaskWithdrawal } from "./platform-client";

/**
 * Whether the thread keeps the process running. While a run waits for the thread or has heartbeats in it, the process
 * must not end: a worker whose step is the only work left (a compute machine's, whose loop does nothing else) waited
 * here with nothing else pending, and Bun ended it with exit code 0 a second into the run (2026-12-04, the compute
 * check on DigitalOcean). Between runs the thread is no reason to keep the process. Bun's Worker has `ref` and
 * `unref`; the DOM's type, which a consumer's settings may use, does not, so they are called only where they exist.
 */
const keepsProcess = (worker: Worker, keep: boolean) => {
  if (keep && "ref" in worker && typeof worker.ref === "function") worker.ref();
  if (!keep && "unref" in worker && typeof worker.unref === "function") worker.unref();
};

interface Thread {
  readonly worker: Worker;
  readonly ready: Promise<void>;
}

/**
 * The worker process's one heartbeat thread (`heartbeat-thread.ts`), started on the first run that needs it. Each run's
 * heartbeats go on there, apart from the step's own work, until the run ends.
 */
const thread = (() => {
  let maybeStarted = Option.none<Thread>();
  const lost = new Map<string, (error: string) => void>();
  const withdrawn = new Map<string, (withdrawal: TaskWithdrawal) => void>();
  const gaps = new Map<string, { last: number; longestMs: number }>();
  const start = (): Thread => {
    const worker = new Worker(new URL("./heartbeat-thread.ts", import.meta.url).href);
    let markReady = () => {};
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    worker.onmessage = (event: MessageEvent<FromHeartbeatThread>) => {
      const message = event.data;
      if (message.kind === "ready") markReady();
      else if (message.kind === "lost") {
        const maybeOnLost = Option.fromUndefinedOr(lost.get(message.run));
        if (Option.isSome(maybeOnLost)) maybeOnLost.value(message.error);
      } else if (message.kind === "withdrawn") {
        const maybeOnWithdrawn = Option.fromUndefinedOr(withdrawn.get(message.run));
        if (Option.isSome(maybeOnWithdrawn)) maybeOnWithdrawn.value({ endState: message.endState });
      } else {
        const maybeGap = Option.fromUndefinedOr(gaps.get(message.run));
        if (Option.isSome(maybeGap)) {
          const gap = maybeGap.value;
          gap.longestMs = Math.max(gap.longestMs, message.at + message.ms - gap.last);
          gap.last = message.at + message.ms;
        }
      }
    };
    const started = { worker, ready };
    maybeStarted = Option.some(started);
    keepsProcess(worker, true);
    return started;
  };
  const get = () => Option.getOrElse(maybeStarted, start);
  return {
    ready: () => get().ready,
    start: (input: HeartbeatsOfRun, on: { readonly lost: (error: string) => void; readonly withdrawn: (withdrawal: TaskWithdrawal) => void }) => {
      lost.set(input.run, on.lost);
      withdrawn.set(input.run, on.withdrawn);
      gaps.set(input.run, { last: Date.now(), longestMs: 0 });
      keepsProcess(get().worker, true);
      get().worker.postMessage({ kind: "start", ...input } satisfies ToHeartbeatThread);
    },
    stop: (run: string): number => {
      lost.delete(run);
      withdrawn.delete(run);
      const longestMs = Option.match(Option.fromUndefinedOr(gaps.get(run)), { onNone: () => 0, onSome: (gap) => gap.longestMs });
      gaps.delete(run);
      if (Option.isSome(maybeStarted)) {
        const { worker } = maybeStarted.value;
        worker.postMessage({ kind: "stop", run } satisfies ToHeartbeatThread);
        if (lost.size === 0) keepsProcess(worker, false);
      }
      return longestMs;
    },
  };
})();

/** A run's heartbeats: what ends when its task is withdrawn or its heartbeats are lost, and what stops them. */
export interface RunHeartbeats {
  /**
   * Succeeds once a heartbeat answers that the run's task was withdrawn; fails once the heartbeats failed every try until
   * the lease ran out; never ends otherwise.
   */
  readonly withdrawnOrLost: Effect.Effect<TaskWithdrawal, PlatformCallFailed>;
  /** Stops them when the run ends, warning when two came more than half the lease apart. */
  readonly stop: Effect.Effect<void>;
}

/**
 * Starts a run's heartbeats in the heartbeat thread, once the thread is up, before the step runs: a step that holds this
 * thread from its first moment must not hold back the thread's start or the first heartbeat.
 */
export const startThreadedHeartbeats = (input: HeartbeatsOfRun) =>
  Effect.promise(async (): Promise<RunHeartbeats> => {
    await thread.ready();
    let markEnded = (_ended: Result.Result<TaskWithdrawal, string>) => {};
    const endedWith = new Promise<Result.Result<TaskWithdrawal, string>>((resolve) => (markEnded = resolve));
    thread.start(input, { lost: (error) => markEnded(Result.fail(error)), withdrawn: (withdrawal) => markEnded(Result.succeed(withdrawal)) });
    return {
      withdrawnOrLost: pipe(
        Effect.promise(() => endedWith),
        Effect.flatMap((ended) => Effect.fromResult(ended)),
        Effect.mapError((error) => new PlatformCallFailed({ call: "heartbeat", cause: error })),
      ),
      stop: Effect.flatMap(
        Effect.sync(() => thread.stop(input.run)),
        (longestMs) =>
          longestMs > input.leaseMs / 2
            ? Effect.logWarning(`run ${input.run}'s heartbeats came ${longestMs} ms apart at most, past half its ${input.leaseMs} ms lease`)
            : Effect.void,
      ),
    };
  });
