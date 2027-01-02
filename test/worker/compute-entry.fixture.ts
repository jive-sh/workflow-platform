/** The workflow module a compute machine's worker imports in `compute-worker-exit.test.ts`: one step on its compute resource. */
import { Schema } from "effect";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";

export const entry = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "entry",
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    onMachine: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "done" }, to: { end: "done" } },
  ],
});
