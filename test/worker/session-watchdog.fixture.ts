/**
 * A warm machine's worker process, cut down to what ends it: it prints the deadline (milliseconds since the epoch) its
 * session ends at, then does what its mode, the first argument, says. `session-watchdog.test.ts` runs it as a process of
 * its own and watches when it ends and with which exit code.
 *
 * - `blocked`: starts the watchdog for 400 ms from now, and holds the main thread for 10 seconds, as a step that blocks it does.
 * - `moved`: starts the watchdog for 400 ms from now, moves it to 1,500 ms from now at once, and holds the main thread.
 * - `closedBlocked`: `blocked`, in a process closed to the other processes of its user first, as a compute worker is.
 * - `failedRenewal`: runs a warm machine's loop on a session ending in 1,000 ms whose every renewal fails.
 */
import { Console, Effect, Option, pipe, Schema } from "effect";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { CLOSED_PROCESS_DEFAULTS, closeToOtherProcesses } from "../../worker/closed-process";
import { PlatformCallFailed } from "../../worker/platform-client";
import { SessionDeadline, startSessionWatchdog } from "../../worker/session-watchdog";
import { type IMachineLaunch, MachineLaunch, type MachineSession, type WaitingAnswer, workWhileWarm } from "../../worker/warm-machine";
import { WORKER_DEFAULTS } from "../../worker/worker";
import { QuietOrganization } from "./fakes";

const holdMainThread = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // A step that never lets go of the thread.
  }
};

const mode = Option.getOrElse(Option.fromUndefinedOr(process.argv[2]), () => "");
const now = Date.now();

if (mode === "closedBlocked") {
  const maybeProblem = closeToOtherProcesses(CLOSED_PROCESS_DEFAULTS);
  if (Option.isSome(maybeProblem)) throw new Error(maybeProblem.value);
}

if (mode === "blocked" || mode === "moved" || mode === "closedBlocked") {
  const first = now + 400;
  const watchdog = startSessionWatchdog(first);
  const deadline = mode === "moved" ? now + 1500 : first;
  if (mode === "moved") Effect.runSync(Effect.gen(() => watchdog.move(deadline)));
  Effect.runSync(Console.log(String(deadline)));
  // The thread gets its messages while this one is held.
  await new Promise((resolve) => setTimeout(resolve, 50));
  holdMainThread(10_000);
  Effect.runSync(Console.log("the main thread let go, and the process was still running"));
} else if (mode === "failedRenewal") {
  const expiresAt = now + 1000;
  Effect.runSync(Console.log(String(expiresAt)));
  const machine = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "warm",
    keepWarm: { kind: "always" },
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
  const launch: IMachineLaunch = {
    firstSession: { token: "jive_org_one", expiresAt },
    *renew(_session: MachineSession) {
      return yield* Effect.fail(new PlatformCallFailed({ call: "renew", cause: "the organization is unreachable" }));
    },
    *nextAnswer() {
      return Option.some<WaitingAnswer>({ status: "stop" });
    },
    platformWith: () => new QuietOrganization(),
  };
  const noFiles = {
    *write(input: { readonly name: string }) {
      return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "no files here" }));
    },
    *read(file: { readonly name: string }) {
      return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "no files here" }));
    },
  };
  await Effect.runPromise(
    pipe(
      Effect.gen(() =>
        workWhileWarm({
          options: () => ({ ...WORKER_DEFAULTS, worker: "compute:pool/warm-1", workflows: [machine], leaseMs: 60_000 }),
          keeping: { kind: "always" },
          runLimitMs: 100,
          retakeAfterMs: 60_000,
          session: launch.firstSession,
        }),
      ),
      Effect.provideService(MachineLaunch, launch),
      Effect.provideService(SessionDeadline, startSessionWatchdog(expiresAt)),
      Effect.provideService(FileStore, noFiles),
    ),
  );
  Effect.runSync(Console.log("the loop ended on its own"));
}
