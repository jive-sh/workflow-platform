/** What a worker refuses beyond the choices of test/wire: a runner it can't bind, tasks a step didn't declare, and another machine's steps. */
import { expect, test } from "bun:test";
import { Effect, Option, pipe, Record, Schema } from "effect";
import { AgentRunFailed, AgentRunner, type IAgentRunner } from "../src/definition/agent-runner";
import { FileStore, FileStoreError, type IFileStore } from "../src/definition/file-store";
import { Resources } from "../src/definition/resources";
import * as TaskSchema from "../src/definition/task-schema";
import { Tasks } from "../src/definition/tasks";
import * as Workflow from "../src/definition/workflow";
import { computeStepsOf } from "./compute-worker";
import { type IWorkflowPlatformClient, type TakenStep, WorkflowPlatformClient } from "./platform-client";
import { workOnce, type WorkResult } from "./worker";

const task = TaskSchema.make({ fields: Schema.Struct({}) });
const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
const classification = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;
const done = { endState: "done" } as const;

/** An organization that hands out one step and says what the worker reported of it. */
const handing = (taken: TakenStep) => {
  const failures: Array<string> = [];
  const client: IWorkflowPlatformClient = {
    *budgets() {
      return yield* Effect.succeedNone;
    },
    *take() {
      return yield* Effect.succeed(taken);
    },
    *complete() {
      yield* Effect.sync(() => failures.push("completed"));
    },
    *fail({ error }) {
      yield* Effect.sync(() => failures.push(error));
    },
    *heartbeat() {},
    *findTasks() {
      return yield* Effect.succeed([]);
    },
    resourceCalls: () =>
      Option.some({
        *call() {
          return yield* Effect.succeed("answered");
        },
      }),
  };
  return { client, failures };
};
const noFiles: IFileStore = {
  *write({ name }) {
    return yield* Effect.fail(new FileStoreError({ file: name, cause: "unused" }));
  },
  *read({ name }) {
    return yield* Effect.fail(new FileStoreError({ file: name, cause: "unused" }));
  },
};
/** A runner that only runs on what the organization gave it, never on a resource a step selected. */
const unbound: IAgentRunner = {
  *run() {
    return yield* Effect.fail(new AgentRunFailed({ cause: "it ran unbound" }));
  },
};
const work = (client: IWorkflowPlatformClient, run: () => Effect.fn.Return<WorkResult, unknown, WorkflowPlatformClient | FileStore | AgentRunner>) =>
  Effect.runPromise(
    pipe(
      Effect.result(Effect.gen(run)),
      Effect.map(String),
      Effect.provideService(WorkflowPlatformClient, client),
      Effect.provideService(FileStore, noFiles),
      Effect.provideService(AgentRunner, unbound),
    ),
  );

test("a worker doesn't start a writer's step with a runner that can't be bound to a resource", async () => {
  const writing = Workflow.make({
    name: "writing",
    task,
    endStates: ["done"],
    budgets: { agents: 1, cpu: 0 },
    resources: { main: generation },
    modelGroups: { writers: { kind: "agent", choices: [{ resource: "main", model: "m" }] } },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      write: step.agent({
        modelGroup: "writers",
        endStates: ["done"],
        access: { services: [AgentRunner] },
        run: function* () {
          yield* (yield* AgentRunner).run({ prompt: "p", files: [] });
          return done;
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "write" } },
      { from: { step: "write", endState: "done" }, to: { end: "done" } },
    ],
  });
  const { client, failures } = handing({ run: "r", workflow: "writing", step: "write", task: { id: "t", fields: {}, files: [], notes: [] } });
  expect(await work(client, () => workOnce({ worker: "w", workflows: [writing], leaseMs: 60_000 }))).toContain(
    "the step uses a connector-backed AgentRunner, which the worker was not given",
  );
  expect(failures).toEqual([]);
});

test("a decision that also lists the agent runner is refused, since the runner can't be held to the chosen classifier", async () => {
  const deciding = Workflow.make({
    name: "deciding",
    task,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { judge: classification },
    modelGroups: { judges: { kind: "decision", choices: [{ resource: "judge", model: "m" }] } },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      decide: step.code({
        modelGroup: "judges",
        activity: { kind: "decision", title: "Decide", description: "Decides" },
        endStates: ["done"],
        access: { services: [AgentRunner, Resources] },
        run: function* () {
          return yield* Effect.succeed(done);
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "decide" } },
      { from: { step: "decide", endState: "done" }, to: { end: "done" } },
    ],
  });
  const { client, failures } = handing({
    run: "r",
    workflow: "deciding",
    step: "decide",
    task: { id: "t", fields: {}, files: [], notes: [] },
    modelChoice: { resource: "judge", model: "m", connector: "Judge" },
    resources: { judge: { provider: "classifier", type: "classifier", connection: "c", instance: "m" } },
  });
  await work(client, () => workOnce({ worker: "w", workflows: [deciding], leaseMs: 60_000 }));
  expect(failures).toEqual(["the organization and worker do not agree on a bound inference resource for this step"]);
});

const machine = { image: "i", command: ["c"], cpus: 1, memoryGib: 1, timeoutSeconds: 1, network: { kind: "none" }, filesystems: [] } as const;
const onMachines = Workflow.make({
  name: "onMachines",
  task,
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({
    shared: step.code({
      endStates: ["done"],
      access: { resources: ["machines"] },
      run: function* () {
        return yield* Effect.succeed(done);
      },
    }),
    own: step.code({
      endStates: ["done"],
      access: { resources: ["machines"] },
      machine,
      run: function* () {
        return yield* Effect.succeed(done);
      },
    }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "shared" } },
    { from: { step: "shared", endState: "done" }, to: { step: "own" } },
    { from: { step: "own", endState: "done" }, to: { end: "done" } },
  ],
});

test("a machine takes the step it was started for, and one started for none leaves the steps with a machine of their own", () => {
  const stepsOn = (more: object) => computeStepsOf({ workflow: onMachines, resource: "machines", ...more }).map(({ step }) => step);
  expect(stepsOn({})).toEqual(["shared"]);
  expect(stepsOn({ step: "own" })).toEqual(["own"]);
  expect(stepsOn({ resource: "others" })).toEqual([]);
});

test("a step that declares no tasks can't read any, though its code asks", async () => {
  // Written by hand, without the builder that checks a run against its access.
  const asking = {
    ...onMachines,
    runnableSteps: Record.map(onMachines.runnableSteps, (step) => ({
      ...step,
      run: function* () {
        yield* (yield* Tasks).find({ limit: 1 });
        return done;
      },
    })),
  };
  const { client, failures } = handing({ run: "r", workflow: "onMachines", step: "shared", task: { id: "t", fields: {}, files: [], notes: [] } });
  await work(client, () => workOnce({ worker: "w", workflows: [asking], leaseMs: 60_000 }));
  expect(failures).toHaveLength(1);
  expect(failures.join()).toContain("Tasks");
});
