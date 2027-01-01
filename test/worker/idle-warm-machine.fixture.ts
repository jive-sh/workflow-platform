/**
 * A warm droplet's worker process whose workflow keeps its machines warm for 1 second of idleness and has no task: the
 * platform's compute worker (`runComputeWorker`) with a launcher that answers that nothing waits, and the exit code the
 * machine's entry point gives (`exitCodeOf`). It prints when it started (milliseconds since the epoch) and how many runs
 * it took. `worker-loop.test.ts` runs it as a process of its own and reads its exit code.
 */
import { Duration, Effect, Option, pipe, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { exitCodeOf, runComputeWorker } from "../../worker/compute-worker";
import { WorkflowPlatformClient } from "../../worker/platform-client";
import { SessionDeadline } from "../../worker/session-watchdog";
import { type IMachineLaunch, isSameAnswer, MachineLaunch, type MachineSession, type WaitingAnswer } from "../../worker/warm-machine";
import { QuietOrganization } from "./fakes";

/** The machine its one step runs on, whose `timeoutSeconds` limits each of its tasks. */
const machine = {
  image: "worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 60,
  network: { kind: "none" },
  filesystems: [],
} as const;

const idle = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "idle",
  keepWarm: { kind: "idle", seconds: 1 },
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
      maybeMachine: Option.some(machine),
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

const nothingWaits: WaitingAnswer = { status: "waiting", paused: false, heads: [], running: 0, limit: 1 };
const session: MachineSession = { token: "jive_org_idle", expiresAt: Date.now() + 60 * 60_000 };

/** A launcher with no task for this machine: its answer never changes, as a subscription's doesn't. */
const launch: IMachineLaunch = {
  firstSession: session,
  *renew() {
    return Option.some(session);
  },
  *nextAnswer({ maybeSkipped, until }) {
    if (!Option.exists(maybeSkipped, (skipped) => isSameAnswer(skipped, nothingWaits))) return Option.some(nothingWaits);
    yield* Effect.sleep(Duration.millis(Math.max(0, until - Date.now())));
    return Option.none<WaitingAnswer>();
  },
  platformWith: () => new QuietOrganization(),
};

console.log(String(Date.now()));
const program = pipe(
  Effect.gen(() =>
    runComputeWorker({
      environment: {
        JIVE_ORGANIZATION_URL: "https://unused.convex.cloud",
        JIVE_ORGANIZATION_SITE_URL: "http://127.0.0.1:1",
        JIVE_WORKER_MODULE: "workers",
        JIVE_ORG_SESSION_TOKEN: session.token,
        JIVE_WORKER_ID: "compute:pool/idle-1",
        JIVE_WORKFLOW: "idle",
        JIVE_WORKFLOW_MODULE: "idle-package/workflows",
        JIVE_COMPUTE_RESOURCE: "machines",
        JIVE_COMPUTE_STEP: Option.some("onMachine"),
        JIVE_PLATFORM_VERSION: Option.some(PLATFORM_VERSION),
      },
      importWorkflowModule: async () => ({ idle }),
    }),
  ),
  Effect.tap((runs) => Effect.sync(() => console.log(`ran ${runs}`))),
  Effect.provideService(WorkflowPlatformClient, new QuietOrganization()),
  Effect.provideService(MachineLaunch, launch),
  Effect.provideService(SessionDeadline, {
    *move() {},
  }),
  Effect.provide(FetchHttpClient.layer),
);
Effect.runPromiseExit(program).then((exit) => process.exit(exitCodeOf(exit)));
