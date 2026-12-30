import { Context, Effect } from "effect";
import type { ToSessionWatchdog } from "./session-watchdog-thread";

/**
 * The deadline of a warm machine's session, which ends its worker process once it passes (`session-watchdog-thread.ts`).
 * Its loop moves it each time it renews the session.
 */
export interface ISessionDeadline {
  move(at: number): Effect.fn.Return<void>;
}

export class SessionDeadline extends Context.Service<SessionDeadline, ISessionDeadline>()("SessionDeadline") {}

/**
 * Starts the thread that ends this process at `at` (milliseconds since the epoch) unless the deadline is moved first. The
 * thread is no reason to keep the process running: a worker whose loop has finished ends as it would without it.
 */
export const startSessionWatchdog = (at: number): ISessionDeadline => {
  const thread = new Worker(new URL("./session-watchdog-thread.ts", import.meta.url).href);
  if ("unref" in thread && typeof thread.unref === "function") thread.unref();
  const send = (message: ToSessionWatchdog) => thread.postMessage(message);
  send({ kind: "deadline", at });
  return {
    *move(at: number) {
      yield* Effect.sync(() => send({ kind: "deadline", at }));
    },
  };
};
