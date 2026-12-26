import { expect, test } from "bun:test"
import { Effect, Option, pipe } from "effect"
import { lineIdOf, type GraphLine, type Travelled, type WorkflowGraph } from "../src/graph"
import { complete, setTaskFields } from "./engine"
import { type IWorkflowStore, WorkflowStore } from "./store"

const NOW = Date.parse("2026-12-06T12:00:00Z")

const line = (from: GraphLine["from"], to: GraphLine["to"], limit?: GraphLine["limit"]): GraphLine => ({
  id: lineIdOf({ from, to }),
  from,
  to,
  ...(limit === undefined ? {} : { limit }),
})

/** Write drafts a case and Verify checks it; a case the current skill passes goes back to Write, at most twice. */
const graph: WorkflowGraph = {
  name: "draft",
  endStates: ["verified", "revision cap reached"],
  events: [
    { id: "arrives", kind: "task" },
    { id: "inputsChange", kind: "change", field: "inputs", resumes: "revision cap reached" },
  ],
  steps: [
    { id: "write", kind: "agent", endStates: ["written"] },
    { id: "verify", kind: "code", endStates: ["fails it", "passes it", "revision cap reached"] },
  ],
  lines: [
    line({ event: "arrives" }, { step: "write" }),
    line({ event: "inputsChange" }, { step: "write" }),
    line({ step: "write", endState: "written" }, { step: "verify" }),
    line({ step: "verify", endState: "fails it" }, { end: "verified" }),
    line({ step: "verify", endState: "passes it" }, { step: "write" }, { times: 2, giveUp: "revision cap reached" }),
    line({ step: "verify", endState: "revision cap reached" }, { end: "revision cap reached" }),
  ],
  budgets: { agents: 1, cpu: 1 },
}

/** A store holding one task whose flow is running in Verify; it keeps what the engine moves and writes. */
const storeOf = () => {
  const state = {
    flow: { _id: "flow1", task: "task1", workflow: "draft", startedBy: "arrives", place: "step:verify", enteredAt: NOW, travelled: [] as Travelled },
    task: { _id: "task1", workflow: "draft", fields: { inputs: "a" } as Record<string, unknown>, files: [] },
    runEndStates: [] as Array<string>,
    notes: [] as Array<string>,
  }
  const run = () => ({ _id: "run1", workflow: "draft", step: "verify", task: "task1", flow: "flow1", status: "running" })
  const store = new Proxy({} as IWorkflowStore, {
    get: (_target, name) => {
      if (name === "now") return NOW
      if (name === "getWorkflow") return () => Effect.succeed(Option.some({ name: "draft", graph }))
      if (name === "getStepRun" || name === "runningStepRunOf") return () => Effect.succeed(Option.some(run()))
      if (name === "getTask") return () => Effect.succeed(Option.some(state.task))
      if (name === "getFlow") return () => Effect.succeed(Option.some(state.flow))
      if (name === "flowsOfTask") return () => Effect.succeed([state.flow])
      if (name === "finishStepRun")
        return (input: { readonly maybeEndState: Option.Option<string> }) => Effect.sync(() => void state.runEndStates.push(Option.getOrElse(input.maybeEndState, () => "none")))
      if (name === "insertTaskNote") return (input: { readonly note: string }) => Effect.sync(() => void state.notes.push(input.note))
      if (name === "moveFlow")
        return (input: { readonly place: string; readonly maybeTravelled: Option.Option<Travelled> }) =>
          Effect.sync(() => {
            state.flow = { ...state.flow, place: input.place, travelled: Option.getOrElse(input.maybeTravelled, () => state.flow.travelled) }
            return state.flow
          })
      if (name === "setTaskData") return (input: { readonly fields: Record<string, unknown> }) => Effect.sync(() => void (state.task = { ...state.task, fields: input.fields }))
      if (name === "markTaskResumed" || name === "markTaskEnded") return () => Effect.void
      return () => Effect.die(new Error(`the test store has no ${String(name)}`))
    },
  })
  return { state, store }
}

const run = <A>(store: IWorkflowStore, effect: () => Effect.fn.Return<A, unknown, WorkflowStore>) =>
  Effect.runPromise(pipe(Effect.gen(effect), Effect.provideService(WorkflowStore, store)))

/** Verify ends "passes it"; the flow is put back in Verify for the next round, as Write's run would. */
const verifyEnds = async (input: { readonly store: IWorkflowStore; readonly state: ReturnType<typeof storeOf>["state"] }) => {
  input.state.flow = { ...input.state.flow, place: "step:verify" }
  await run(input.store, () =>
    complete({
      run: "run1" as never,
      workflow: "draft",
      endState: "passes it",
      maybeFields: Option.none(),
      maybeFiles: Option.none(),
      maybeMeasurements: Option.none(),
      maybeNote: Option.none(),
      maybeListed: Option.none(),
      skippedOthers: [],
    }),
  )
  return input.state.flow.place
}

test("a flow goes back through a limited line as often as its limit, then leaves through its giveUp with why", async () => {
  const { state, store } = storeOf()
  const loop = `line:${lineIdOf({ from: { step: "verify", endState: "passes it" }, to: { step: "write" } })}`
  expect(await verifyEnds({ state, store })).toBe(loop)
  expect(await verifyEnds({ state, store })).toBe(loop)
  expect(await verifyEnds({ state, store })).toBe("end:revision cap reached")
  expect(state.runEndStates).toEqual(["passes it", "passes it", "revision cap reached"])
  expect(state.notes).toEqual(['verify ended "passes it" after the line out of it was travelled 2 times, its limit, so it left through "revision cap reached"'])
})

test("a change event resuming the flow from the giveUp's end state starts its count over", async () => {
  const { state, store } = storeOf()
  for (let round = 0; round < 3; round++) await verifyEnds({ state, store })
  expect(state.flow.place).toBe("end:revision cap reached")
  await run(store, () => setTaskFields({ task: "task1" as never, fields: { inputs: "b" }, maybeFiles: Option.none() }))
  expect(state.flow.travelled).toEqual([])
  expect(await verifyEnds({ state, store })).toBe(`line:${lineIdOf({ from: { step: "verify", endState: "passes it" }, to: { step: "write" } })}`)
})
