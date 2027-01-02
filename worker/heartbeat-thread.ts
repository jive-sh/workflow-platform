/**
 * THE HEARTBEATS OF A WORKER'S RUNS, in a thread of their own (`HeartbeatThread`, `heartbeats.ts`). A step may hold the
 * worker's own thread for minutes (a synchronous database scan, a long compile it waits on in-process), and a heartbeat
 * timer on that thread fires only once the step lets go: on 2026-11-29 a conversion's run went 6 minutes without one
 * and lost its lease while it was working. Here each run's heartbeat has its own timer and its own client, whatever the
 * worker's thread is doing.
 *
 * Messages in: `start` (a run to keep alive) and `stop`. Messages out: `beat` (each heartbeat that got through, with how
 * long it took), `withdrawn` (a heartbeat answered that the run's task was withdrawn, so its heartbeats end and the step is
 * stopped) and `lost` (heartbeats that failed every try for longer than the lease still covered).
 */
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Option } from "effect";
import type { Immutable } from "../src/immutable";
import { optionalField } from "../src/optional-field";
import { adminClient } from "./admin-client";
import { decodeRunAnswerSync } from "./platform-client";
import type { heartbeatsOfRun } from "./wire-validators";

export type HeartbeatsOfRun = Immutable<Infer<typeof heartbeatsOfRun>>;
export type StartHeartbeats = HeartbeatsOfRun & { readonly kind: "start" };
export interface StopHeartbeats {
  readonly kind: "stop";
  readonly run: string;
}
export type ToHeartbeatThread = StartHeartbeats | StopHeartbeats;
export type FromHeartbeatThread =
  | { readonly kind: "ready" }
  | { readonly kind: "beat"; readonly run: string; readonly at: number; readonly ms: number }
  | { readonly kind: "withdrawn"; readonly run: string; readonly endState: string }
  | { readonly kind: "lost"; readonly run: string; readonly error: string };

declare const self: { onmessage: (event: { readonly data: ToHeartbeatThread }) => void; postMessage: (message: FromHeartbeatThread) => void };

const running = new Map<string, { stopped: boolean }>();

/** A client for a run's heartbeats, with the deployment's admin key where the run has one. */
const clientFor = (start: StartHeartbeats): ConvexHttpClient =>
  Option.match(Option.fromUndefinedOr(start.adminKey), {
    onNone: () => new ConvexHttpClient(start.url),
    onSome: (adminKey) => adminClient({ url: start.url, adminKey }),
  });

/**
 * One run's heartbeats: one every third of the lease, each tried again until the lease it extended would run out, until
 * one answers that the run's task was withdrawn.
 */
const keepAlive = async (start: StartHeartbeats, state: { stopped: boolean }) => {
  const client = clientFor(start);
  const reference = makeFunctionReference<"mutation">(start.heartbeat);
  const every = Math.max(1, Math.floor(start.leaseMs / 3));
  let covered = Date.now() + start.leaseMs;
  while (!state.stopped) {
    await Bun.sleep(every);
    for (let wait = 250; !state.stopped; wait = Math.min(wait * 2, every)) {
      const sent = Date.now();
      try {
        const answer: unknown = await client.mutation(reference, {
          workflow: start.workflow,
          run: start.run,
          leaseMs: start.leaseMs,
          ...optionalField("sessionToken", Option.fromUndefinedOr(start.sessionToken)),
        });
        const maybeWithdrawal = decodeRunAnswerSync(answer);
        covered = Date.now() + start.leaseMs;
        self.postMessage({ kind: "beat", run: start.run, at: sent, ms: Date.now() - sent });
        if (Option.isSome(maybeWithdrawal)) {
          self.postMessage({ kind: "withdrawn", run: start.run, endState: maybeWithdrawal.value.endState });
          return;
        }
        break;
      } catch (cause) {
        if (Date.now() + wait >= covered) {
          self.postMessage({ kind: "lost", run: start.run, error: `heartbeat failed until the lease ran out: ${String(cause)}` });
          return;
        }
        await Bun.sleep(wait);
      }
    }
  }
};

self.onmessage = (event) => {
  const message = event.data;
  if (message.kind === "start") {
    const state = { stopped: false };
    running.set(message.run, state);
    // keepAlive reports each failed heartbeat itself; what fails before its loop (a client for a malformed address) is
    // reported here the same way, so the run's step is stopped instead of working on without heartbeats.
    keepAlive(message, state).catch((cause: unknown) => {
      self.postMessage({ kind: "lost", run: message.run, error: `heartbeats could not start: ${String(cause)}` });
    });
  } else {
    const maybeState = Option.fromUndefinedOr(running.get(message.run));
    if (Option.isSome(maybeState)) maybeState.value.stopped = true;
    running.delete(message.run);
  }
};

// Loaded: the worker waits for this before it starts a run's heartbeats.
self.postMessage({ kind: "ready" });
