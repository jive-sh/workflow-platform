import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { lineIdOf, noSpend, type WorkflowGraph } from "../../src/graph";
import { optionalField } from "../../src/optional-field";
import { nulls } from "../nulls";
import { found, itemOf, nth } from "../present";
import { modules } from "./modules";

/*
 * The CPU of the processes a step started, from a worker's report to what a dashboard reads (issue #83). Up to 8.0.0 every
 * report and row holds a number; a worker of this version leaves the figure out where its system can't say, and that
 * stays unknown, never 0.
 */

const workflow = "checking";
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: (
    [
      { from: { event: "arrive" }, to: { step: "check" } },
      { from: { step: "check", endState: "ok" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};
const OWN = 0.5;

/** What a worker reports of a run: 8.0.0's always holds the children's CPU, this version's only where its system says. */
const measurements = (maybeChildCpu: Option.Option<number>) => ({
  spend: noSpend,
  used: { ownCpuSeconds: OWN, ...optionalField("childCpuSeconds", maybeChildCpu), peakMemoryMb: 1, filesWritten: 0 },
  files: [],
  transcripts: [],
});

/** A backend that has run one task through `check` for each report, each with the children's CPU it gives. */
const backendRunning = async (reports: ReadonlyArray<Option.Option<number>>) => {
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph });
  const tasks: Array<Id<"tasks">> = [];
  for (const maybeChildCpu of reports) {
    const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
    const taken = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow, step: "check" }], leaseMs: 60_000 }));
    await backend.mutation(api.worker.complete, { run: taken.run, workflow, endState: "ok", measurements: measurements(maybeChildCpu) });
    tasks.push(task);
  }
  const childCpuOf = async (index: number) =>
    Option.fromUndefinedOr(nth((await found(backend.query(api.tasks.get, { task: nth(tasks, index) }))).stepRuns, 0).used.childCpuSeconds);
  const stats = await backend.query(api.steps.stepStats, { workflow, step: "check", since: 0 });
  const runtime = await backend.query(api.steps.activityRuntime, { workflow, asOf: Date.now() + 1 });
  const lastHour = itemOf(runtime.steps, "check").windows[1];
  return { childCpuOf, stats, lastHour };
};

test("an 8.0.0 worker's report, with the number a step gave, is accepted and kept as it was", async () => {
  const { childCpuOf, stats, lastHour } = await backendRunning([Option.some(2)]);
  expect(await childCpuOf(0)).toEqual(Option.some(2));
  expect(stats.cpuSeconds).toEqual({ own: OWN, child: 2 });
  expect(lastHour).toMatchObject({ cpu: { average: (OWN + 2) * 1000 } });
});

test("a run whose worker couldn't measure the children's CPU keeps it unknown through to the dashboard's figures", async () => {
  const { childCpuOf, stats, lastHour } = await backendRunning([Option.none()]);
  expect(await childCpuOf(0)).toEqual(Option.none());
  expect(stats.cpuSeconds).toEqual({ own: OWN, child: 0, childUnknownRuns: 1 });
  expect(lastHour).toMatchObject(nulls("cpu"));
});

test("a run of unknown CPU beside one of known CPU leaves the window's CPU unknown, and the known figure counted", async () => {
  const { childCpuOf, stats, lastHour } = await backendRunning([Option.some(2), Option.none()]);
  expect([await childCpuOf(0), await childCpuOf(1)]).toEqual([Option.some(2), Option.none()]);
  expect(stats.cpuSeconds).toEqual({ own: 2 * OWN, child: 2, childUnknownRuns: 1 });
  expect(lastHour).toMatchObject(nulls("cpu"));
});

test("a worker of this version that measured 0 reports 0, which is not unknown", async () => {
  const { childCpuOf, stats, lastHour } = await backendRunning([Option.some(0)]);
  expect(await childCpuOf(0)).toEqual(Option.some(0));
  expect(stats.cpuSeconds).toEqual({ own: OWN, child: 0 });
  expect(lastHour).toMatchObject({ cpu: { average: OWN * 1000 } });
});
