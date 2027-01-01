import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { readActivityFinished, readActivityNow, readActivityRuntime } from "../../component/activity";
import { activityRuntimeOf } from "../../src/activity-parts";
import type { ActivityRuntime } from "../../src/activity";
import { type GraphLine, lineIdOf, type WorkflowGraph } from "../../src/graph";
import { nulls } from "../nulls";
import { found, itemOf, nth } from "../present";
import { modules } from "./modules";

/**
 * A task that finished the workflow without a run, such as one withdrawn while it waited, is whole history: every step's
 * Finished figures are what they would be without it. A finished task whose runs couldn't be read, because there were
 * too many to read whole or because retention deleted them, still leaves the figures its finish falls in unknown. Each
 * holds for `activityRuntime`, and for `activityFinished` put together with `activityNow`.
 */

afterEach(() => {
  setSystemTime();
});

const workflow = "checked";
const START = Date.parse("2026-12-20T00:00:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;

const line = (ends: Pick<GraphLine, "from" | "to">): GraphLine => ({ ...ends, id: lineIdOf(ends) });
/** Check, then Publish; retention keeps a day of runs, and at least the newest of each step. */
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [
    { id: "check", kind: "code", endStates: ["ok"] },
    { id: "publish", kind: "code", endStates: ["published"] },
  ],
  endStates: ["done", "retracted"],
  lines: [
    line({ from: { event: "arrive" }, to: { step: "check" } }),
    line({ from: { step: "check", endState: "ok" }, to: { step: "publish" } }),
    line({ from: { step: "publish", endState: "published" }, to: { end: "done" } }),
  ],
  budgets: { agents: 0, cpu: 2 },
  retention: { days: 1, keepAtLeastRuns: 1 },
};

const started = async () => {
  setSystemTime(new Date(START));
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph });
  return backend;
};
type Backend = Awaited<ReturnType<typeof started>>;

const at = (time: number) => setSystemTime(new Date(time));
/** Takes the one task `step` has and ends it at `endState`. */
const work = async (backend: Backend, step: string, endState: string) => {
  const taken = await found(backend.mutation(api.worker.take, { worker: "machine", steps: [{ workflow, step }], leaseMs: 60_000 }));
  await backend.mutation(api.worker.complete, { run: taken.run, workflow, endState });
};
const withdraw = (backend: Backend, task: Id<"tasks">) => backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "sent by mistake" });

/** `activityRuntime`'s answer at `asOf`, and `activityFinished`'s put together with `activityNow`'s. */
const answersAt = (backend: Backend, asOf: number): Promise<ReadonlyArray<ActivityRuntime>> =>
  backend.run(async ({ db }) => {
    const now = await readActivityNow(db, { workflow });
    const finished = await readActivityFinished(db, { workflow, asOf });
    return [await readActivityRuntime(db, { workflow, asOf }), activityRuntimeOf({ asOf, now, maybeFinished: Option.some(finished) })];
  });

/** A task through Check and Publish in the first minutes; with `withdrawn`, another withdrawn while it waits for Check. */
const historyOf = async (withdrawn: boolean) => {
  const backend = await started();
  // A retention pass before it all, which deleted nothing of it.
  await backend.action(api.retention.pruneNow, { workflow, now: START });
  await backend.mutation(api.tasks.create, { workflow, fields: { item: "kept" } });
  at(START + MINUTE);
  await work(backend, "check", "ok");
  at(START + 2 * MINUTE);
  await work(backend, "publish", "published");
  if (withdrawn) {
    const task = await backend.mutation(api.tasks.create, { workflow, fields: { item: "mistake" } });
    at(START + 3 * MINUTE);
    expect(await withdraw(backend, task)).toEqual({ outcome: "withdrawn" });
  }
  return backend;
};

test("a task withdrawn before any run leaves every step's figures as they are without it, and counts as finished", async () => {
  const asOf = START + 4 * MINUTE;
  const without = await answersAt(await historyOf(false), asOf);
  const withWithdrawn = await answersAt(await historyOf(true), asOf);
  for (const [index, answer] of withWithdrawn.entries()) {
    const alone = nth(without, index);
    expect(answer.steps).toEqual(alone.steps);
    expect(answer.edges).toEqual(alone.edges);
    for (const step of ["check", "publish"] as const) {
      expect(itemOf(answer.steps, step).windows[1]).toMatchObject({ finishedThrough: 1, time: { total: 0 } });
    }
    for (const hours of [1, 24, 168] as const) {
      expect(answer.workflow.windows[hours]).toMatchObject({ completed: 2 });
      expect(alone.workflow.windows[hours]).toMatchObject({ completed: 1 });
      const ends = itemOf(answer, "ends");
      expect(itemOf(ends, "retracted").windows[hours]).toMatchObject({ completed: 1 });
      expect(itemOf(ends, "done").windows[hours]).toMatchObject({ completed: 1 });
    }
  }
});

test("a finished task with more runs than one read takes whole leaves the figures its finish falls in unknown", async () => {
  const backend = await started();
  await backend.mutation(api.tasks.create, { workflow, fields: { item: "kept" } });
  at(START + MINUTE);
  await work(backend, "check", "ok");
  await work(backend, "publish", "published");
  // A task that finished after 1024 tries at Check: a read takes at most 1023 of a task's runs whole.
  await backend.run(async ({ db }) => {
    const task = await db.insert("tasks", { workflow, fields: { item: "retried" }, files: [], endedAs: "done" });
    const flow = await db.insert("flows", { workflow, task, startedBy: "arrive", place: "end:done", enteredAt: START + 3 * MINUTE, admittedAt: START });
    const takenFrom = { place: `line:${lineIdOf({ from: { event: "arrive" }, to: { step: "check" } })}`, enteredAt: START };
    for (let n = 0; n < 1024; n++) {
      await db.insert("stepRuns", {
        workflow,
        task,
        flow,
        step: "check",
        budget: "cpu",
        status: "ended",
        startedAt: START + 2 * MINUTE + n,
        endedAt: START + 2 * MINUTE + n + 1,
        takenFrom,
        version: "v",
        call: n + 1,
        spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 },
        used: { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 },
        files: [],
        transcripts: [],
      });
    }
  });
  for (const answer of await answersAt(backend, START + 4 * MINUTE)) {
    for (const hours of [1, 24, 168] as const) {
      expect(itemOf(answer.steps, "check").windows[hours]).toMatchObject(nulls("finishedThrough", "time"));
      expect(answer.workflow.windows[hours]).toMatchObject({ completed: 2 });
    }
  }
});

test("a finished task whose runs retention deleted leaves the figures its finish falls in unknown", async () => {
  const backend = await started();
  const task = await backend.mutation(api.tasks.create, { workflow, fields: { item: "old" } });
  at(START + MINUTE);
  await work(backend, "check", "ok");
  // A newer task's run at Check, which retention keeps as the step's newest; that task waits for Publish.
  at(START + 2 * MINUTE);
  await backend.mutation(api.tasks.create, { workflow, fields: { item: "newer" } });
  await work(backend, "check", "ok");
  // Two days on, the old task is withdrawn while it waits for Publish, and a pass then deletes its run at Check: retention
  // deletes only the runs of tasks that have ended.
  at(START + 2 * DAY);
  expect(await withdraw(backend, task)).toEqual({ outcome: "withdrawn" });
  expect(await backend.action(api.retention.pruneNow, { workflow, now: START + 2 * DAY })).toEqual({ runs: 1, turnTasks: 0 });
  for (const answer of await answersAt(backend, START + 2 * DAY + MINUTE)) {
    for (const hours of [1, 24, 168] as const) {
      expect(itemOf(answer.steps, "check").windows[hours]).toMatchObject(nulls("finishedThrough", "time"));
      expect(answer.workflow.windows[hours]).toMatchObject({ completed: 1 });
    }
  }
});
