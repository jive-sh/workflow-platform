import { describe, expect, test } from "bun:test";
import { Effect, Option, pipe, Record, Schema } from "effect";
import { AgentRunFailed, AgentRunner, type IAgentRunner, RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import { Resources } from "../../src/definition/resources";
import { FIND_DEFAULTS, type FoundTask, Tasks } from "../../src/definition/tasks";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { OutsideServiceUnavailable } from "../../src/definition/outside-service";
import { noSpend, type OutsideFailure, problemsOf, type TaskFile } from "../../src/graph";
import { jsonNull, nulls } from "../nulls";
import { convex, FUNCTIONS, organization } from "../wire/organization";
import { findWorkflow } from "../../worker/compute-worker";
import { QuietOrganization, takenFrom } from "./fakes";
import {
  type CompleteInput,
  ConvexWorkflowPlatformClient,
  type FailInput,
  type FindTasksInput,
  type IResourceCalls,
  type IWorkflowPlatformClient,
  PlatformCallFailed,
  type TakenStep,
  type TakeInput,
  type TaskWithdrawal,
  type WorkflowBudgets,
  WORKER_FUNCTION_DEFAULTS,
  WorkflowPlatformClient,
} from "../../worker/platform-client";
import { admittedSteps, workOnce, type WorkerOptions, WORKER_DEFAULTS } from "../../worker/worker";
import { nth } from "../present";

const counted = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "counted",
  task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    count: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
  ],
});

/** What `take` answers for a task of `counted`. */
const handedOut = { run: "run-1", workflow: "counted", step: "count", task: { id: "task-1", fields: { n: 1 }, files: [], notes: [] } };
const taken = takenFrom(handedOut);

const timedOut = (call: string) => new PlatformCallFailed({ call, cause: "Function execution timed out" });

/** A platform that hands out one task and answers each report as `answers` says, recording every call. */
class FakePlatform extends QuietOrganization {
  readonly requests: TakeInput[] = [];
  readonly calls: Array<string> = [];
  readonly failures: Array<string> = [];
  /** The outside failure each reported failure carried. */
  readonly outsides: Array<Option.Option<OutsideFailure>> = [];
  readonly takes: Array<ReadonlyArray<{ readonly workflow: string; readonly step: string }>> = [];
  /** How many heartbeats time out first, as a loaded backend's did (2026-11-29). */
  heartbeatsFailing = 0;
  heartbeats = 0;
  /** From which heartbeat on the platform answers that the task was withdrawn to `retracted`; with none, never. */
  maybeWithdrawnFromHeartbeat = Option.none<number>();
  /** Whether `complete` answers that the task was withdrawn to `retracted` while the step ran. */
  completeFindsWithdrawn = false;
  constructor(
    private readonly answers: { readonly complete: boolean; readonly fail: boolean },
    private readonly budgetsRead: Option.Option<WorkflowBudgets> | "fails" = Option.none(),
  ) {
    super();
  }
  override *budgets() {
    if (this.budgetsRead === "fails") return yield* Effect.fail(timedOut("budgets"));
    return this.budgetsRead;
  }
  handsOut: TakenStep = taken;
  override *takeNext(input: TakeInput) {
    this.requests.push(input);
    this.takes.push(input.steps);
    return Option.some(this.handsOut);
  }
  override *complete() {
    this.calls.push("complete");
    if (!this.answers.complete) return yield* Effect.fail(timedOut("complete"));
    return this.completeFindsWithdrawn ? Option.some({ endState: "retracted" }) : Option.none();
  }
  override *fail(input: FailInput) {
    this.calls.push("fail");
    this.failures.push(input.error);
    this.outsides.push(Option.fromUndefinedOr(input.outside));
    if (!this.answers.fail) return yield* Effect.fail(timedOut("fail"));
  }
  override *heartbeat() {
    this.heartbeats += 1;
    if (this.heartbeats <= this.heartbeatsFailing) return yield* Effect.fail(timedOut("heartbeat"));
    const heartbeats = this.heartbeats;
    return Option.exists(this.maybeWithdrawnFromHeartbeat, (from) => heartbeats >= from) ? Option.some({ endState: "retracted" }) : Option.none();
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

const workWith = (platform: typeof WorkflowPlatformClient.Service) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [counted], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, platform),
      Effect.provideService(FileStore, new UnusedFileStore()),
    ),
  );

test.each([
  { answer: jsonNull, outcome: "completed" },
  { answer: { withdrawn: { endState: "retracted" } }, outcome: "withdrawn" },
])("a managed worker whose complete override returns void still reports $outcome", async ({ answer, outcome }) => {
  const reported: CompleteInput[] = [];
  class WorkerClient extends ConvexWorkflowPlatformClient {
    override heartbeatTarget() {
      return Option.none();
    }
    override *complete(args: Parameters<ConvexWorkflowPlatformClient["complete"]>[0]) {
      yield* super.complete(args);
      reported.push(args);
    }
  }
  const functions = { ...WORKER_FUNCTION_DEFAULTS, ...FUNCTIONS };
  const server = organization({ take: () => handedOut, complete: () => answer });
  try {
    expect(await workWith(new WorkerClient(convex(), functions))).toEqual({ _tag: "Ran", taken, outcome });
    expect(reported.map(({ endState }) => endState)).toEqual(["done"]);
    expect(server.entries).toHaveLength(2);
    const current: IWorkflowPlatformClient = new ConvexWorkflowPlatformClient(convex(), functions);
    const maybeWithdrawal: Option.Option<TaskWithdrawal> = await Effect.runPromise(Effect.gen(() => current.complete(nth(reported, 0))));
    expect(maybeWithdrawal).toEqual(outcome === "withdrawn" ? Option.some({ endState: "retracted" }) : Option.none());
  } finally {
    server.close();
  }
});

describe("a worker reporting to a platform that times out", () => {
  test("a complete that keeps timing out is tried 5 times, then reported as the run's failure", async () => {
    const platform = new FakePlatform({ complete: false, fail: true });
    const result = await workWith(platform);
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "failed" });
    expect(platform.calls).toEqual(["complete", "complete", "complete", "complete", "complete", "fail"]);
    expect(platform.failures).toEqual(["its end state done could not be reported: complete failed: Function execution timed out"]);
  });

  test("when the failure cannot be reported either, the run is left to its lease and the worker carries on", async () => {
    const platform = new FakePlatform({ complete: false, fail: false });
    const result = await workWith(platform);
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "unreported" });
    expect(platform.calls.filter((call) => call === "fail")).toHaveLength(5);
  });
});

describe("a step of version 4", () => {
  const packaged = { ...counted, package: Option.some({ name: "@example/counted", version: "1.2.3" }) };
  const failureOf = async (runnableSteps: Readonly<Record<string, object>>) => {
    const platform = new FakePlatform({ complete: true, fail: true });
    // As a machine finds it in the package's module, whose types nobody has seen.
    const workflow = Option.getOrThrow(findWorkflow({ exports: { counted: { ...packaged, runnableSteps } }, workflow: "counted" }));
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [workflow], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "failed" });
    expect(platform.calls).toEqual(["fail"]);
    return platform.failures.join();
  };
  const rebuild =
    "was built with version 4 of @jive-sh/workflow-platform, which this version can't run: rebuild @example/counted 1.2.3 with @jive-sh/workflow-platform 5";

  test("fails its run before its code starts, saying which package to rebuild", async () => {
    let ran = 0;
    const count = {
      kind: "code",
      endStates: ["done"],
      access: { services: [] },
      run: function* () {
        ran += 1;
        return { endState: "done" };
      },
    };
    expect(await failureOf({ count })).toBe(`step count of counted ${rebuild}`);
    expect(ran).toBe(0);
  });

  test("fails its run when only what it returned is of version 4, so its note and fields are never lost in silence", async () => {
    const returning = Record.map(counted.runnableSteps, (step) => ({
      ...step,
      run: function* () {
        return { endState: "done", note: "kept", fields: { n: 2 } };
      },
    }));
    expect(await failureOf(returning)).toContain(`what step count of counted returned ${rebuild}`);
  });

  test("is refused in a workflow this version makes, saying the same", () => {
    const count = {
      kind: "code",
      endStates: ["done"],
      access: { services: [] },
      run: function* () {
        return { endState: "done" };
      },
    };
    const make = () =>
      Reflect.apply(Workflow.make, Workflow, [
        {
          ...Workflow.WORKFLOW_DEFAULTS,
          name: "mixed",
          task: counted.task,
          endStates: ["done"],
          budgets: { agents: 0, cpu: 1 },
          events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
          steps: () => ({ count }),
          lines: [],
        },
      ]);
    expect(make).toThrow(
      "step count of mixed was built with version 4 of @jive-sh/workflow-platform, which this version can't run: rebuild the package it comes from with",
    );
  });
});

describe("a step an outside service failed", () => {
  /** `counted` with a step whose run fails with `error`. */
  const failingWith = (error: unknown) => ({
    ...counted,
    runnableSteps: Record.map(counted.runnableSteps, (step) => ({
      ...step,
      run: function* () {
        return yield* Effect.fail(error);
      },
    })),
  });
  /** What the worker reported for a run of the step failing with `error`. */
  const reportedFor = async (error: unknown) => {
    const platform = new FakePlatform({ complete: true, fail: true });
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [failingWith(error)], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    return { result, calls: platform.calls, outsides: platform.outsides };
  };

  test.each([
    {
      name: "with the time the service stated",
      error: new OutsideServiceUnavailable({ service: "claude", reason: "You've hit your weekly limit", retryAt: Option.some(1_796_000_000_000) }),
      outside: { service: "claude", reason: "You've hit your weekly limit", retryAt: 1_796_000_000_000 },
    },
    {
      name: "with no time stated",
      error: new OutsideServiceUnavailable({ service: "jev", reason: "429 Too Many Requests", retryAt: Option.none() }),
      outside: { service: "jev", reason: "429 Too Many Requests" },
    },
    {
      name: "made from another copy of the class, as a step importing the package's bundle makes it",
      error: { _tag: "OutsideServiceUnavailable", service: "jev", reason: "overloaded", retryAt: Option.none() },
      outside: { service: "jev", reason: "overloaded" },
    },
  ])("is reported as an outside failure $name", async ({ error, outside }) => {
    const reported = await reportedFor(error);
    expect(reported.result).toEqual({ _tag: "Ran", taken, outcome: "failed" });
    expect(reported.calls).toEqual(["fail"]);
    expect(reported.outsides).toEqual([Option.some(outside)]);
  });

  test("any other failure is reported without one", async () => {
    expect((await reportedFor(new AgentRunFailed({ cause: "the draft did not parse" }))).outsides).toEqual([Option.none()]);
  });
});

describe("asking take only where a budget can admit", () => {
  const budgetsOf = (cpu: number) => Option.some([{ workflow: "counted", budgets: { agents: 0, cpu } }]);

  test("a workflow held at 0 is not asked about: the worker is idle without a take", async () => {
    const platform = new FakePlatform({ complete: true, fail: true }, budgetsOf(0));
    expect(await workWith(platform)).toEqual({ _tag: "Idle" });
    expect(platform.takes).toEqual([]);
  });

  test("a workflow whose budget admits its step is asked about", async () => {
    const platform = new FakePlatform({ complete: true, fail: true }, budgetsOf(1));
    expect((await workWith(platform))._tag).toBe("Ran");
    expect(platform.takes).toEqual([[{ workflow: "counted", step: "count" }]]);
  });

  test("with no budgets function, or a failed read, every step is asked about", async () => {
    for (const read of [Option.none<WorkflowBudgets>(), "fails" as const]) {
      const platform = new FakePlatform({ complete: true, fail: true }, read);
      expect((await workWith(platform))._tag).toBe("Ran");
      expect(platform.takes).toEqual([[{ workflow: "counted", step: "count" }]]);
    }
  });

  test("an agent step is kept by the agents' budget, and an unregistered workflow keeps its steps", () => {
    const steps = [
      { workflow: "counted", step: "count" },
      { workflow: "other", step: "think" },
    ];
    expect(
      admittedSteps({
        steps,
        workflows: [counted],
        maybeBudgets: Option.some([
          { workflow: "counted", budgets: { agents: 1, cpu: 0 } },
          { workflow: "other", ...nulls("budgets") },
        ]),
      }),
    ).toEqual([{ workflow: "other", step: "think" }]);
  });
});

const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
const drafting = {
  resources: { primary: generation },
  modelGroups: { drafting: { kind: "agent", choices: [{ resource: "primary", model: "writer" }] } },
} as const;

test("a code-only poll still reports a writer this worker serves, without asking for its zero-budget step", async () => {
  const step = {
    ...Workflow.STEP_DEFAULTS,
    endStates: ["done"],
    run: function* () {
      return Workflow.outcome("done");
    },
  } as const;
  const review = (name: string) =>
    Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      ...drafting,
      name,
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (steps) => ({ write: steps.agent({ ...step, modelGroup: "drafting" }), check: steps.code(step) }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { step: "check" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
      ],
    });
  const workflow = review("review");
  const stopped = review("stopped");
  const check = { workflow: workflow.name, step: "check" };
  const requests: TakeInput[] = [];
  const readings: string[] = [];
  const windows = [{ window: "Weekly", remainingPercent: 63 }];
  const offer = { resource: "primary", model: "writer", connector: "Writer", available: true, plan: "Pro", windows };
  class Idle extends QuietOrganization {
    override *budgets() {
      return Option.some([
        { workflow: workflow.name, budgets: { agents: 0, cpu: 1 } },
        { workflow: stopped.name, budgets: { agents: 0, cpu: 0 } },
      ]);
    }
    override *takeNext(input: TakeInput) {
      requests.push(input);
      return Option.none<TakenStep>();
    }
  }
  const poll = (maybeSteps: WorkerOptions["maybeSteps"]) =>
    Effect.runPromise(
      pipe(
        Effect.gen(() =>
          workOnce({
            ...WORKER_DEFAULTS,
            worker: "machine",
            workflows: [workflow, stopped],
            leaseMs: 60_000,
            maybeSteps,
            maybeModelOffers: Option.some(function* (served) {
              readings.push(served.name);
              return [offer];
            }),
          }),
        ),
        Effect.provideService(WorkflowPlatformClient, new Idle()),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
  expect(await poll(Option.none())).toEqual({ _tag: "Idle" });
  expect(requests).toEqual([{ worker: "machine", leaseMs: 60_000, steps: [check], modelGroups: true, modelOffers: [{ ...offer, workflow: workflow.name }] }]);
  expect(await poll(Option.some([check]))).toEqual({ _tag: "Idle" });
  expect(nth(requests, 1)).toEqual({ worker: "machine", leaseMs: 60_000, steps: [check] });
  expect(readings).toEqual([workflow.name]);
});

describe("what a step may use", () => {
  /** A step that asks for the agent runner; whether it declared it decides whether it compiles and whether it gets it. */
  const asksForAgents = function* () {
    const agents = yield* AgentRunner;
    yield* agents.run({ ...RUN_DEFAULTS, prompt: "hello", files: [] });
    return Workflow.outcome("done");
  };
  const asksForNothing = function* () {
    return Workflow.outcome("done");
  };
  const agentRunner = {
    maybeForResource: Option.none(),
    *run() {
      return yield* Effect.fail(new AgentRunFailed({ cause: "no agents in this test" }));
    },
  };

  test("a step's services and its group's models are in the graph", () => {
    const declared = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "declared",
      ...drafting,
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 1, cpu: 1 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        think: step.agent({
          ...Workflow.STEP_DEFAULTS,
          modelGroup: "drafting",
          endStates: ["done"],
          access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
          run: asksForAgents,
        }),
        guess: step.agent({ ...Workflow.STEP_DEFAULTS, modelGroup: "drafting", endStates: ["done"], run: asksForNothing }),
        write: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], access: { ...Workflow.NO_ACCESS, services: [FileStore] }, run: asksForNothing }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "think" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "think", endState: "done" }, to: { step: "guess" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "guess", endState: "done" }, to: { step: "write" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
      ],
    });
    expect(declared.graph.steps).toEqual([
      { id: "think", kind: "agent", modelGroup: "drafting", endStates: ["done"], access: { services: ["AgentRunner"], resources: ["primary"] } },
      { id: "guess", kind: "agent", modelGroup: "drafting", endStates: ["done"], access: { services: [], resources: ["primary"] } },
      { id: "write", kind: "code", endStates: ["done"], access: { services: ["FileStore"] } },
    ]);
  });

  test("a step that only writes a workflow's tasks can read them too", async () => {
    const found: FoundTask[] = [{ taskId: "task-7", workflow: "counted", fields: { n: 7 }, files: [], notes: [], at: { step: "count" } }];
    const asked: FindTasksInput[] = [];
    const platform = new (class extends FakePlatform {
      override *findTasks(input: FindTasksInput): Effect.fn.Return<ReadonlyArray<FoundTask>> {
        asked.push(input);
        return found;
      }
    })({ complete: true, fail: true });
    const reading = Workflow.stepsOf(TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) })).code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, tasks: { read: [], write: ["counted"] } },
      run: function* () {
        const tasks = yield* Tasks;
        const read = yield* tasks.find({ ...FIND_DEFAULTS, limit: 3 });
        return pipe(Workflow.outcome("done"), Workflow.withNote(`read ${read.length}`));
      },
    });
    const writing = { ...counted, runnableSteps: Record.map(counted.runnableSteps, (step) => ({ ...step, access: reading.access, run: reading.run })) };
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [writing], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(platform.calls).toEqual(["complete"]);
    expect(asked).toEqual([{ workflow: "counted", run: "run-1", in: "counted", limit: 3 }]);
  });

  test("a worker given a step whose service it lacks refuses to start, naming the step and the service", async () => {
    const thinking = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "thinking",
      ...drafting,
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 1, cpu: 0 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        think: step.agent({
          ...Workflow.STEP_DEFAULTS,
          modelGroup: "drafting",
          endStates: ["done"],
          access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
          run: asksForAgents,
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "think" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "think", endState: "done" }, to: { end: "done" } },
      ],
    });
    const platform = new FakePlatform({ complete: true, fail: true });
    const found = Option.getOrThrow(findWorkflow({ exports: { thinking }, workflow: "thinking" }));
    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [found], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(String(exit)).toContain("this worker cannot run step think of thinking: the step uses AgentRunner, which the worker was not given");
    expect(platform.calls).toEqual([]);
  });

  test("a run gets only the services its step lists, though the worker holds more", async () => {
    // Written by hand, without the builder that checks a run against its access: the step lists nothing but asks for
    // the agent runner, which the worker holds.
    const handWritten = { ...counted, runnableSteps: Record.map(counted.runnableSteps, (step) => ({ ...step, run: asksForAgents })) };
    const platform = new FakePlatform({ complete: true, fail: true });
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [handWritten], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
        Effect.provideService(AgentRunner, agentRunner),
      ),
    );
    expect(platform.calls).toEqual(["fail"]);
    expect(nth(platform.failures, 0)).toContain("AgentRunner");
    expect(platform.failures.join()).not.toContain("no agents in this test");
  });
});

describe("timer turns", () => {
  const ticking = (fields: TaskSchema.TaskSchema<TaskSchema.FieldsSchema>) =>
    Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "ticking",
      task: fields,
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      events: { tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1000 } },
      steps: (step) => ({
        count: step.code({
          ...Workflow.STEP_DEFAULTS,
          endStates: ["done"],
          run: function* () {
            return Workflow.outcome("done");
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "tick" }, to: { step: "count" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
      ],
    });

  test("a timer's turn task is what the task schema decodes from {}", () => {
    const withDefaults = ticking(TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }) }));
    expect(withDefaults.graph.events).toEqual([{ id: "tick", kind: "timer", everyMs: 1000, fields: { n: 0 } }]);
    expect(problemsOf(withDefaults.graph)).toEqual([]);
  });

  test("a timer workflow whose task schema has a field with no default is refused, saying so", () => {
    const withoutDefaults = ticking(TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }));
    expect(problemsOf(withoutDefaults.graph).join("\n")).toContain(
      "timer event tick cannot start a turn: its task schema cannot make a task from {}, so some field has no default",
    );
  });

  /** A workflow whose items arrive by a task event with a required `item`, and whose timer names its turn's `item`. */
  const itemsAndTicks = (turnFields: Workflow.TurnFields<never>) => {
    const Item: TaskSchema.TaskSchema<Schema.Codec<Readonly<Record<string, unknown>>>> = TaskSchema.make({
      fields: Schema.Struct({ item: Schema.String, n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }),
    });
    return {
      Item,
      workflow: Workflow.make({
        ...Workflow.WORKFLOW_DEFAULTS,
        name: "itemsAndTicks",
        task: Item,
        endStates: ["done"],
        budgets: { agents: 0, cpu: 1 },
        events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" }, tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1000, turnFields } },
        steps: (step) => ({
          count: step.code({
            ...Workflow.STEP_DEFAULTS,
            endStates: ["done"],
            run: function* () {
              return Workflow.outcome("done");
            },
          }),
        }),
        lines: [
          { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
          { ...Workflow.LINE_DEFAULTS, from: { event: "tick" }, to: { step: "count" } },
          { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
        ],
      }),
    };
  };

  test("a workflow's description goes into its graph, and a workflow with none has no description key, so its version stays", () => {
    const Count = TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }) });
    const described = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "ticking",
      task: Count,
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      maybeDescription: Option.some("Counts once a second."),
      events: { tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1000 } },
      steps: (step) => ({
        count: step.code({
          ...Workflow.STEP_DEFAULTS,
          endStates: ["done"],
          run: function* () {
            return Workflow.outcome("done");
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "tick" }, to: { step: "count" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
      ],
    });
    expect(Option.fromUndefinedOr(described.graph.description)).toEqual(Option.some("Counts once a second."));
    expect(problemsOf(described.graph)).toEqual([]);
    expect("description" in ticking(Count).graph).toBe(false);
  });

  test("a timer names its turn task's fields, so the task schema keeps refusing an item without its required field", () => {
    const { Item, workflow } = itemsAndTicks(Workflow.turnWith({ item: "turn" }));
    expect(workflow.graph.events).toEqual([
      { id: "arrive", kind: "task" },
      { id: "tick", kind: "timer", everyMs: 1000, fields: { item: "turn", n: 0 } },
    ]);
    expect(problemsOf(workflow.graph)).toEqual([]);
    expect(() => Schema.decodeUnknownSync(Item.fields)({})).toThrow();
  });

  test.each([
    { name: "leaves out a field with no default", turnFields: Workflow.turnWith({ n: 1 }), problem: "Missing key" },
    { name: "names a field the task schema doesn't have", turnFields: Workflow.turnWith({ item: "turn", itme: "typo" }), problem: "itme" },
  ])("a timer whose named turn fields $name is refused, saying so", ({ turnFields, problem }) => {
    const problems = problemsOf(itemsAndTicks(turnFields).workflow.graph).join("\n");
    expect(problems).toContain("timer event tick cannot start a turn: its task schema cannot make a task from the fields the timer names");
    expect(problems).toContain(problem);
  });
});

describe("a heartbeat the platform fails once", () => {
  const slow = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          yield* Effect.sleep("1200 millis");
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });

  test("is tried again, and the run goes on to complete", async () => {
    const platform = new FakePlatform({ complete: true, fail: true });
    platform.heartbeatsFailing = 2;
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [slow], leaseMs: 300 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "completed" });
    expect(platform.calls).toEqual(["complete"]);
    expect(platform.heartbeats).toBeGreaterThan(2);
  });
});

describe("heartbeats in their own thread", () => {
  const holding = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        // Holds the worker's thread for four leases, as decomp's synchronous database scans held it (2026-11-29).
        run: function* () {
          const until = Date.now() + 1_200;
          for (let now = Date.now(); now < until; now = Date.now());
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });

  /** A fake platform whose heartbeats go to a deployment, so the worker sends them from the heartbeat thread. */
  class Deployed extends FakePlatform {
    constructor(private readonly url: string) {
      super({ complete: true, fail: true });
    }
    override heartbeatTarget() {
      return Option.some({ url: this.url, heartbeat: "workforce:heartbeat" });
    }
  }

  test("a step holding the worker's thread past its lease keeps the lease: heartbeats arrive meanwhile", async () => {
    const deployment = new Worker(new URL("./fake-deployment-thread.ts", import.meta.url).href);
    const message = () => new Promise<unknown>((resolve) => (deployment.onmessage = (event: MessageEvent<unknown>) => resolve(event.data)));
    const { url } = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(await message());
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [holding], leaseMs: 300 })),
        Effect.provideService(WorkflowPlatformClient, new Deployed(url)),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    const times = message();
    deployment.postMessage("times");
    const Times = Schema.Struct({ arrived: Schema.Array(Schema.Struct({ path: Schema.String, at: Schema.Number })) });
    const beats = Schema.decodeUnknownSync(Times)(await times)
      .arrived.filter((a) => a.path === "workforce:heartbeat")
      .map((a) => a.at);
    deployment.terminate();
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "completed" });
    // While the step held the thread for 1.2 s, a heartbeat came every third of the 300 ms lease: never a gap the lease
    // didn't cover.
    expect(beats.length).toBeGreaterThanOrEqual(8);
    const gaps = beats.slice(1).map((at, i) => at - nth(beats, i));
    expect(Math.max(...gaps)).toBeLessThan(300);
  });
});

describe("a task withdrawn while its step runs", () => {
  const finished: Array<string> = [];
  /** Counted, with a step that takes 1.2 s and says when it got to its end. */
  const sleeping = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          yield* Effect.sleep("1200 millis");
          finished.push("count");
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });
  const stopped = "its task was withdrawn to retracted while the step ran, so the worker stopped the step";
  const workOn = (platform: FakePlatform) =>
    Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [sleeping], leaseMs: 300 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );

  test("a heartbeat that says so stops the step, and the run is reported as withdrawn, never completed", async () => {
    finished.length = 0;
    const platform = new FakePlatform({ complete: true, fail: true });
    platform.maybeWithdrawnFromHeartbeat = Option.some(2);
    const result = await workOn(platform);
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "withdrawn" });
    // Its run is failed with why, so the organization ends the task at the withdrawal: no try of an outside service.
    expect(platform.calls).toEqual(["fail"]);
    expect(platform.failures).toEqual([stopped]);
    expect(platform.outsides).toEqual([Option.none()]);
    // The step was stopped at the second heartbeat, a third of the 300 ms lease apart, long before its 1.2 s were up.
    expect(platform.heartbeats).toBe(2);
    expect(finished).toEqual([]);
  });

  test("a complete that says so is logged as withdrawn, not completed", async () => {
    const platform = new FakePlatform({ complete: true, fail: true });
    platform.completeFindsWithdrawn = true;
    expect(await workWith(platform)).toEqual({ _tag: "Ran", taken, outcome: "withdrawn" });
    expect(platform.calls).toEqual(["complete"]);
  });

  test("a heartbeat from the heartbeat thread that says so stops the step too", async () => {
    finished.length = 0;
    const deployment = new Worker(new URL("./fake-deployment-thread.ts", import.meta.url).href);
    const message = () => new Promise<unknown>((resolve) => (deployment.onmessage = (event: MessageEvent<unknown>) => resolve(event.data)));
    const { url } = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(await message());
    deployment.postMessage("withdraw");
    class Deployed extends FakePlatform {
      override heartbeatTarget() {
        return Option.some({ url, heartbeat: "workforce:heartbeat" });
      }
    }
    const platform = new Deployed({ complete: true, fail: true });
    const result = await workOn(platform);
    deployment.terminate();
    expect(result).toEqual({ _tag: "Ran", taken, outcome: "withdrawn" });
    expect(platform.calls).toEqual(["fail"]);
    expect(platform.failures).toEqual([stopped]);
    expect(finished).toEqual([]);
  });
});

describe("a step's bound resources", () => {
  const bound = { connection: "connection-1", provider: "git-host", type: "repository", instance: "jive-sh/docs" };
  const given: Array<unknown> = [];
  const reading = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { source: { provider: "git-host", type: "repository" } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, resources: ["source"] },
        run: function* (input) {
          given.push(input.resources);
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });
  const runWith = (handsOut: TakenStep) => {
    const platform = new FakePlatform({ complete: true, fail: true });
    platform.handsOut = handsOut;
    return Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [reading], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
  };

  test("reach its run as take gave them, and a take with none gives it none", async () => {
    expect(await runWith(takenFrom({ ...handedOut, resources: { source: bound } }))).toMatchObject({ outcome: "completed" });
    expect(await runWith(taken)).toMatchObject({ outcome: "completed" });
    expect(given).toEqual([{ source: bound }, {}]);
  });
});

describe("a worker narrowed to some steps", () => {
  const asksForAgents = function* () {
    const agents = yield* AgentRunner;
    yield* agents.run({ ...RUN_DEFAULTS, prompt: "hello", files: [] });
    return Workflow.outcome("done");
  };
  const split = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    ...drafting,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 1, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
      think: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "drafting",
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
        run: asksForAgents,
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { step: "think" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "think", endState: "done" }, to: { end: "done" } },
    ],
  });
  const workOn = (steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>) => {
    const platform = new FakePlatform({ complete: true, fail: true });
    // As a machine finds it: the compiler can't say that the worker holds no agent runner, which the step `think` lists.
    const workflow = Option.getOrThrow(findWorkflow({ exports: { split }, workflow: "counted" }));
    return Effect.runPromiseExit(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [workflow], maybeSteps: Option.some(steps), leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
  };

  test("starts without a service that only a step it never takes lists", async () => {
    const exit = await workOn([{ workflow: "counted", step: "count" }]);
    expect(exit._tag).toBe("Success");
  });

  test("refuses to start without a service that one of its own steps lists", async () => {
    const exit = await workOn([{ workflow: "counted", step: "think" }]);
    expect(String(exit)).toContain("this worker cannot run step think of counted: the step uses AgentRunner, which the worker was not given");
  });
});

describe("a step's resource calls", () => {
  /** A platform whose organization answers each resource call with what it was asked, recording it. */
  class ResourcePlatform extends FakePlatform {
    readonly resourceCallsMade: Array<unknown> = [];
    override resourceCalls() {
      const made = this.resourceCallsMade;
      const calls: IResourceCalls = {
        *call(input) {
          made.push(input);
          return { status: "found", resource: { id: input.args["id"] } };
        },
      };
      return Option.some(calls);
    }
  }
  const answers: Array<unknown> = [];
  const calling = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { source: { provider: "git-host", type: "repository", permissions: ["read"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [Resources], resources: ["source"] },
        run: function* () {
          const resources = yield* Resources;
          answers.push(yield* resources.call({ resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } }));
          const undeclared = yield* Effect.result(Effect.gen(() => resources.call({ resource: "other", module: "repositories", function: "get", args: {} })));
          answers.push(undeclared._tag === "Failure" ? undeclared.failure.message : "answered");
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });

  test("go to the organization as the run's, for the resources its access lists only", async () => {
    const platform = new ResourcePlatform({ complete: true, fail: true });
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [calling], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(result).toMatchObject({ outcome: "completed" });
    expect(platform.resourceCallsMade).toEqual([{ run: "run-1", resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } }]);
    expect(answers).toEqual([
      { status: "found", resource: { id: "jive-sh/docs" } },
      "the call repositories.get on resource other was refused (OutsideStepAccess): step count does not list the resource other in its access",
    ]);
  });

  test("a worker whose organization has no resource call refuses to start a step that makes them", async () => {
    const platform = new FakePlatform({ complete: true, fail: true });
    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [calling], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(String(exit)).toContain("this worker cannot run step count of counted: the step uses Resources, which the worker was not given");
    expect(platform.calls).toEqual([]);
  });
});

describe("a step using prioritized inference resources", () => {
  const declaration = generation;
  const modelChoice = { resource: "secondary", model: "writer", connector: "Backup" };
  const workflow = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 1, cpu: 0 },
    resources: { primary: declaration, secondary: declaration, classify: { provider: "classifier", type: "classifier", permissions: ["classify"] } },
    modelGroups: {
      drafting: {
        kind: "agent",
        choices: [
          { resource: "primary", model: "writer" },
          { resource: "secondary", model: "writer" },
        ],
      },
      checking: { kind: "decision", choices: [{ resource: "classify", model: "jev" }] },
    },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "drafting",
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner], resources: ["primary", "classify", "secondary"] },
        run: function* () {
          const runner = yield* AgentRunner;
          for (const prompt of ["draft", "revise"]) yield* runner.run({ ...RUN_DEFAULTS, prompt, files: [] });
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });
  const binding = { ...declaration, connection: "installation-2", instance: "resource-2" };

  const execute = async (selection: object, maybeModelOffers: WorkerOptions["maybeModelOffers"] = Option.none()) => {
    const calls: unknown[] = [];
    const local: string[] = [];
    class Connected extends FakePlatform {
      override resourceCalls() {
        const api: IResourceCalls = {
          *call(input) {
            calls.push(input);
            return {};
          },
        };
        return Option.some(api);
      }
    }
    const platform = new Connected({ complete: true, fail: true });
    platform.handsOut = takenFrom({ ...handedOut, resources: { secondary: binding }, ...selection });
    const runner: IAgentRunner = {
      *run() {
        throw new Error("ambient runner called");
      },
      maybeForResource: Option.some((selected) => ({
        maybeForResource: Option.none(),
        *run(input) {
          const generate = Effect.gen(() =>
            selected.resources.call({
              resource: selected.resource,
              module: "inference",
              function: "generate",
              args: { id: selected.binding.instance, prompt: input.prompt, model: "adapter-default" },
            }),
          );
          if (selected.binding.connection === "worker") {
            const attempt = yield* Effect.result(generate);
            if (attempt._tag === "Failure") local.push(`${selected.resource}/${Option.getOrElse(selected.maybeModel, () => "no model")}`);
          } else {
            yield* Effect.mapError(generate, (cause) => new AgentRunFailed({ cause }));
          }
          return {
            maybeUsage: Option.none(),
            output: "reply",
            agent: "test",
            transcript: { name: "log", ref: "ref" },
            stoppedAtTurnLimit: false,
            spend: noSpend,
          };
        },
      })),
    };
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [workflow], leaseMs: 60_000, maybeModelOffers })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
        Effect.provideService(AgentRunner, runner),
      ),
    );
    return { calls, platform, local };
  };

  test("every inference request in a run uses the selected installed resource", async () => {
    const { calls, platform } = await execute({ modelChoice });
    expect(platform.calls).toEqual(["complete"]);
    expect(Option.fromUndefinedOr(nth(platform.requests, 0).modelGroups)).toEqual(Option.some(true));
    expect(calls).toEqual(
      ["draft", "revise"].map((prompt) => ({
        run: taken.run,
        resource: "secondary",
        module: "inference",
        function: "generate",
        args: { id: binding.instance, prompt, model: "writer" },
      })),
    );
  });

  test("missing, unbound and classification selections refuse the step before its code runs", async () => {
    for (const selection of [
      {},
      { modelResource: "secondary" },
      { modelChoice, modelResource: "primary" },
      { modelChoice: { ...modelChoice, resource: "primary" } },
      { modelChoice: { ...modelChoice, model: "unknown" } },
      { modelChoice: { ...modelChoice, resource: "classify" } },
      { modelChoice: { ...modelChoice, resource: "undeclared" } },
      { modelChoice, resources: { secondary: { ...binding, type: "classifier" } } },
      { modelChoice, resources: { secondary: { ...binding, connection: "worker", instance: "writer" } } },
    ]) {
      const { calls, platform } = await execute(selection);
      expect(calls).toEqual([]);
      expect(platform.failures).toHaveLength(1);
      expect(nth(platform.failures, 0)).toContain("bound inference resource");
    }
  });

  test("a device must offer both its selected writer and its additional classifier, and neither gives a remote grant", async () => {
    const resources = {
      secondary: { ...binding, connection: "worker", instance: "writer" },
      classify: { provider: "classifier", type: "classifier", connection: "worker", instance: "jev" },
    };
    const exhausted = {
      ...modelChoice,
      resource: "primary",
      connector: "First",
      available: false,
      plan: "Claude Max",
      windows: [
        { window: "week", remainingPercent: 0, resetsAt: 1_800_000_000_000 },
        { window: "5-hour", remainingPercent: 40 },
      ],
    };
    const available = { ...modelChoice, available: true };
    const classify = { resource: "classify", connector: "Reviewer", model: "jev", available: true };
    const { platform, local, calls } = await execute(
      { modelChoice, resources },
      Option.some(function* () {
        return [
          { ...exhausted, privatePath: "/private/account" },
          { ...available, plan: "person@example.org" },
          classify,
          { ...available, resource: "another" },
          { ...available, connector: "/private/account" },
        ];
      }),
    );
    expect(Option.fromUndefinedOr(nth(platform.requests, 0).modelOffers)).toEqual(
      Option.some([exhausted, available, classify].map((offer) => ({ ...offer, workflow: "counted" }))),
    );
    expect(platform.calls).toEqual(["complete"]);
    expect(local).toEqual(["secondary/writer", "secondary/writer"]);
    expect(calls).toEqual([]);
    for (const offers of [[available], [{ ...available, available: false }, classify], [{ ...available, connector: "Other" }, classify]]) {
      const refused = await execute(
        { modelChoice, resources },
        Option.some(function* () {
          return offers;
        }),
      );
      expect(refused.platform.calls).toEqual(["fail"]);
      expect(refused.local).toEqual([]);
      expect(refused.calls).toEqual([]);
    }
  });
});

test("a decision can invoke only the chosen classifier, and a different bound model stops it before execution", async () => {
  const calls: unknown[] = [];
  const seen: unknown[] = [];
  const classifier = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;
  const workflow = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: taken.workflow,
    task: counted.task,
    budgets: { agents: 0, cpu: 1 },
    endStates: ["done"],
    resources: { main: classifier, spare: classifier },
    modelGroups: {
      checking: {
        kind: "decision",
        choices: [
          { resource: "main", model: "jev" },
          { resource: "spare", model: "jev" },
        ],
      },
    },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.decision({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "checking",
        activity: { ...Workflow.ACTIVITY_DEFAULTS, title: "Check", description: "Review the result" },
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [Resources] },
        run: function* (input) {
          const api = yield* Resources;
          const chosen = Option.getOrThrow(input.maybeModelChoice);
          seen.push({ choice: chosen, bindings: Object.keys(input.resources) });
          const classify = (resource: string) => Effect.gen(() => api.call({ resource, module: "classifiers", function: "classify", args: {} }));
          yield* Effect.result(classify("main"));
          yield* classify(chosen.resource);
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });
  class Connected extends FakePlatform {
    override resourceCalls() {
      return Option.some<IResourceCalls>({
        *call(input) {
          calls.push(input);
          return {};
        },
      });
    }
  }
  const choice = { resource: "spare", model: "jev", connector: "Reviewer" };
  for (const instance of ["different", "jev"]) {
    const platform = new Connected({ complete: true, fail: true });
    platform.handsOut = takenFrom({
      ...handedOut,
      modelChoice: choice,
      resources: {
        main: { ...classifier, connection: "one", instance: "jev" },
        spare: { ...classifier, connection: "two", instance },
      },
    });
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [workflow], leaseMs: 60_000 })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
      ),
    );
    expect(Option.fromUndefinedOr(nth(platform.requests, 0).modelGroups)).toEqual(Option.some(true));
    expect(platform.calls).toEqual([instance === "jev" ? "complete" : "fail"]);
  }
  expect(seen).toEqual([{ choice, bindings: ["spare"] }]);
  expect(calls).toEqual([{ run: taken.run, resource: "spare", module: "classifiers", function: "classify", args: {} }]);
});

describe("a writer of the worker's machine beside the organization's classifier", () => {
  /** A platform whose organization answers each resource call, recording it. */
  class ClassifyingPlatform extends FakePlatform {
    readonly resourceCallsMade: Array<unknown> = [];
    override resourceCalls() {
      const made = this.resourceCallsMade;
      const calls: IResourceCalls = {
        *call(input) {
          made.push(input);
          return { labels: ["ready"] };
        },
      };
      return Option.some(calls);
    }
  }
  const classifier = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;
  const judged: Array<unknown> = [];
  const workflow = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "counted",
    task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
    endStates: ["done"],
    budgets: { agents: 1, cpu: 0 },
    resources: { writer: generation, jev: classifier },
    modelGroups: {
      drafting: { kind: "agent", choices: [{ resource: "writer", model: "opus" }] },
      checking: { kind: "decision", choices: [{ resource: "jev", model: "jev-latest" }] },
    },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      count: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "drafting",
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner, Resources], resources: ["writer", "jev"] },
        run: function* () {
          const runner = yield* AgentRunner;
          yield* runner.run({ ...RUN_DEFAULTS, prompt: "draft", files: [] });
          const resources = yield* Resources;
          judged.push(yield* resources.call({ resource: "jev", module: "classifiers", function: "classify", args: { state: { text: "draft" } } }));
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
    ],
  });
  const modelChoice = { resource: "writer", model: "opus", connector: "Laptop" };
  const WRITER = { provider: "agentic", type: "generative-inference", connection: "worker", instance: "opus" };
  const JEV = { provider: "classifier", type: "classifier", connection: "models:a1", instance: "jev-latest" };
  const maybeOffers: WorkerOptions["maybeModelOffers"] = Option.some(function* () {
    return [{ ...modelChoice, available: true }];
  });

  const execute = async (resources: object) => {
    judged.length = 0;
    const drafts: Array<string> = [];
    const platform = new ClassifyingPlatform({ complete: true, fail: true });
    platform.handsOut = takenFrom({ ...handedOut, modelChoice, resources });
    const runner: IAgentRunner = {
      *run() {
        throw new Error("ambient runner called");
      },
      maybeForResource: Option.some((selected) => ({
        maybeForResource: Option.none(),
        *run(input) {
          drafts.push(`${selected.binding.connection}/${selected.binding.instance}: ${input.prompt}`);
          return {
            maybeUsage: Option.none(),
            output: "reply",
            agent: "test",
            transcript: { name: "log", ref: "ref" },
            stoppedAtTurnLimit: false,
            spend: noSpend,
          };
        },
      })),
    };
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [workflow], leaseMs: 60_000, maybeModelOffers: maybeOffers })),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provideService(FileStore, new UnusedFileStore()),
        Effect.provideService(AgentRunner, runner),
      ),
    );
    return { platform, drafts };
  };

  test("runs, writing on the machine and classifying through the organization, as the run's, with what the step asked", async () => {
    const { platform, drafts } = await execute({ writer: WRITER, jev: JEV });
    expect(platform.calls).toEqual(["complete"]);
    expect(drafts).toEqual(["worker/opus: draft"]);
    expect(platform.resourceCallsMade).toEqual([
      { run: taken.run, resource: "jev", module: "classifiers", function: "classify", args: { state: { text: "draft" } } },
    ]);
    expect(judged).toEqual([{ labels: ["ready"] }]);
  });

  test.each([
    { name: "bound to nothing", resources: { writer: WRITER } },
    { name: "bound to this machine, which doesn't offer it", resources: { writer: WRITER, jev: { ...JEV, connection: "worker" } } },
    { name: "bound as another type", resources: { writer: WRITER, jev: { ...JEV, type: "generative-inference" } } },
  ])("refuses the run before its code runs when the classifier is $name", async ({ resources }) => {
    const { platform, drafts } = await execute(resources);
    expect(platform.calls).toEqual(["fail"]);
    expect(nth(platform.failures, 0)).toContain("bound inference resource");
    expect(drafts).toEqual([]);
    expect(platform.resourceCallsMade).toEqual([]);
  });
});
