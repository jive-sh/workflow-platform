import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Effect, Option, pipe, Schema } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { AgentRunner, type IAgentRunner, RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import { NOTHING_USED, type StepUse } from "../../src/definition/outcome";
import { type IProgramBuild, ProgramBuild } from "../../src/definition/program-build";
import { ResourceCallRefused, Resources } from "../../src/definition/resources";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { lineIdOf, noSpend, type StepMeasurements, type TaskFile, type WorkflowGraph } from "../../src/graph";
import { type CompleteInput, type IResourceCalls, PlatformCallFailed, WorkflowPlatformClient } from "../../worker/platform-client";
import { workOnce, WORKER_DEFAULTS } from "../../worker/worker";
import { nulls } from "../nulls";
import { found, itemOf, nth } from "../present";
import { QuietOrganization, takenFrom } from "../worker/fakes";
import { modules } from "./modules";

/*
 * What a step used, from the worker's meter to the saved run and the workflow's statistics (issue #109). The totals are
 * what the worker measured: what a step reports of itself is kept beside them as reported and never added, so a report
 * that is left out, repeats a measured charge or overstates one leaves them as they are. A model call the worker sees
 * but can't measure leaves the run's usage unknown, never 0.
 */

const CHARGE = { provider: "p", model: "m", unit: "usd", value: 0.25 } as const;
/** What the agent run the step makes spends, as the organization's runner reports it. */
const AGENT_SPEND = { fresh: 2, cacheWrite: 4, cacheRead: 6, output: 8, requests: 1, costUsd: 0.25 };
/** The functions the step's one build compiles. */
const BUILT = 4;
const MEASURED_SPEND = { ...AGENT_SPEND, compiles: BUILT };

/** How the organization answers one classification the step asks for itself. */
type Judged = "answered" | "refused" | "lost";

/** A workflow of one code step that runs an agent, builds, asks the classifier once per `judged`, and reports `report`. */
const metering = (input: { readonly report: StepUse; readonly judged: ReadonlyArray<Judged> }) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "metering",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { judge: { provider: "classifier", type: "classifier", permissions: ["classify"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      work: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner, ProgramBuild, Resources], resources: ["judge"] },
        run: function* () {
          const runner = yield* AgentRunner;
          yield* runner.run({ ...RUN_DEFAULTS, prompt: "draft", files: [] });
          const build = yield* ProgramBuild;
          yield* build.build({ changedFunctions: ["f"] });
          const resources = yield* Resources;
          for (const answer of input.judged) {
            yield* Effect.result(Effect.gen(() => resources.call({ resource: "judge", module: "classifiers", function: "classify", args: { answer } })));
          }
          return pipe(Workflow.outcome("done"), Workflow.withUsed(input.report));
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

/** An organization that hands out one task of `metering`, answers its classifications as they ask, and keeps its report. */
class Recording extends QuietOrganization {
  readonly completed: Array<CompleteInput> = [];
  private handedOut = false;
  override *takeNext() {
    if (this.handedOut) return Option.none();
    this.handedOut = true;
    return Option.some(
      takenFrom({
        run: "run-1",
        workflow: "metering",
        step: "work",
        task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] },
        resources: { judge: { connection: "models", provider: "classifier", type: "classifier", instance: "jev" } },
      }),
    );
  }
  override *complete(input: CompleteInput) {
    this.completed.push(input);
    return Option.none();
  }
  override resourceCalls(): Option.Option<IResourceCalls> {
    const calls: IResourceCalls = {
      *call(input) {
        if (input.args["answer"] === "refused") {
          return yield* Effect.fail(
            new ResourceCallRefused({ resource: input.resource, call: "classifiers.classify", refusal: { tag: "WorkerRefused", message: "not this run's" } }),
          );
        }
        if (input.args["answer"] === "lost") return yield* Effect.fail(new PlatformCallFailed({ call: "resourceCall", cause: "no answer" }));
        return { status: "classified", answers: {}, model: "jev", inputTokens: 1, outputTokens: 1 };
      },
    };
    return Option.some(calls);
  }
}

const runner: IAgentRunner = {
  maybeForResource: Option.none(),
  *run() {
    return {
      output: "a draft",
      agent: "writer",
      transcript: { name: "agent.json", ref: "t1" },
      stoppedAtTurnLimit: false,
      spend: AGENT_SPEND,
      maybeUsage: Option.some([CHARGE]),
    };
  },
};

const build: IProgramBuild = {
  *build() {
    return { linked: true, functions: { total: 9, compiled: BUILT, failing: 0, excluded: 0 }, failure: Option.none() };
  },
  *compileUnit() {
    return { compiles: true, error: Option.none() };
  },
};

class UnusedFileStore {
  *write(input: { readonly name: string }): Effect.fn.Return<TaskFile, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "unused" }));
  }
  *read(file: TaskFile): Effect.fn.Return<Uint8Array, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "unused" }));
  }
}

/** What the worker sends the organization for one run of `metering` with `report` and `judged`. */
const measuredBy = async (report: StepUse, judged: ReadonlyArray<Judged> = []): Promise<StepMeasurements> => {
  const organization = new Recording();
  await Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [metering({ report, judged })], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, organization),
      Effect.provideService(FileStore, new UnusedFileStore()),
      Effect.provideService(AgentRunner, runner),
      Effect.provideService(ProgramBuild, build),
    ),
  );
  expect(organization.completed).toHaveLength(1);
  return nth(organization.completed, 0).measurements;
};

const workflow = "checking";
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: (
    [
      { from: { event: "arrive" }, to: { step: "check" } },
      { from: { step: "check", endState: "ok" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};

/** The organization's component, after one task ran through `check` for each report, each completed with the measurements it gives. */
const savedAndCounted = async (reports: ReadonlyArray<StepMeasurements>) => {
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph });
  const tasks: Array<Id<"tasks">> = [];
  for (const measurements of reports) {
    const task = await backend.mutation(api.tasks.create, { workflow, fields: {} });
    const taken = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow, step: "check" }], leaseMs: 60_000 }));
    await backend.mutation(api.worker.complete, { run: taken.run, workflow, endState: "ok", measurements });
    tasks.push(task);
  }
  const saved = await backend.run(async ({ db }) => db.query("stepRuns").collect());
  const runsOf = async (index: number) => (await found(backend.query(api.tasks.get, { task: nth(tasks, index) }))).stepRuns;
  const page = await backend.query(api.steps.stepRuns, { workflow, step: "check", paginationOpts: { numItems: 10, ...nulls("cursor") } });
  const stats = await backend.query(api.steps.stepStats, { workflow, step: "check", since: 0 });
  const runtime = await backend.query(api.steps.activityRuntime, { workflow, asOf: Date.now() + 1 });
  const lastHour = itemOf(runtime.steps, "check").windows[1];
  return { saved, runsOf, page, stats, lastHour };
};

/** What the totals are made of, of a saved run: every figure that counts, and nothing a step reported. */
const totalsOf = (run: Pick<StepMeasurements, "spend" | "usage" | "usageIncomplete">) => ({
  spend: run.spend,
  maybeUsage: Option.fromUndefinedOr(run.usage),
  maybeUsageIncomplete: Option.fromUndefinedOr(run.usageIncomplete),
});

describe("what a step used is what the worker measured", () => {
  const repeated: StepUse = { ...NOTHING_USED, compiles: BUILT, usage: [CHARGE] };
  const inflated: StepUse = { ...NOTHING_USED, compiles: 1000, usage: [{ ...CHARGE, value: 1000 }, CHARGE] };
  const reports = [
    { name: "no report", report: NOTHING_USED, maybeReported: Option.none() },
    { name: "a report that repeats what was measured", report: repeated, maybeReported: Option.some({ compiles: BUILT, usage: [CHARGE] }) },
    { name: "an inflated report", report: inflated, maybeReported: Option.some({ compiles: 1000, usage: [{ ...CHARGE, value: 1000 }, CHARGE] }) },
  ];
  const measured = { spend: MEASURED_SPEND, maybeUsage: Option.some([CHARGE]), maybeUsageIncomplete: Option.none() };

  test.each(reports)("with $name, the worker sends the measured totals, and what was reported beside them", async ({ report, maybeReported }) => {
    const measurements = await measuredBy(report);
    expect(totalsOf(measurements)).toEqual(measured);
    expect(Option.fromUndefinedOr(measurements.reported)).toEqual(maybeReported);
  });

  test("the same run with no report, a repeated one and an inflated one has the same totals in the saved run and the statistics", async () => {
    const measurements = await Promise.all(reports.map(({ report }) => measuredBy(report)));
    const alone = await Promise.all(measurements.map((one) => savedAndCounted([one])));
    for (const [index, { saved, stats, lastHour }] of alone.entries()) {
      const run = nth(saved, 0);
      expect({ index, totals: totalsOf(run) }).toEqual({ index, totals: measured });
      expect({ index, reported: Option.fromUndefinedOr(run.reported) }).toEqual({ index, reported: nth(reports, index).maybeReported });
      expect({ index, spend: stats.spend, maybeUnknown: Option.fromUndefinedOr(stats.usageIncompleteRuns) }).toEqual({
        index,
        spend: MEASURED_SPEND,
        maybeUnknown: Option.none(),
      });
      expect({ index, maybeUsage: Option.fromNullOr(lastHour.usage) }).toEqual({ index, maybeUsage: Option.fromNullOr(nth(alone, 0).lastHour.usage) });
    }
    // Together, the statistics add up three measured runs, and none of what they reported.
    const { stats } = await savedAndCounted(measurements);
    expect(stats.spend).toEqual({
      fresh: 3 * AGENT_SPEND.fresh,
      cacheWrite: 3 * AGENT_SPEND.cacheWrite,
      cacheRead: 3 * AGENT_SPEND.cacheRead,
      output: 3 * AGENT_SPEND.output,
      requests: 3 * AGENT_SPEND.requests,
      costUsd: 3 * AGENT_SPEND.costUsd,
      compiles: 3 * BUILT,
    });
  });

  test("a run's record lists what the step reported as reported, apart from its spend", async () => {
    const { runsOf, page } = await savedAndCounted([await measuredBy(inflated)]);
    const run = nth(await runsOf(0), 0);
    expect({ spend: run.spend, maybeReported: Option.fromUndefinedOr(run.reported) }).toEqual({
      spend: MEASURED_SPEND,
      maybeReported: Option.some({ compiles: 1000, usage: [{ ...CHARGE, value: 1000 }, CHARGE] }),
    });
    const listed = nth(page.page, 0);
    expect({ spend: listed.spend, maybeReported: Option.fromUndefinedOr(listed.reported) }).toEqual({
      spend: MEASURED_SPEND,
      maybeReported: Option.some({ compiles: 1000, usage: [{ ...CHARGE, value: 1000 }, CHARGE] }),
    });
  });
});

describe("a model call the worker sees but can't measure", () => {
  test("leaves the run's usage unknown in the saved run, the statistics and the dashboard's figures, never 0", async () => {
    const measurements = await measuredBy(NOTHING_USED, ["answered"]);
    expect(totalsOf(measurements)).toEqual({ spend: MEASURED_SPEND, maybeUsage: Option.some([CHARGE]), maybeUsageIncomplete: Option.some(true) });
    const { saved, stats, lastHour } = await savedAndCounted([measurements]);
    expect(Option.fromUndefinedOr(nth(saved, 0).usageIncomplete)).toEqual(Option.some(true));
    expect(Option.fromUndefinedOr(stats.usageIncompleteRuns)).toEqual(Option.some(1));
    expect(lastHour).toMatchObject(nulls("usage"));
  });

  test("counts one that got no answer, since it may have run, and not one that was refused before any connector", async () => {
    expect(Option.fromUndefinedOr((await measuredBy(NOTHING_USED, ["lost"])).usageIncomplete)).toEqual(Option.some(true));
    expect(Option.fromUndefinedOr((await measuredBy(NOTHING_USED, ["refused"])).usageIncomplete)).toEqual(Option.none());
  });

  test("beside a run whose usage was measured, is counted in the statistics as the one run whose usage is unknown", async () => {
    const { stats } = await savedAndCounted([await measuredBy(NOTHING_USED), await measuredBy(NOTHING_USED, ["answered"])]);
    expect({ calls: stats.calls, maybeUnknown: Option.fromUndefinedOr(stats.usageIncompleteRuns) }).toEqual({ calls: 2, maybeUnknown: Option.some(1) });
  });
});

describe("older workers and stored runs", () => {
  /** What a worker of 8.9.0 or before sends: no `reported`, and a step's report, where there was one, already in the totals. */
  const olderReport: StepMeasurements = {
    spend: { ...noSpend, compiles: 3 },
    usage: [CHARGE],
    used: { ownCpuSeconds: 0.5, childCpuSeconds: 0, peakMemoryMb: 1, filesWritten: 0 },
    files: [],
    transcripts: [],
  };

  test("an older worker's report is accepted and kept as it was, with nothing reported and its usage known", async () => {
    const { saved, stats } = await savedAndCounted([olderReport]);
    const run = nth(saved, 0);
    expect({ ...totalsOf(run), maybeReported: Option.fromUndefinedOr(run.reported) }).toEqual({
      spend: olderReport.spend,
      maybeUsage: Option.some([CHARGE]),
      maybeUsageIncomplete: Option.none(),
      maybeReported: Option.none(),
    });
    expect({ spend: stats.spend, maybeUnknown: Option.fromUndefinedOr(stats.usageIncompleteRuns) }).toEqual({
      spend: olderReport.spend,
      maybeUnknown: Option.none(),
    });
  });

  test("a worker of this version sends no reported figures for a step that reports nothing, so an older organization takes its report", async () => {
    expect(Object.keys(await measuredBy(NOTHING_USED))).not.toContain("reported");
  });
});
