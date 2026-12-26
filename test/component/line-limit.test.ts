import { expect, test } from "bun:test";
import { Effect, Option, pipe } from "effect";
import { lineIdOf, type GraphLine, type Travelled, type WorkflowGraph } from "../../src/graph";
import { complete, setTaskFields } from "../../component/engine";
import { type IWorkflowStore, WorkflowStore } from "../../component/store";
import { idOf, kept, storeOfAnswers } from "../store";

const NOW = Date.parse("2026-12-06T12:00:00Z");

const line = (from: GraphLine["from"], to: GraphLine["to"]): GraphLine => ({ id: lineIdOf({ from, to }), from, to });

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
    { ...line({ step: "verify", endState: "passes it" }, { step: "write" }), limit: { times: 2, giveUp: "revision cap reached" } },
    line({ step: "verify", endState: "revision cap reached" }, { end: "revision cap reached" }),
  ],
  budgets: { agents: 1, cpu: 1 },
};

/** A store holding one task whose flow is running in Verify; it keeps what the engine moves and writes. */
interface State {
  flow: {
    readonly _id: string;
    readonly task: string;
    readonly workflow: string;
    readonly startedBy: string;
    readonly place: string;
    readonly enteredAt: number;
    readonly travelled: Travelled;
  };
  task: { readonly _id: string; readonly workflow: string; readonly fields: Readonly<Record<string, unknown>>; readonly files: readonly string[] };
  readonly runEndStates: Array<string>;
  readonly notes: Array<string>;
}
const storeOf = () => {
  const state: State = {
    flow: { _id: "flow1", task: "task1", workflow: "draft", startedBy: "arrives", place: "step:verify", enteredAt: NOW, travelled: [] },
    task: { _id: "task1", workflow: "draft", fields: { inputs: "a" }, files: [] },
    runEndStates: [],
    notes: [],
  };
  const run = () => Effect.succeed(Option.some({ _id: "run1", workflow: "draft", step: "verify", task: "task1", flow: "flow1", status: "running" }));
  const store = storeOfAnswers({
    refusal: "the test store has no",
    answers: {
      now: NOW,
      getWorkflow: () => Effect.succeed(Option.some({ name: "draft", graph })),
      getStepRun: run,
      runningStepRunOf: run,
      getTask: () => Effect.succeed(Option.some(state.task)),
      getFlow: () => Effect.succeed(Option.some(state.flow)),
      flowsOfTask: () => Effect.succeed([state.flow]),
      finishStepRun: kept((input: { readonly maybeEndState: Option.Option<string> }) =>
        state.runEndStates.push(Option.getOrElse(input.maybeEndState, () => "none")),
      ),
      insertTaskNote: kept((input: { readonly note: string }) => state.notes.push(input.note)),
      moveFlow: (input: { readonly place: string; readonly maybeTravelled: Option.Option<Travelled> }) =>
        Effect.sync(() => {
          state.flow = { ...state.flow, place: input.place, travelled: Option.getOrElse(input.maybeTravelled, () => state.flow.travelled) };
          return state.flow;
        }),
      setTaskData: kept((input: { readonly fields: Record<string, unknown> }) => (state.task = { ...state.task, fields: input.fields })),
      markTaskResumed: () => Effect.void,
      markTaskEnded: () => Effect.void,
    },
  });
  return { state, store };
};

const run = <A>(store: IWorkflowStore, effect: () => Effect.fn.Return<A, unknown, WorkflowStore>) =>
  Effect.runPromise(pipe(Effect.gen(effect), Effect.provideService(WorkflowStore, store)));

/** Verify ends "passes it"; the flow is put back in Verify for the next round, as Write's run would. */
const verifyEnds = async (input: { readonly store: IWorkflowStore; readonly state: ReturnType<typeof storeOf>["state"] }) => {
  input.state.flow = { ...input.state.flow, place: "step:verify" };
  await run(input.store, () =>
    complete({
      run: idOf("run1"),
      workflow: "draft",
      endState: "passes it",
      maybeFields: Option.none(),
      maybeFiles: Option.none(),
      maybeMeasurements: Option.none(),
      maybeNote: Option.none(),
      maybeListed: Option.none(),
      skippedOthers: [],
    }),
  );
  return input.state.flow.place;
};

test("a flow goes back through a limited line as often as its limit, then leaves through its giveUp with why", async () => {
  const { state, store } = storeOf();
  const loop = `line:${lineIdOf({ from: { step: "verify", endState: "passes it" }, to: { step: "write" } })}`;
  expect(await verifyEnds({ state, store })).toBe(loop);
  expect(await verifyEnds({ state, store })).toBe(loop);
  expect(await verifyEnds({ state, store })).toBe("end:revision cap reached");
  expect(state.runEndStates).toEqual(["passes it", "passes it", "revision cap reached"]);
  expect(state.notes).toEqual([
    'verify ended "passes it" after the line out of it was travelled 2 times, its limit, so it left through "revision cap reached"',
  ]);
});

test("a change event resuming the flow from the giveUp's end state starts its count over", async () => {
  const { state, store } = storeOf();
  for (let round = 0; round < 3; round++) await verifyEnds({ state, store });
  expect(state.flow.place).toBe("end:revision cap reached");
  await run(store, () => setTaskFields({ task: idOf("task1"), fields: { inputs: "b" }, maybeFiles: Option.none() }));
  expect(state.flow.travelled).toEqual([]);
  expect(await verifyEnds({ state, store })).toBe(`line:${lineIdOf({ from: { step: "verify", endState: "passes it" }, to: { step: "write" } })}`);
});
