/** What a worker refuses beyond the choices of test/wire: a runner it can't bind, tasks a step didn't declare, and another machine's steps. */
import { expect, test } from "bun:test";
import { Effect, Option, pipe, Record, Schema } from "effect";
import { AgentRunFailed, AgentRunner, type IAgentRunner, RUN_DEFAULTS } from "../../src/definition/agent-runner";
import { FileStore, FileStoreError, type IFileStore } from "../../src/definition/file-store";
import { Resources } from "../../src/definition/resources";
import * as TaskSchema from "../../src/definition/task-schema";
import { FIND_DEFAULTS, Tasks } from "../../src/definition/tasks";
import * as Workflow from "../../src/definition/workflow";
import { computeStepsOf } from "../../worker/compute-worker";
import { QuietOrganization, takenFrom } from "./fakes";
import { type IResourceCalls, type IWorkflowPlatformClient, WorkflowPlatformClient } from "../../worker/platform-client";
import { workOnce, type WorkResult, WORKER_DEFAULTS } from "../../worker/worker";

const task = TaskSchema.make({ fields: Schema.Struct({}) });
const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
const classification = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;
const done = Workflow.outcome("done");

/** An organization that hands out one step and says what the worker reported of it. */
class HandingOrganization extends QuietOrganization {
  readonly failures: Array<string> = [];
  constructor(private readonly taken: object) {
    super();
  }
  override *takeNext() {
    return yield* Effect.succeedSome(takenFrom(this.taken));
  }
  override *complete() {
    yield* Effect.sync(() => this.failures.push("completed"));
    return Option.none();
  }
  override *fail({ error }: { readonly error: string }) {
    yield* Effect.sync(() => this.failures.push(error));
  }
  override resourceCalls() {
    return Option.some<IResourceCalls>({
      *call() {
        return yield* Effect.succeed("answered");
      },
    });
  }
}
const handing = (taken: object) => {
  const client = new HandingOrganization(taken);
  return { client, failures: client.failures };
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
  maybeForResource: Option.none(),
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
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "writing",
    task,
    endStates: ["done"],
    budgets: { agents: 1, cpu: 0 },
    resources: { main: generation },
    modelGroups: { writers: { kind: "agent", choices: [{ resource: "main", model: "m" }] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      write: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "writers",
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
        run: function* () {
          yield* (yield* AgentRunner).run({ ...RUN_DEFAULTS, prompt: "p", files: [] });
          return done;
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
    ],
  });
  const { client, failures } = handing({ run: "r", workflow: "writing", step: "write", task: { id: "t", fields: {}, files: [], notes: [] } });
  expect(await work(client, () => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [writing], leaseMs: 60_000 }))).toContain(
    "the step uses a connector-backed AgentRunner, which the worker was not given",
  );
  expect(failures).toEqual([]);
});

test("a decision that also lists the agent runner is refused, since the runner can't be held to the chosen classifier", async () => {
  const deciding = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "deciding",
    task,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    resources: { judge: classification },
    modelGroups: { judges: { kind: "decision", choices: [{ resource: "judge", model: "m" }] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      decide: step.decision({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "judges",
        activity: { ...Workflow.ACTIVITY_DEFAULTS, title: "Decide", description: "Decides" },
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner, Resources] },
        run: function* () {
          return yield* Effect.succeed(done);
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "decide" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "decide", endState: "done" }, to: { end: "done" } },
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
  await work(client, () => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [deciding], leaseMs: 60_000 }));
  expect(failures).toEqual(["the organization and worker do not agree on a bound inference resource for this step"]);
});

const machine = { image: "i", command: ["c"], cpus: 1, memoryGib: 1, timeoutSeconds: 1, network: { kind: "none" }, filesystems: [] } as const;
const onMachines = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "onMachines",
  task,
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    shared: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      run: function* () {
        return yield* Effect.succeed(done);
      },
    }),
    own: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      maybeMachine: Option.some(machine),
      run: function* () {
        return yield* Effect.succeed(done);
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "shared" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "shared", endState: "done" }, to: { step: "own" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "own", endState: "done" }, to: { end: "done" } },
  ],
});

test("a machine takes the step it was started for, and one started for none leaves the steps with a machine of their own", () => {
  const stepsOn = (resource: string, maybeStep: Option.Option<string>) => computeStepsOf({ workflow: onMachines, resource, maybeStep }).map(({ step }) => step);
  expect(stepsOn("machines", Option.none())).toEqual(["shared"]);
  expect(stepsOn("machines", Option.some("own"))).toEqual(["own"]);
  expect(stepsOn("others", Option.none())).toEqual([]);
});

test("a step that declares no tasks can't read any, though its code asks", async () => {
  // Written by hand, without the builder that checks a run against its access.
  const asking = {
    ...onMachines,
    runnableSteps: Record.map(onMachines.runnableSteps, (step) => ({
      ...step,
      run: function* () {
        yield* (yield* Tasks).find({ ...FIND_DEFAULTS, limit: 1 });
        return done;
      },
    })),
  };
  const { client, failures } = handing({ run: "r", workflow: "onMachines", step: "shared", task: { id: "t", fields: {}, files: [], notes: [] } });
  await work(client, () => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [asking], leaseMs: 60_000 }));
  expect(failures).toHaveLength(1);
  expect(failures.join()).toContain("Tasks");
});
