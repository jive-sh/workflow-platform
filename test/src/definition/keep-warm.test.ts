import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { type KeepWarm, problemsOf, versionOf } from "../../../src/graph";
import * as TaskSchema from "../../../src/definition/task-schema";
import * as Workflow from "../../../src/definition/workflow";

const machine = {
  image: "registry.example.org/reports:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [],
} as const;

/** A workflow with one step on a machine, or none when `onMachine` is false, keeping its machines warm as `keepWarm` says. */
const reports = (input: { readonly keepWarm: KeepWarm; readonly onMachine: boolean }) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    keepWarm: input.keepWarm,
    name: "reports",
    task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 2 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      report: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: input.onMachine ? Option.some(machine) : Option.none(),
        access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "report" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "report", endState: "done" }, to: { end: "done" } },
    ],
  });

describe("keepWarm", () => {
  test("defaults to never, which the graph leaves out, so a workflow that doesn't set it keeps its graph and its version", () => {
    expect(Workflow.WORKFLOW_DEFAULTS.keepWarm).toEqual({ kind: "never" });
    const never = reports({ keepWarm: { kind: "never" }, onMachine: true }).graph;
    // The graph of 6.1.0 had no keepWarm field, and a version is a hash of the graph's JSON, so absent keeps the version.
    expect(Object.keys(never)).not.toContain("keepWarm");
    expect(problemsOf(never)).toEqual([]);
  });

  test.each([
    { name: "idle", keepWarm: { kind: "idle", seconds: 120 } as const },
    { name: "always", keepWarm: { kind: "always" } as const },
  ])("$name is written into the graph as it is declared, and changes the version", ({ keepWarm }) => {
    const graph = reports({ keepWarm, onMachine: true }).graph;
    expect(Option.fromUndefinedOr(graph.keepWarm)).toEqual(Option.some(keepWarm));
    expect(versionOf(graph)).not.toBe(versionOf(reports({ keepWarm: { kind: "never" }, onMachine: true }).graph));
    expect(problemsOf(graph)).toEqual([]);
  });

  test.each([0, -5, 1.5, Number.NaN])("refuses idle seconds of %p", (seconds) => {
    expect(problemsOf(reports({ keepWarm: { kind: "idle", seconds }, onMachine: true }).graph)).toContain(
      "the workflow keeps an idle machine waiting a whole number of seconds, at least 1",
    );
  });

  test("refuses keeping machines warm in a workflow none of whose steps declares a machine", () => {
    expect(problemsOf(reports({ keepWarm: { kind: "always" }, onMachine: false }).graph)).toContain(
      "the workflow keeps its machines warm, so at least one of its steps declares a machine",
    );
  });
});
