import { Effect } from "effect"
import type { FromHeartbeatThread, ToHeartbeatThread } from "./heartbeat-thread"
import { PlatformCallFailed } from "./platform-client"

/**
 * The worker process's one heartbeat thread (`heartbeat-thread.ts`), started on the first run that needs it. Each run's
 * heartbeats go on there, apart from the step's own work, until the run ends.
 */
const thread = (() => {
  let started: { readonly worker: Worker; readonly ready: Promise<void> } | undefined
  const lost = new Map<string, (error: string) => void>()
  const gaps = new Map<string, { last: number; longestMs: number }>()
  const get = () => {
    if (started !== undefined) return started
    const worker = new Worker(new URL("./heartbeat-thread.ts", import.meta.url).href)
    let markReady = () => {}
    const ready = new Promise<void>((resolve) => (markReady = resolve))
    worker.onmessage = (event: MessageEvent<FromHeartbeatThread>) => {
      const message = event.data
      if (message.kind === "ready") markReady()
      else if (message.kind === "lost") lost.get(message.run)?.(message.error)
      else {
        const gap = gaps.get(message.run)
        if (gap !== undefined) {
          gap.longestMs = Math.max(gap.longestMs, message.at + message.ms - gap.last)
          gap.last = message.at + message.ms
        }
      }
    }
    // The thread is the process's helper, never a reason to keep it running. Bun's Worker has `unref`; the DOM's type, which a
    // consumer's settings may use, does not, so it is called only where it exists.
    if ("unref" in worker && typeof worker.unref === "function") worker.unref()
    started = { worker, ready }
    return started
  }
  return {
    ready: () => get().ready,
    start: (input: Omit<Extract<ToHeartbeatThread, { kind: "start" }>, "kind">, onLost: (error: string) => void) => {
      lost.set(input.run, onLost)
      gaps.set(input.run, { last: Date.now(), longestMs: 0 })
      get().worker.postMessage({ kind: "start", ...input } satisfies ToHeartbeatThread)
    },
    stop: (run: string): number => {
      lost.delete(run)
      const longestMs = gaps.get(run)?.longestMs ?? 0
      gaps.delete(run)
      started?.worker.postMessage({ kind: "stop", run } satisfies ToHeartbeatThread)
      return longestMs
    },
  }
})()

/** A run's heartbeats running in the heartbeat thread: what fails if they are lost, and what stops them. */
export interface RunHeartbeats {
  /** Never succeeds; fails once the heartbeats failed every try until the lease ran out. */
  readonly lost: Effect.Effect<never, PlatformCallFailed>
  /** Stops them when the run ends, warning when two came more than half the lease apart. */
  readonly stop: Effect.Effect<void>
}

/**
 * Starts a run's heartbeats in the heartbeat thread, once the thread is up, before the step runs: a step that holds this
 * thread from its first moment must not hold back the thread's start or the first heartbeat.
 */
export const startThreadedHeartbeats = (input: {
  readonly url: string
  readonly heartbeat: string
  readonly adminKey?: string
  readonly authToken?: string
  readonly workflow: string
  readonly run: string
  readonly leaseMs: number
}) =>
  Effect.promise(async (): Promise<RunHeartbeats> => {
    await thread.ready()
    let markLost = (_error: string) => {}
    const lostWith = new Promise<string>((resolve) => (markLost = resolve))
    thread.start(input, markLost)
    return {
      lost: Effect.flatMap(Effect.promise(() => lostWith), (error) => Effect.fail(new PlatformCallFailed({ call: "heartbeat", cause: error }))),
      stop: Effect.flatMap(Effect.sync(() => thread.stop(input.run)), (longestMs) =>
        longestMs > input.leaseMs / 2 ? Effect.logWarning(`run ${input.run}'s heartbeats came ${longestMs} ms apart at most, past half its ${input.leaseMs} ms lease`) : Effect.void,
      ),
    }
  })
