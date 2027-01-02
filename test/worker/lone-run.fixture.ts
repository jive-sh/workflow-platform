/**
 * A worker process whose only work is one run with threaded heartbeats, as a compute machine's is: it takes one task
 * from an in-memory platform, whose heartbeats go to the deployment at `FAKE_DEPLOYMENT_URL`, and prints how the run
 * ended. `heartbeats.test.ts` runs it as a process of its own, since the bug it shows is the process ending early.
 */
import { Effect, Option, pipe, Schema } from "effect";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { QuietOrganization, takenFrom } from "./fakes";
import { WorkflowPlatformClient } from "../../worker/platform-client";
import { workOnce, WORKER_DEFAULTS } from "../../worker/worker";

const lone = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "lone",
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    only: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "only" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "only", endState: "done" }, to: { end: "done" } },
  ],
});

class OneRun extends QuietOrganization {
  override *takeNext() {
    return Option.some(takenFrom({ run: "run-1", workflow: "lone", step: "only", task: { id: "task-1", fields: {}, files: [], notes: [] } }));
  }
  override heartbeatTarget() {
    return Option.map(Option.fromUndefinedOr(process.env["FAKE_DEPLOYMENT_URL"]), (url) => ({ url, heartbeat: "workers:heartbeat" }));
  }
}

const noFiles = {
  *write(input: { readonly name: string }) {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "unused" }));
  },
  *read(file: { readonly name: string }) {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "unused" }));
  },
};

const result = await Effect.runPromise(
  pipe(
    Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "lone", workflows: [lone], leaseMs: 3000 })),
    Effect.provideService(WorkflowPlatformClient, new OneRun()),
    Effect.provideService(FileStore, noFiles),
  ),
);
process.stdout.write(`ran: ${result._tag === "Ran" ? result.outcome : result._tag}\n`);
