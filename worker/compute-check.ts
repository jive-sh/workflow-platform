/**
 * THE COMPUTE CHECK: a workflow an organization installs to prove its compute path end to end. Each task (a request)
 * waits for a machine the organization's launcher starts, and its one step runs there: it describes the machine, writes
 * that description through the organization's worker file routes and reads it back, keeps it as the task's file
 * `machine.json`, and ends `checked`. A task that ends `checked` shows that the launcher started a machine, the
 * machine's token was taken, the step ran on it, and its files and result came back.
 */
import { cpus, hostname, totalmem } from "node:os"
import { Effect, Schema } from "effect"
import { FileStore } from "../src/definition/file-store"
import * as TaskSchema from "../src/definition/task-schema"
import * as Workflow from "../src/definition/workflow"
import { computeWorker } from "../src/graph"

export const computeCheck = Workflow.make({
  name: "computeCheck",
  task: TaskSchema.make({
    fields: Schema.Struct({
      /** Who asked for the check, for the record; anything. */
      requestedBy: Schema.optionalKey(Schema.String),
      /** The machine the step ran on, once it has. */
      machine: Schema.optionalKey(Schema.String),
    }),
    files: ["machine.json"],
  }),
  endStates: ["checked"],
  budgets: { agents: 0, cpu: 1 },
  resources: { machines: computeWorker },
  events: { request: { kind: "request" } },
  steps: (step) => ({
    onMachine: step.code({
      endStates: ["checked"],
      access: { resources: ["machines"], services: [FileStore] },
      run: function* () {
        const startedAt = Date.now()
        const store = yield* FileStore
        const report = {
          hostname: hostname(),
          cpus: cpus().length,
          memoryMib: Math.round(totalmem() / 1024 / 1024),
          bun: typeof Bun === "undefined" ? "none" : Bun.version,
          startedAt,
          checkedAt: Date.now(),
        }
        const bytes = new TextEncoder().encode(JSON.stringify(report))
        const probe = yield* store.write({ name: "probe.json", bytes })
        const read = yield* store.read(probe)
        if (new TextDecoder().decode(read) !== new TextDecoder().decode(bytes)) {
          return yield* Effect.fail(new Error("a file read back from the organization differs from what was written"))
        }
        return {
          endState: "checked" as const,
          fields: { machine: report.hostname },
          files: [{ name: "machine.json", bytes }],
          note: `ran on ${report.hostname}: ${report.cpus} CPUs, ${report.memoryMib} MiB, Bun ${report.bun}; a file written to the organization was read back`,
        }
      },
    }),
  }),
  lines: [
    { from: { event: "request" }, to: { step: "onMachine" } },
    { from: { step: "onMachine", endState: "checked" }, to: { end: "checked" } },
  ],
})
