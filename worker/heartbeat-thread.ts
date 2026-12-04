/**
 * THE HEARTBEATS OF A WORKER'S RUNS, in a thread of their own (`HeartbeatThread`, `heartbeats.ts`). A step may hold the
 * worker's own thread for minutes (a synchronous database scan, a long compile it waits on in-process), and a heartbeat
 * timer on that thread fires only once the step lets go: on 2026-11-29 a conversion's run went 6 minutes without one
 * and lost its lease while it was working. Here each run's heartbeat has its own timer and its own client, whatever the
 * worker's thread is doing.
 *
 * Messages in: `start` (a run to keep alive) and `stop`. Messages out: `beat` (each heartbeat that got through, with how
 * long it took) and `lost` (heartbeats that failed every try for longer than the lease still covered).
 */
import { ConvexHttpClient } from "convex/browser"
import { adminClient } from "./admin-client"
import { makeFunctionReference } from "convex/server"

export interface StartHeartbeats {
  readonly kind: "start"
  readonly url: string
  readonly heartbeat: string
  readonly workflow: string
  readonly run: string
  readonly leaseMs: number
  /** The deployment's admin key, where the workforce's functions are internal. */
  readonly adminKey?: string
  /** The worker's own token, where it calls the organization's worker functions. */
  readonly authToken?: string
}
export interface StopHeartbeats {
  readonly kind: "stop"
  readonly run: string
}
export type ToHeartbeatThread = StartHeartbeats | StopHeartbeats
export type FromHeartbeatThread =
  | { readonly kind: "ready" }
  | { readonly kind: "beat"; readonly run: string; readonly at: number; readonly ms: number }
  | { readonly kind: "lost"; readonly run: string; readonly error: string }

declare const self: { onmessage: ((event: { readonly data: ToHeartbeatThread }) => void) | null; postMessage: (message: FromHeartbeatThread) => void }

const clients = new Map<string, ConvexHttpClient>()
const running = new Map<string, { stopped: boolean }>()

/** One run's heartbeats: one every third of the lease, each tried again until the lease it extended would run out. */
const keepAlive = async (start: StartHeartbeats, state: { stopped: boolean }) => {
  const client = clients.get(start.url) ?? (start.adminKey === undefined ? new ConvexHttpClient(start.url) : adminClient({ url: start.url, adminKey: start.adminKey }))
  if (start.authToken !== undefined) client.setAuth(start.authToken)
  clients.set(start.url, client)
  const reference = makeFunctionReference<"mutation">(start.heartbeat)
  const every = Math.max(1, Math.floor(start.leaseMs / 3))
  let covered = Date.now() + start.leaseMs
  while (!state.stopped) {
    await Bun.sleep(every)
    for (let wait = 250; !state.stopped; wait = Math.min(wait * 2, every)) {
      const sent = Date.now()
      try {
        await client.mutation(reference, { workflow: start.workflow, run: start.run, leaseMs: start.leaseMs })
        covered = Date.now() + start.leaseMs
        self.postMessage({ kind: "beat", run: start.run, at: sent, ms: Date.now() - sent })
        break
      } catch (cause) {
        if (Date.now() + wait >= covered) {
          self.postMessage({ kind: "lost", run: start.run, error: `heartbeat failed until the lease ran out: ${String(cause)}` })
          return
        }
        await Bun.sleep(wait)
      }
    }
  }
}

self.onmessage = (event) => {
  const message = event.data
  if (message.kind === "start") {
    const state = { stopped: false }
    running.set(message.run, state)
    void keepAlive(message, state)
  } else {
    const state = running.get(message.run)
    if (state !== undefined) state.stopped = true
    running.delete(message.run)
  }
}

// Loaded: the worker waits for this before it starts a run's heartbeats.
self.postMessage({ kind: "ready" })
