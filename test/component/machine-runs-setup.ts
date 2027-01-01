import { v } from "convex/values";
import { Option, Schema } from "effect";
import { TaskSchema, Workflow } from "../../src";
import { providerMachineValidator } from "../../src/compute/machine";

/** What the machine-contract tests share: their names, their workflow, and the shapes the stand-in connector checks. */

export const pool = "jive-compute-test";
export const MINUTE = 60_000;
export const DEPLOYMENT = "https://fixture.convex.cloud";
export const ORGANIZATION = "org";
/** Connections as a launch row keeps them: the connector's own ids, without its mount. */
export const OWN = "fixture";
export const OTHER = "same-team";
/** The DigitalOcean team both connections act in. */
export const ACCOUNT = "team-1";
export const machine = {
  image: "fixture/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [],
} as const;
export const reports = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "reports",
  maybePackage: Option.some({ name: "reports", version: "1.0.0" }),
  task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
  endStates: ["done"],
  budgets: { cpu: 1, agents: 0 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    render: step.code({
      ...Workflow.STEP_DEFAULTS,
      maybeMachine: Option.some(machine),
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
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
export const binding = { provider: "compute", type: "worker", connection: `computeDigitalOcean:${OWN}`, instance: pool };

// Ten minutes past an hour, so that no wake of a test crosses an hour unless the test moves the clock there.
export const START = Date.UTC(2026, 11, 31, 3, 10);

/** A machine as the stand-in's cloud holds it: the only record of it anywhere outside the launch row. */
export interface CloudMachine {
  state: "starting" | "running" | "stopped";
  resources: number;
  readonly createdAt: number;
  readonly deployment: string;
}
/** How the stand-in connector's next calls go. */
export interface Stand {
  create: "made" | "lost after making" | "lost before making" | "refused half made";
  /** How many more destroys leave something behind. */
  destroyLeaves: number;
  /** Connections every call through fails on, as one whose sign-in was ended. */
  readonly failing: Set<string>;
  /** Whether the launcher's `report` mutation fails, as one that throws. */
  failReport: boolean;
  /** The organization's other connections to the same account. */
  others: Array<string>;
}

export const request = { connection: v.string(), organization: v.string(), id: v.string(), worker: v.string(), deployment: v.string() };
/** What a connector of the machine contract is asked to create: nothing of the workflow's own, no pool, name or owner. */
export const machineSpec = v.object({
  ...providerMachineValidator.fields,
  timeoutSeconds: v.optional(v.number()),
  filesystems: v.array(v.object({ filesystem: v.string(), path: v.string(), readOnly: v.optional(v.boolean()), immutableId: v.string() })),
  environment: v.record(v.string(), v.string()),
  report: v.object({ url: v.string(), secret: v.string() }),
});

/** What a test has a machine post: the worker it names, a secret in place of the one it was given or none, and its end. */
export interface MachineReport {
  readonly worker: string;
  readonly secret: Option.Option<string>;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly output: string;
}
