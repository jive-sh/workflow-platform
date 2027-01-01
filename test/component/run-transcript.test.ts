import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { noSpend, nothingUsed } from "../../src/graph";
import { modules } from "./modules";

/*
 * How the component finds one transcript of one run for the organization's `transcript` view: by the task, the step, the
 * run's try and which transcript the run lists, and for nothing else. It names the run, whose own file the transcript has
 * to be.
 */

const fileOf = (call: number, index: number) => ({ name: `transcript-${call}-${index}.jsonl`, ref: `ref-${call}-${index}` });

const makeBackend = () => convexTest({ schema, modules, transactionLimits: true });
type Backend = ReturnType<typeof makeBackend>;

/** A task of `review` that tried step `write` 20 times, each try listing two transcripts, and step `check` once. */
const backendWithRuns = async () => {
  const backend = makeBackend();
  const { task, runs } = await backend.run(async ({ db }) => {
    const id = await db.insert("tasks", { workflow: "review", fields: {}, files: [] });
    const flow = await db.insert("flows", { workflow: "review", task: id, startedBy: "arrive", place: "step:write", enteredAt: 0 });
    const runOf = (step: string, call: number) => ({
      workflow: "review",
      task: id,
      flow,
      step,
      budget: "agents" as const,
      status: "ended" as const,
      startedAt: call,
      endedAt: call + 1,
      takenFrom: { place: "line:in", enteredAt: 0 },
      version: "v",
      call,
      spend: noSpend,
      used: nothingUsed,
      files: [],
      transcripts: [fileOf(call, 0), fileOf(call, 1)],
    });
    /** The id of each run, by its step and try. */
    const ids: Array<{ readonly step: string; readonly call: number; readonly id: Id<"stepRuns"> }> = [];
    for (let call = 1; call <= 20; call += 1) ids.push({ step: "write", call, id: await db.insert("stepRuns", runOf("write", call)) });
    ids.push({ step: "check", call: 1, id: await db.insert("stepRuns", { ...runOf("check", 1), transcripts: [{ name: "check.jsonl", ref: "ref-check" }] }) });
    return { task: id, runs: ids };
  });
  /** The id of the run of that step and try. */
  const idOfRun = (step: string, call: number): Id<"stepRuns"> =>
    Option.getOrThrow(
      Option.map(
        Arr.findFirst(runs, (run) => run.step === step && run.call === call),
        ({ id }) => id,
      ),
    );
  return { backend, task, idOfRun };
};

/** Try 1 of step `write`, its first transcript, of `task` of `review`, with what `more` says instead. */
const ask = async (backend: Backend, task: string, more: object = {}) =>
  Option.fromNullOr(await backend.query(api.tasks.runTranscript, { workflow: "review", task, step: "write", call: 1, transcript: 0, ...more }));

test.each([
  { name: "the newest try", call: 20, transcript: 1 },
  { name: "the first of 20 tries, past the 16 read first", call: 1, transcript: 0 },
  { name: "a try between", call: 7, transcript: 1 },
])("finds $name of a step, and the transcript it lists at that place", async ({ call, transcript }) => {
  const { backend, task, idOfRun } = await backendWithRuns();
  expect(await ask(backend, task, { call, transcript })).toEqual(Option.some({ task, file: fileOf(call, transcript), run: idOfRun("write", call) }));
  expect(await ask(backend, task, { step: "check" })).toEqual(Option.some({ task, file: { name: "check.jsonl", ref: "ref-check" }, run: idOfRun("check", 1) }));
});

test.each([
  { name: "a transcript past those the run lists", more: { call: 3, transcript: 2 } },
  { name: "a transcript before the first", more: { call: 3, transcript: -1 } },
  { name: "a transcript that is no whole number", more: { call: 3, transcript: 0.5 } },
  { name: "a try the task never made", more: { call: 21 } },
  { name: "a try 0", more: { call: 0 } },
  { name: "a try that is no whole number", more: { call: 2.5 } },
  { name: "a step the task never ran", more: { step: "publish" } },
  { name: "the task as another workflow's", more: { workflow: "other" } },
])("finds nothing for $name", async ({ more }) => {
  const { backend, task } = await backendWithRuns();
  expect(await ask(backend, task, more)).toEqual(Option.none());
});

test("finds nothing for a task that isn't one", async () => {
  const { backend } = await backendWithRuns();
  expect(await ask(backend, "not-a-task")).toEqual(Option.none());
});
