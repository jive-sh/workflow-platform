/**
 * The workflow module a compute machine's worker imports in `closed-process.test.ts`: one step on its compute resource,
 * which starts the probe (`probe`, a path from this module, such as `./closed-process-probe.fixture.ts`) twice, as a step
 * starts a program: once with the environment Bun gives a program by default, and once with the worker's `process.env`
 * handed on. It writes what each probe got to the task's `report` file, as JSON with the worker's process ID and
 * directory, then holds the run `holdMs` so a heartbeat goes out.
 */
import { fileURLToPath } from "node:url";
import { Effect, Option, Record, Schema } from "effect";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";

/** What a probe printed, as the test reads it back. */
const probed = (command: ReadonlyArray<string>, maybeEnv: Option.Option<Record.ReadonlyRecord<string, string>>) =>
  Effect.promise(async () => {
    const output = { stdout: "pipe", stderr: "pipe" } as const;
    const child = Option.match(maybeEnv, {
      onNone: () => Bun.spawn([...command], output),
      onSome: (env) => Bun.spawn([...command], { ...output, env: { ...env } }),
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout: stdout.trim(), stderr, exitCode };
  });

export const probing = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "probing",
  task: TaskSchema.make({ fields: Schema.Struct({ probe: Schema.String, report: Schema.String, wanted: Schema.String, holdMs: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    onMachine: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      run: function* (task) {
        const probe = fileURLToPath(new URL(task.fields.probe, import.meta.url));
        const command = [process.execPath, probe, String(process.pid), task.fields.wanted];
        const byDefault = yield* probed(command, Option.none());
        const handedOn = yield* probed(command, Option.some(Record.getSomes(Record.map(process.env, Option.fromUndefinedOr))));
        yield* Effect.promise(() => Bun.write(task.fields.report, JSON.stringify({ worker: process.pid, workDir: process.cwd(), byDefault, handedOn })));
        yield* Effect.sleep(task.fields.holdMs);
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "done" }, to: { end: "done" } },
  ],
});
