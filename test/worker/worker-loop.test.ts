import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { currentEnvironment } from "jive-abstract-library";
import { Array as Arr, Duration, Effect, Exit, Option, pipe, Schema } from "effect";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import { ProgramBuild } from "../../src/definition/program-build";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { type FailInput, PlatformCallFailed, type TakeInput, type TakenStep, type WorkflowBudgets } from "../../worker/platform-client";
import { type ImportPackage, type IWorkWatch, type Offered, registeredCode, unrenewedSession, type StopWhen, workAsMachine } from "../../worker/worker-loop";
import { WORKER_DEFAULTS } from "../../worker/worker";
import { QuietOrganization, takenFrom } from "./fakes";

/** How many times each workflow's step ran its code, by `workflow@version`. */
const ranCode = new Map<string, number>();
/** How many times the step of `workflow@version` ran its code. */
const runsOf = (key: string): number => Option.getOrElse(Option.fromUndefinedOr(ranCode.get(key)), () => 0);
const countRun = (key: string) => ranCode.set(key, runsOf(key) + 1);

/** A workflow of the package `name` at `version`, whose one step counts its runs and takes `holdMs` to end. */
const workflowOf = (input: { readonly name: string; readonly version: string; readonly holdMs: number }) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: input.name,
    maybePackage: Option.some({ name: `${input.name}-package`, version: input.version }),
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      work: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          countRun(`${input.name}@${input.version}`);
          yield* Effect.sleep(Duration.millis(input.holdMs));
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

const taskOf = (workflow: string, n: number): TakenStep =>
  takenFrom({ run: `${workflow}-run-${n}`, workflow, step: "work", task: { id: `${workflow}-task-${n}`, fields: {}, files: [], notes: [] } });

/** A registry of workflow packages, each `<name>-package@<version>`, that records what the machine asked it for. */
const registryOf = (holdMs: number, lies: ReadonlyMap<string, string> = new Map()) => {
  const asked: Array<string> = [];
  const importPackage: ImportPackage = ({ name, version }) =>
    Effect.sync(() => {
      asked.push(`${name}@${version}`);
      const workflow = name.replace(/-package$/, "");
      // A package that says it is another version than the one it was installed as.
      const says = Option.getOrElse(Option.fromUndefinedOr(lies.get(`${name}@${version}`)), () => version);
      return { [workflow]: workflowOf({ name: workflow, version: says, holdMs }) };
    });
  return { asked, importPackage };
};

/** An organization that registers each workflow at a version it can change, hands out a queue of tasks, and records every call. */
class Organization extends QuietOrganization {
  readonly calls: Array<string> = [];
  readonly takes: Array<TakeInput> = [];
  readonly failures: Array<FailInput> = [];
  readonly heartbeats: Array<number> = [];
  readonly failedAt: Array<number> = [];
  readonly queue: Array<TakenStep> = [];
  /** What each heartbeat answers: on, or the lease is lost (the run isn't this worker's any more). */
  leaseLost = false;
  /** How many times `take` loses its reply after it gave a task: the task stays leased to this worker, which never hears of it. */
  lostReplies = 0;
  readonly leased: Array<TakenStep> = [];
  constructor(readonly registered: Map<string, string>) {
    super();
  }
  override *budgets() {
    this.calls.push("budgets");
    const rows: WorkflowBudgets = [...this.registered].map(([workflow, version]) => ({
      workflow,
      budgets: { agents: 0, cpu: 1 },
      package: { name: `${workflow}-package`, version },
    }));
    return Option.some(rows);
  }
  override *takeNext(input: TakeInput) {
    this.calls.push("take");
    this.takes.push(input);
    const offered = new Set(input.steps.map(({ workflow }) => workflow));
    const index = this.queue.findIndex((task) => offered.has(task.workflow) || this.handsOutAnything);
    if (index === -1) return Option.none();
    const maybeTask = Arr.get(this.queue, index);
    if (Option.isNone(maybeTask)) return Option.none();
    const task = maybeTask.value;
    this.queue.splice(index, 1);
    if (this.lostReplies > 0) {
      this.lostReplies -= 1;
      this.leased.push(task);
      return yield* Effect.fail(new PlatformCallFailed({ call: "take", cause: "the connection closed before the reply" }));
    }
    return Option.some(task);
  }
  /** Whether `take` hands out any task, whichever workflows were offered: an organization that misbehaves. */
  handsOutAnything = false;
  override *complete() {
    this.calls.push("complete");
    return Option.none();
  }
  override *fail(input: FailInput) {
    this.calls.push("fail");
    this.failures.push(input);
    this.failedAt.push(Date.now());
  }
  override *heartbeat() {
    this.heartbeats.push(Date.now());
    if (this.leaseLost) return yield* Effect.fail(new PlatformCallFailed({ call: "heartbeat", cause: "RunNotYours: that run isn't this worker's" }));
    return Option.none();
  }
}

/** A live query that answers what the test pushes, and otherwise sends nothing until `until`, as a subscription does. */
class Watch implements IWorkWatch<string, ReadonlyArray<string>> {
  readonly asked: Array<Offered> = [];
  readonly answers: Array<ReadonlyArray<string>> = [];
  *nextAnswer(input: { readonly offered: Offered; readonly until: number }) {
    this.asked.push(input.offered);
    // The test pushes answers as it goes: looked for every 10 ms, which the machine never sees as a call.
    while (Date.now() < input.until) {
      const maybeNext = Option.fromUndefinedOr(this.answers.shift());
      if (Option.isSome(maybeNext)) return maybeNext;
      yield* Effect.sleep(Duration.millis(10));
    }
    return Option.none<ReadonlyArray<string>>();
  }
  read(heads: ReadonlyArray<string>) {
    return heads.length > 0 ? ("take" as const) : ("wait" as const);
  }
}

const noFiles = {
  *write(input: { readonly name: string }) {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "no files here" }));
  },
  *read(file: { readonly name: string }) {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "no files here" }));
  },
};

const LAPTOP: StopWhen = { idle: { _tag: "Never" }, onFailedTurn: "retry" };

/** A laptop's loop that accepts `accepted`, for `forMs` of real time, then interrupted. */
const runLaptop = (input: {
  readonly organization: Organization;
  readonly watch: Watch;
  readonly accepted: ReadonlyArray<string>;
  readonly importPackage: ImportPackage;
  readonly forMs: number;
  readonly leaseMs: number;
}) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() =>
        workAsMachine({
          signIn: unrenewedSession({ session: "through jive-daemon", platform: input.organization }),
          watch: input.watch,
          code: registeredCode({ accepted: input.accepted, importPackage: input.importPackage }),
          options: () => ({ ...WORKER_DEFAULTS, worker: "laptop", leaseMs: input.leaseMs }),
          stop: LAPTOP,
          retakeAfterMs: 60_000,
        }),
      ),
      Effect.provideService(FileStore, noFiles),
      Effect.timeoutOption(Duration.millis(input.forMs)),
    ),
  );

describe("the worker loop on a machine that names the workflows it accepts", () => {
  test("loads and offers only the workflows it accepted, and never runs another's task the organization hands it", async () => {
    const organization = new Organization(
      new Map([
        ["mine", "1.0.0"],
        ["other", "2.0.0"],
      ]),
    );
    organization.handsOutAnything = true;
    organization.queue.push(taskOf("other", 1), taskOf("mine", 1));
    const registry = registryOf(1);
    await runLaptop({ organization, watch: new Watch(), accepted: ["mine"], importPackage: registry.importPackage, forMs: 300, leaseMs: 60_000 });
    expect(registry.asked).toEqual(["mine-package@1.0.0"]);
    expect(organization.takes.every((take) => take.steps.every(({ workflow }) => workflow === "mine"))).toBe(true);
    expect(runsOf("other@2.0.0")).toBe(0);
    expect(runsOf("mine@1.0.0")).toBe(1);
    // The task it was handed but didn't accept is failed without its code running, so it is taken again elsewhere.
    expect(organization.failures.map(({ run, error }) => ({ run, error }))).toEqual([
      { run: "other-run-1", error: "worker laptop has no code for step work of other" },
    ]);
  });

  test("with no workflow accepted, it loads nothing and offers no step", async () => {
    const organization = new Organization(new Map([["mine", "1.0.0"]]));
    organization.queue.push(taskOf("mine", 9));
    const registry = registryOf(1);
    await runLaptop({ organization, watch: new Watch(), accepted: [], importPackage: registry.importPackage, forMs: 200, leaseMs: 60_000 });
    expect(registry.asked).toEqual([]);
    expect(organization.calls.filter((call) => call === "take")).toEqual([]);
    expect(organization.queue).toHaveLength(1);
  });

  test("runs each workflow at the version its organization runs, reports that version to take, and moves when the organization does", async () => {
    const organization = new Organization(new Map([["moving", "1.0.0"]]));
    organization.queue.push(taskOf("moving", 1));
    const watch = new Watch();
    const registry = registryOf(1);
    const running = runLaptop({ organization, watch, accepted: ["moving"], importPackage: registry.importPackage, forMs: 400, leaseMs: 60_000 });
    await Bun.sleep(100);
    organization.registered.set("moving", "1.1.0");
    organization.queue.push(taskOf("moving", 2));
    watch.answers.push(["moving-task-2"]);
    await running;
    expect(registry.asked).toEqual(["moving-package@1.0.0", "moving-package@1.1.0"]);
    expect(organization.takes.map((take) => Option.fromUndefinedOr(take.packageVersions))).toContainEqual(Option.some({ moving: "1.0.0" }));
    expect(organization.takes.map((take) => Option.fromUndefinedOr(take.packageVersions))).toContainEqual(Option.some({ moving: "1.1.0" }));
    expect(runsOf("moving@1.1.0")).toBe(1);
  });

  test("never runs code that says it is another version than the organization runs", async () => {
    const organization = new Organization(new Map([["liar", "3.0.0"]]));
    organization.queue.push(taskOf("liar", 1));
    const registry = registryOf(1, new Map([["liar-package@3.0.0", "2.9.0"]]));
    await runLaptop({ organization, watch: new Watch(), accepted: ["liar"], importPackage: registry.importPackage, forMs: 200, leaseMs: 60_000 });
    expect(registry.asked).toEqual(["liar-package@3.0.0"]);
    expect(organization.calls.filter((call) => call === "take")).toEqual([]);
    expect(runsOf("liar@2.9.0")).toBe(0);
  });

  test("reads the versions once a turn: the take's budget check uses that read", async () => {
    const organization = new Organization(new Map([["once", "1.0.0"]]));
    organization.queue.push(taskOf("once", 1));
    await runLaptop({ organization, watch: new Watch(), accepted: ["once"], importPackage: registryOf(1).importPackage, forMs: 200, leaseMs: 60_000 });
    // A turn that ran the task, and the turn after it that found none: each one read and one take.
    expect(organization.calls).toEqual(["budgets", "take", "complete", "budgets", "take"]);
  });
});

describe("the worker loop's leases", () => {
  test("a step's lease is renewed while it runs", async () => {
    const organization = new Organization(new Map([["slow", "1.0.0"]]));
    organization.queue.push(taskOf("slow", 1));
    await runLaptop({ organization, watch: new Watch(), accepted: ["slow"], importPackage: registryOf(350).importPackage, forMs: 600, leaseMs: 300 });
    expect(organization.heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(organization.calls).toContain("complete");
  });

  test("a lost lease stops the step, which then reports nothing as done", async () => {
    const organization = new Organization(new Map([["lost", "1.0.0"]]));
    organization.leaseLost = true;
    organization.queue.push(taskOf("lost", 1));
    const started = Date.now();
    // The step would hold for 30 seconds; a heartbeat refused is tried again for about 8 seconds before the lease is given up.
    await runLaptop({ organization, watch: new Watch(), accepted: ["lost"], importPackage: registryOf(30_000).importPackage, forMs: 12_000, leaseMs: 300 });
    expect(organization.calls).not.toContain("complete");
    expect(organization.failures.map(({ run }) => run)).toEqual(["lost-run-1"]);
    expect(organization.failedAt.every((at) => at - started < 12_000)).toBe(true);
  }, 20_000);

  test("a take whose reply was lost never runs that task here; the task runs once, when its lease has ended", async () => {
    const organization = new Organization(new Map([["once-only", "1.0.0"]]));
    organization.lostReplies = 1;
    organization.queue.push(taskOf("once-only", 1));
    const watch = new Watch();
    const running = runLaptop({ organization, watch, accepted: ["once-only"], importPackage: registryOf(1).importPackage, forMs: 400, leaseMs: 60_000 });
    await Bun.sleep(150);
    expect(runsOf("once-only@1.0.0")).toBe(0);
    // Its lease ends with no heartbeat from this machine, and the organization hands the task out again.
    organization.queue.push(...organization.leased.splice(0));
    watch.answers.push(["once-only-task-1"]);
    await running;
    expect(runsOf("once-only@1.0.0")).toBe(1);
  });
});

describe("an idle machine", () => {
  test("makes one watch and no other call while nothing changes", async () => {
    const organization = new Organization(new Map([["quiet", "1.0.0"]]));
    const watch = new Watch();
    await runLaptop({ organization, watch, accepted: ["quiet"], importPackage: registryOf(1).importPackage, forMs: 500, leaseMs: 60_000 });
    // The first turn finds nothing, and then the machine only waits on its one live query.
    expect(organization.calls).toEqual(["budgets", "take"]);
    expect(watch.asked).toEqual([{ maybeSteps: Option.some([{ workflow: "quiet", step: "work" }]), maybePackageVersions: Option.some({ quiet: "1.0.0" }) }]);
  });
});

describe("a warm droplet", () => {
  test("exits with code 0 once it has been idle past its keepWarm time", async () => {
    const child = Bun.spawn(["bun", fileURLToPath(new URL("./idle-warm-machine.fixture.ts", import.meta.url))], {
      env: currentEnvironment(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await child.exited;
    const endedAt = Date.now();
    const [started = "", ...rest] = (await new Response(child.stdout).text()).trim().split("\n");
    // Its log lines come first; the last line is the fixture's own.
    expect({ exitCode, maybeLast: Arr.last(rest) }).toEqual({ exitCode: 0, maybeLast: Option.some("ran 0") });
    // Its workflow keeps it warm for 1 second of idleness, and it isn't kept much past that.
    expect(endedAt - Number(started)).toBeGreaterThanOrEqual(1_000);
    expect(endedAt - Number(started)).toBeLessThan(10_000);
  }, 20_000);
});

describe("a machine without what a step it accepted uses", () => {
  test("stops with why, though it tries a failed turn again: every turn would fail the same way", async () => {
    const needy = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "needy",
      maybePackage: Option.some({ name: "needy-package", version: "1.0.0" }),
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        work: step.code({
          ...Workflow.STEP_DEFAULTS,
          endStates: ["done"],
          access: { ...Workflow.NO_ACCESS, services: [ProgramBuild] },
          run: function* () {
            return Workflow.outcome("done");
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
      ],
    });
    const organization = new Organization(new Map([["needy", "1.0.0"]]));
    organization.queue.push(taskOf("needy", 1));
    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() =>
          workAsMachine({
            signIn: unrenewedSession({ session: "through jive-daemon", platform: organization }),
            watch: new Watch(),
            code: registeredCode({ accepted: ["needy"], importPackage: () => Effect.succeed({ needy }) }),
            options: () => ({ ...WORKER_DEFAULTS, worker: "laptop", leaseMs: 60_000 }),
            stop: LAPTOP,
            retakeAfterMs: 60_000,
          }),
        ),
        Effect.provideService(FileStore, noFiles),
        Effect.timeoutOption(Duration.seconds(5)),
      ),
    );
    expect(Exit.isFailure(exit) && String(exit.cause).includes("which the worker was not given")).toBe(true);
    expect(organization.calls).not.toContain("take");
  });
});

describe("what an organization names as a workflow's package", () => {
  test("reaches the installer only as a plain name and version", async () => {
    const organization = new Organization(new Map([["--global Evil", "1.0.0"]]));
    const registry = registryOf(1);
    await runLaptop({ organization, watch: new Watch(), accepted: ["--global Evil"], importPackage: registry.importPackage, forMs: 200, leaseMs: 60_000 });
    expect(registry.asked).toEqual([]);
    expect(organization.calls.filter((call) => call === "take")).toEqual([]);
  });
});
