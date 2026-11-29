import { expect, test } from "bun:test"
import { Effect, Option, pipe } from "effect"
import { timerFired } from "./engine"
import { type IWorkflowStore, WorkflowStore } from "./store"

/** A workflow row with one 15-minute timer, in timer generation 7. */
const workflow = {
  name: "convertForBrowser",
  timerGeneration: 7,
  graph: { events: [{ id: "timer.15.minute", kind: "timer", everyMs: 900_000, fields: {} }] },
}

/**
 * A store that records the calls a tick makes. Any other call fails the test: a tick that inserts a task, starts a flow
 * or advances the workflow does its turn's work inside the tick, where a turn over its time limit takes the next tick
 * down with it (2026-11-29).
 */
const recordingStore = () => {
  const calls: Array<string> = []
  const store = new Proxy({} as IWorkflowStore, {
    get: (_target, name) => {
      if (name === "getWorkflow") return () => Effect.succeed(Option.some(workflow))
      if (name === "rescheduleTimer" || name === "scheduleTimerTurn") return () => Effect.sync(() => void calls.push(String(name)))
      return () => Effect.die(new Error(`a timer tick called ${String(name)}`))
    },
  })
  return { calls, store }
}

const fire = (store: IWorkflowStore, generation: number) =>
  Effect.runPromise(pipe(Effect.gen(() => timerFired({ workflow: workflow.name, event: "timer.15.minute", generation })), Effect.provideService(WorkflowStore, store)))

test("a tick schedules its next tick and its turn, and does none of the turn's work itself", async () => {
  const { calls, store } = recordingStore()
  await fire(store, 7)
  expect(calls).toEqual(["rescheduleTimer", "scheduleTimerTurn"])
})

test("a tick of a replaced registration schedules nothing", async () => {
  const { calls, store } = recordingStore()
  await fire(store, 6)
  expect(calls).toEqual([])
})
