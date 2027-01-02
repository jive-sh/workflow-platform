import { expect, test } from "bun:test";
import { Array as Arr, Option, Schema } from "effect";
import { machineCommand, runsBundledWorker } from "../../src/compute/command";
import type { MachineSpec } from "../../src/compute/machine";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { PLATFORM_VERSION } from "../../src/platform-version";

const MACHINE: MachineSpec = {
  image: "oven/bun:1",
  command: machineCommand(["@jive-sh/workflow-platform@5.0.0", "reports@1.0.0"]),
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [],
};

/** The shell script a machine command runs: `sh -c <script>`. */
const scriptOf = (command: ReadonlyArray<string>): string => Option.getOrThrow(Arr.get(command, 2));

test("a machine installs the platform its organization runs, whatever version a workflow package still names", () => {
  const script = scriptOf(machineCommand(["@jive-sh/workflow-platform@5.0.0", "convex@1.51.0", "reports@1.0.0"]));
  expect(script).not.toContain("workflow-platform@5.0.0");
  expect(script).toContain(
    'bun add --ignore-scripts --no-progress "@jive-sh/workflow-platform@$JIVE_PLATFORM_VERSION" convex@1.51.0 reports@1.0.0 > /dev/null',
  );
});

test("a workflow package names only its own packages, and no platform version reaches the graph through the command", () => {
  for (const platform of ["@jive-sh/workflow-platform@5.0.0", "@jive-sh/workflow-platform@6.2.0"])
    expect(machineCommand([platform, "reports@1.0.0"])).toEqual(machineCommand(["reports@1.0.0"]));
});

/** What the command's install step would hand Bun, one argument a line, run by a real shell with `environment`. */
const installedBy = (command: ReadonlyArray<string>, environment: Record<string, string>): ReadonlyArray<string> => {
  const install = Option.getOrThrow(Arr.findFirst(scriptOf(command).split("; "), (part) => part.startsWith("bun add ")));
  const shown = install.replace("bun add --ignore-scripts --no-progress", "printf '%s\\n'").replace(" > /dev/null", "");
  const run = Bun.spawnSync(["sh", "-c", shown], { env: environment });
  return run.stdout.toString().trimEnd().split("\n");
};

test("the shell installs the version the launcher puts in the machine's environment, as one argument whatever it holds", () => {
  const command = machineCommand(["@jive-sh/workflow-platform@5.0.0", "reports@1.0.0"]);
  expect(installedBy(command, { JIVE_PLATFORM_VERSION: "6.3.0-preview-0123abcd" })).toEqual([
    "@jive-sh/workflow-platform@6.3.0-preview-0123abcd",
    "reports@1.0.0",
  ]);
  expect(installedBy(command, { JIVE_PLATFORM_VERSION: "6.3.0 evil; touch x" })).toEqual(["@jive-sh/workflow-platform@6.3.0 evil; touch x", "reports@1.0.0"]);
});

/** A workflow of one step, on a machine `machineCommand` installs, or on no machine. */
const workflowWith = (maybeMachine: Option.Option<MachineSpec>) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "reports",
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      render: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine,
        access: { ...Workflow.NO_ACCESS, resources: Option.isSome(maybeMachine) ? ["machines"] : [] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "render" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "render", endState: "done" }, to: { end: "done" } },
    ],
  });

test.each([
  { name: "with a machine", maybeMachine: Option.some(MACHINE) },
  { name: "without machines", maybeMachine: Option.none<MachineSpec>() },
])("a workflow $name names no platform version in its graph, so a platform release keeps its graph and version", ({ maybeMachine }) => {
  const { graph } = workflowWith(maybeMachine);
  expect(JSON.stringify(graph)).not.toContain(PLATFORM_VERSION);
  expect(JSON.stringify(graph)).not.toMatch(/workflow-platform@\d/);
});

test("the graph validator still recognizes the command as the bundled worker", () => {
  expect(runsBundledWorker(machineCommand(["reports@1.0.0"]))).toBe(true);
});
