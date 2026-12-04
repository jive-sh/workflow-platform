/**
 * A worker process whose only work is one run with threaded heartbeats, as a compute machine's is: it takes one task
 * from an in-memory platform, whose heartbeats go to the deployment at `FAKE_DEPLOYMENT_URL`, and prints how the run
 * ended. `heartbeats.test.ts` runs it as a process of its own, since the bug it shows is the process ending early.
 */
import { Effect, Option, pipe, Schema } from "effect"
import { FileStore, FileStoreError } from "../src/definition/file-store"
import * as TaskSchema from "../src/definition/task-schema"
import * as Workflow from "../src/definition/workflow"
import { type IWorkflowPlatformClient, WorkflowPlatformClient } from "./platform-client"
import { workOnce } from "./worker"

const lone = Workflow.make({
  name: "lone",
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ only: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "only" } },
    { from: { step: "only", endState: "done" }, to: { end: "done" } },
  ],
})

const platform: IWorkflowPlatformClient = {
  *budgets() {
    return Option.none()
  },
  *take() {
    return { run: "run-1", workflow: "lone", step: "only", task: { id: "task-1", fields: {}, files: [], notes: [] } }
  },
  *complete() {},
  *fail() {},
  *heartbeat() {},
  *findTasks() {
    return []
  },
  heartbeatTarget: () => Option.some({ url: process.env["FAKE_DEPLOYMENT_URL"]!, heartbeat: "workers:heartbeat" }),
}

const noFiles = {
  *write(input: { readonly name: string }) {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "unused" }))
  },
  *read(file: { readonly name: string }) {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "unused" }))
  },
}

Effect.runPromise(
  pipe(
    Effect.gen(() => workOnce({ worker: "lone", workflows: [lone], leaseMs: 3000 })),
    Effect.provideService(WorkflowPlatformClient, platform),
    Effect.provideService(FileStore, noFiles),
  ),
).then((result) => process.stdout.write(`ran: ${result._tag === "Ran" ? result.outcome : result._tag}\n`))
