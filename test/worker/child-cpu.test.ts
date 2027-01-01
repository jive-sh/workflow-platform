import { describe, expect, test } from "bun:test";
import { Effect, Option, pipe, Schema } from "effect";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import { NOTHING_USED } from "../../src/definition/outcome";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import type { TaskFile } from "../../src/graph";
import { type CompleteInput, WorkflowPlatformClient } from "../../worker/platform-client";
import { StepMeter } from "../../worker/step-meter";
import { workOnce, WORKER_DEFAULTS } from "../../worker/worker";
import { nth } from "../present";
import { QuietOrganization, takenFrom } from "./fakes";

/*
 * The CPU of the processes a step starts, as the worker measures it and never as the step reports it (issue #83). The
 * bounds are far from what a busy runner gives: a process that spins for 400 ms of wall time uses some of it on any
 * machine, and the test asks only for a twentieth of that.
 */

/** Spins for 400 ms of wall time, so its CPU is whatever share of that the runner gives it. */
const BUSY = "const end = Date.now() + 400; while (Date.now() < end) {}";
const SOME_OF_IT = 0.02;
const REPORTED = 1000;

/** A workflow of one step, `work`, that runs `run` and ends `done`. */
const workflowRunning = (run: () => Effect.Effect<Workflow.StepOutcome<"done", { readonly n: number }>>) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "working",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      work: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return yield* run();
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

/** An organization that hands out one task of `working` and keeps what the worker reports of it. */
class Recording extends QuietOrganization {
  readonly completed: Array<CompleteInput> = [];
  private handedOut = false;
  override *takeNext() {
    if (this.handedOut) return Option.none();
    this.handedOut = true;
    return Option.some(takenFrom({ run: "run-1", workflow: "working", step: "work", task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] } }));
  }
  override *complete(input: CompleteInput) {
    this.completed.push(input);
    return Option.none();
  }
}

class UnusedFileStore {
  *write(input: { readonly name: string }): Effect.fn.Return<TaskFile, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "unused" }));
  }
  *read(file: TaskFile): Effect.fn.Return<Uint8Array, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "unused" }));
  }
}

/** The children's CPU the worker reports for one run of a step that does `run`; none where it reports none. */
const reportedChildCpu = async (run: () => Effect.Effect<Workflow.StepOutcome<"done", { readonly n: number }>>) => {
  const organization = new Recording();
  await Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [workflowRunning(run)], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, organization),
      Effect.provideService(FileStore, new UnusedFileStore()),
    ),
  );
  expect(organization.completed).toHaveLength(1);
  return Option.fromUndefinedOr(nth(organization.completed, 0).measurements.used.childCpuSeconds);
};

const runBusyProcess = Effect.promise(() => Bun.spawn([process.execPath, "-e", BUSY], { stdout: "ignore", stderr: "inherit" }).exited);

describe.if(process.platform === "linux" || process.platform === "darwin")("on Linux and macOS, a worker", () => {
  test("measures the CPU of a busy process a step started and reported nothing of", async () => {
    const maybeChildCpu = await reportedChildCpu(() =>
      Effect.map(runBusyProcess, (exitCode) => {
        expect(exitCode).toBe(0);
        return Workflow.outcome("done");
      }),
    );
    expect(Option.getOrThrow(maybeChildCpu)).toBeGreaterThan(SOME_OF_IT);
  });

  test("sends what it measured, not what a step reports through the deprecated childCpuSeconds", async () => {
    const maybeChildCpu = await reportedChildCpu(() =>
      Effect.succeed(pipe(Workflow.outcome("done"), Workflow.withUsed({ ...Workflow.NOTHING_USED, childCpuSeconds: REPORTED }))),
    );
    expect(Option.getOrThrow(maybeChildCpu)).toBeLessThan(REPORTED);
  });
});

describe("a step's meter", () => {
  const measured = (meter: StepMeter, reported = NOTHING_USED) =>
    Effect.runSync(meter.measurements({ files: [], reported, maybeFingerprint: Option.none() })).used;

  test("takes the children's CPU from the system, whatever the step reports", () => {
    const readings = [2, 5.5];
    const meter = new StepMeter(() => Option.fromUndefinedOr(readings.shift()));
    expect(Option.fromUndefinedOr(measured(meter, { ...NOTHING_USED, childCpuSeconds: REPORTED }).childCpuSeconds)).toEqual(Option.some(3.5));
  });

  test("leaves the children's CPU out where the system can't say, so it is unknown and not 0", () => {
    const used = measured(new StepMeter(() => Option.none()), { ...NOTHING_USED, childCpuSeconds: REPORTED });
    expect(Object.keys(used)).not.toContain("childCpuSeconds");
    expect(Option.fromUndefinedOr(used.childCpuSeconds)).toEqual(Option.none());
  });

  test("leaves it out when the system could say at the start of the step but not at its end", () => {
    const readings = [Option.some(2), Option.none<number>()];
    const meter = new StepMeter(() => Option.flatten(Option.fromUndefinedOr(readings.shift())));
    expect(Object.keys(measured(meter))).not.toContain("childCpuSeconds");
  });
});
