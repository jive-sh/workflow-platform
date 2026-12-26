import { expect, test } from "bun:test";
import { Effect, Option, pipe } from "effect";
import { sweepSubWorkflowSteps } from "../../component/engine";
import { type IWorkflowStore, WorkflowStore } from "../../component/store";
import { kept, storeOfAnswers } from "../store";

const NOW = Date.parse("2026-11-30T05:00:00Z");
const MINUTE = 60_000;

/** Match a function, waiting on Decompile for one function in its `decompile` step, and Decompile game listing three. */
const workflow = {
  name: "decompileGame",
  hooks: { startSubWorkflowTasks: "hook:start", subWorkflowTaskEnded: "hook:ended" },
  graph: {
    events: [],
    steps: [{ id: "matchEach", endStates: ["everySubWorkflowTaskEnded"], workflow: { name: "matchAFunction", each: "functions" } }],
  },
};
const task = { _id: "task1", fields: { functions: [{ address: "0x401000" }, { address: "0x402000" }, { address: "0x403000" }] }, files: [] };

type Row =
  { readonly entryIndex: number; readonly _creationTime: number } | { readonly entryIndex: number; readonly task: string; readonly _creationTime: number };

/** A store holding one flow in the step since `enteredAt`, with `rows`; it records what the sweep schedules. */
const storeWith = (input: { readonly enteredAt: number; readonly rows: ReadonlyArray<Row> }) => {
  const scheduled: Array<{ readonly name: string; readonly args: unknown }> = [];
  const flow = { _id: "flow1", task: "task1", place: "step:matchEach", enteredAt: input.enteredAt };
  const store = storeOfAnswers({
    // The sweep only schedules: it never makes, records or ends a task itself.
    refusal: "the sweep called",
    answers: {
      now: NOW,
      getWorkflow: () => Effect.succeed(Option.some(workflow)),
      flowsAt: () => Effect.succeed([flow]),
      getTask: () => Effect.succeed(Option.some(task)),
      subWorkflowTasksOf: () => Effect.succeed(input.rows.map((row) => ({ flow: "flow1", workflow: "matchAFunction", ...row }))),
      scheduleHook: kept((args: unknown) => scheduled.push({ name: "scheduleHook", args })),
      scheduleSubWorkflowEntries: kept((args: unknown) => scheduled.push({ name: "scheduleSubWorkflowEntries", args })),
    },
  });
  return { scheduled, store };
};

const sweep = (store: IWorkflowStore, upTo = 100) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => sweepSubWorkflowSteps({ workflow: "decompileGame", olderThanMs: 5 * MINUTE, upTo })),
      Effect.provideService(WorkflowStore, store),
    ),
  );

test("an entry whose hook never made its task is sent again, and a fan-out whose next batch was lost is continued", async () => {
  const { scheduled, store } = storeWith({
    enteredAt: NOW - 20 * MINUTE,
    rows: [
      { entryIndex: 0, task: "child0", _creationTime: NOW - 20 * MINUTE },
      { entryIndex: 1, _creationTime: NOW - 20 * MINUTE },
    ],
  });
  expect(await sweep(store)).toEqual({ restarted: 1, continued: 1 });
  expect(scheduled).toEqual([
    {
      name: "scheduleHook",
      args: {
        hook: "hook:start",
        args: {
          parent: { workflow: "decompileGame", step: "matchEach", task: "task1", flow: "flow1" },
          workflow: "matchAFunction",
          entries: [{ entryIndex: 1, fields: { address: "0x402000" }, files: [] }],
        },
      },
    },
    { name: "scheduleSubWorkflowEntries", args: { flow: "flow1", from: 2 } },
  ]);
});

test("an entry recorded within the window, or a flow that entered within it, is left to its own hook", async () => {
  const recent = storeWith({ enteredAt: NOW - 20 * MINUTE, rows: [0, 1, 2].map((entryIndex) => ({ entryIndex, _creationTime: NOW - MINUTE })) });
  expect(await sweep(recent.store)).toEqual({ restarted: 0, continued: 0 });
  const entered = storeWith({ enteredAt: NOW - MINUTE, rows: [] });
  expect(await sweep(entered.store)).toEqual({ restarted: 0, continued: 0 });
  expect([...recent.scheduled, ...entered.scheduled]).toEqual([]);
});

test("a flow whose every entry has its task is not touched, and a sweep sends at most upTo entries", async () => {
  const done = storeWith({
    enteredAt: NOW - 20 * MINUTE,
    rows: [0, 1, 2].map((entryIndex) => ({ entryIndex, task: `child${entryIndex}`, _creationTime: NOW - 20 * MINUTE })),
  });
  expect(await sweep(done.store)).toEqual({ restarted: 0, continued: 0 });
  const lost = storeWith({ enteredAt: NOW - 20 * MINUTE, rows: [0, 1, 2].map((entryIndex) => ({ entryIndex, _creationTime: NOW - 20 * MINUTE })) });
  expect(await sweep(lost.store, 2)).toEqual({ restarted: 2, continued: 0 });
});
