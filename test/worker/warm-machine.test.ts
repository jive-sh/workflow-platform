import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Duration, Effect, Option, pipe, Schema } from "effect";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { WARM_RENEWAL_MARGIN_MS } from "../../src/compute/machine";
import type { WarmKeeping } from "../../src/graph";
import type { CompleteInput, FailInput, TakeInput, TakenStep } from "../../worker/platform-client";
import { type ISessionDeadline, SessionDeadline } from "../../worker/session-watchdog";
import { type IMachineLaunch, isSameAnswer, MachineLaunch, type MachineSession, type WaitingAnswer, workWhileWarm } from "../../worker/warm-machine";
import { WORKER_DEFAULTS } from "../../worker/worker";
import { nth } from "../present";
import { QuietOrganization, takenFrom } from "./fakes";

const warm = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "warm",
  keepWarm: { kind: "idle", seconds: 1 },
  task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 2 },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    onMachine: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      run: function* ({ fields }) {
        // A task with n of 0 or less holds the worker past any limit, as a step that hangs does.
        // Any other task takes a few milliseconds, so that two tasks never end in the same one.
        yield* Effect.sleep(fields.n <= 0 ? Duration.seconds(30) : Duration.millis(5));
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "done" }, to: { end: "done" } },
  ],
});

const task = (n: number): TakenStep =>
  takenFrom({ run: `run-${n}`, workflow: "warm", step: "onMachine", task: { id: `task-${n}`, fields: { n }, files: [], notes: [] } });

const waiting = (heads: ReadonlyArray<string>): WaitingAnswer => ({ status: "waiting", paused: false, heads, running: 0, limit: 2 });

/** One step of what the fake launcher's live query does each time it is watched: answer, or let the clock reach `until`. */
type Scripted = { readonly answer: WaitingAnswer; readonly arrives: ReadonlyArray<TakenStep> } | { readonly timeout: true };

/** What a fake launcher does besides its script: the renewals it answers, what happens during one, and how many takes it refuses first. */
interface Behaviour {
  readonly renewals: Array<Option.Option<MachineSession>>;
  readonly onRenew: (launch: FakeLaunch) => void;
  readonly refusedTakes: number;
  /** What the watch answers once its script is done: `stop`, or an answer it then keeps, as a subscription does. */
  readonly endsWith: WaitingAnswer;
}
const BEHAVIOUR: Behaviour = { renewals: [], onRenew: () => {}, refusedTakes: 0, endsWith: { status: "stop" } };

/**
 * The organization and the launcher a warm machine talks to, in one: tasks to take, the sessions each call came with, and
 * a script of what its watch answers. A watch with nothing left in the script answers `stop`, so every test ends.
 */
class FakeLaunch implements IMachineLaunch {
  readonly queue: Array<TakenStep> = [];
  readonly takes: Array<string> = [];
  readonly reported: Array<string> = [];
  readonly watches: Array<{ readonly token: string; readonly maybeSkipped: Option.Option<WaitingAnswer>; readonly until: number }> = [];
  readonly renewedFrom: Array<string> = [];
  /** How many organization clients the machine made: one per session, never one per take. */
  clients = 0;
  private refusalsLeft: number;
  constructor(
    readonly firstSession: MachineSession,
    private readonly script: Array<Scripted>,
    private readonly behaviour: Behaviour,
  ) {
    this.refusalsLeft = behaviour.refusedTakes;
  }

  *renew(session: MachineSession) {
    this.renewedFrom.push(session.token);
    this.behaviour.onRenew(this);
    return Option.flatten(Option.fromUndefinedOr(this.behaviour.renewals.shift()));
  }

  *nextAnswer(input: { readonly session: MachineSession; readonly maybeSkipped: Option.Option<WaitingAnswer>; readonly until: number }) {
    this.watches.push({ token: input.session.token, maybeSkipped: input.maybeSkipped, until: input.until });
    const maybeNext = Option.fromUndefinedOr(this.script.shift());
    if (Option.isNone(maybeNext)) {
      const last = this.behaviour.endsWith;
      if (!Option.exists(input.maybeSkipped, (skipped) => isSameAnswer(skipped, last))) return Option.some(last);
      // A subscription sends nothing while its answer stays the same.
      yield* Effect.sleep(Duration.millis(Math.max(0, input.until - Date.now())));
      return Option.none<WaitingAnswer>();
    }
    const next = maybeNext.value;
    if ("timeout" in next) {
      yield* Effect.sleep(Duration.millis(Math.max(0, input.until - Date.now())));
      return Option.none<WaitingAnswer>();
    }
    this.queue.push(...next.arrives);
    return Option.some(next.answer);
  }

  platformWith(session: MachineSession) {
    this.clients += 1;
    return new FakeOrganization(this, session);
  }

  /** The next task for a take made with `session`, after the refusals it was told to give. */
  takeWith(session: MachineSession): Option.Option<TakenStep> {
    this.takes.push(session.token);
    if (this.refusalsLeft > 0) {
      this.refusalsLeft -= 1;
      return Option.none();
    }
    return Option.fromUndefinedOr(this.queue.shift());
  }
}

/** The organization's worker functions as a warm machine calls them with one session: what the launch has, recorded there. */
class FakeOrganization extends QuietOrganization {
  constructor(
    private readonly launch: FakeLaunch,
    private readonly session: MachineSession,
  ) {
    super();
  }
  override *takeNext(_input: TakeInput) {
    return this.launch.takeWith(this.session);
  }
  override *complete(input: CompleteInput) {
    this.launch.reported.push(`completed ${input.run}`);
    return Option.none();
  }
  override *fail(input: FailInput) {
    this.launch.reported.push(`failed ${input.run}`);
  }
}

class FakeDeadline implements ISessionDeadline {
  readonly moves: Array<number> = [];
  *move(at: number) {
    this.moves.push(at);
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

const HOUR = 60 * 60_000;
const RUN_LIMIT_MS = 200;
const RETAKE_AFTER_MS = 300;

const work = (input: { readonly launch: FakeLaunch; readonly deadline: FakeDeadline; readonly keeping: WarmKeeping }) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() =>
        workWhileWarm({
          options: () => ({
            ...WORKER_DEFAULTS,
            worker: "compute:pool/warm-1",
            workflows: [warm],
            maybeSteps: Option.some([{ workflow: "warm", step: "onMachine" }]),
            leaseMs: 60_000,
          }),
          keeping: input.keeping,
          runLimitMs: RUN_LIMIT_MS,
          retakeAfterMs: RETAKE_AFTER_MS,
          session: input.launch.firstSession,
        }),
      ),
      Effect.provideService(MachineLaunch, input.launch),
      Effect.provideService(SessionDeadline, input.deadline),
      Effect.provideService(FileStore, noFiles),
    ),
  );

const farSession = (): MachineSession => ({ token: "jive_org_one", expiresAt: Date.now() + HOUR });

describe("a warm machine", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("runs a second task on the same machine, and with `idle` ends once it has waited its seconds since its last task", async () => {
    // Nothing stops it but its own wait: the launcher keeps answering that no task waits.
    const launch = new FakeLaunch(farSession(), [{ answer: waiting(["flow-2"]), arrives: [task(2)] }], { ...BEHAVIOUR, endsWith: waiting([]) });
    launch.queue.push(task(1));
    const started = Date.now();
    const runs = await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "idle", seconds: 1 } });
    const ended = Date.now();
    expect(runs).toBe(2);
    expect(launch.reported).toEqual(["completed run-1", "completed run-2"]);
    // The second wait began after the second task: its end is a second after that task, not after the first.
    expect(nth(launch.watches, 2).until).toBeGreaterThan(nth(launch.watches, 0).until);
    expect(ended - started).toBeGreaterThanOrEqual(1000);
    expect(ended - started).toBeLessThan(3000);
  });

  test("with `always` waits for the launcher's answers with no end of its own, and stops when the launcher says its launch is over", async () => {
    const session = farSession();
    const launch = new FakeLaunch(session, [{ answer: waiting([]), arrives: [] }], BEHAVIOUR);
    const runs = await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } });
    expect(runs).toBe(0);
    // Both waits run until the session needs renewing, and the second skips the answer that showed no task.
    const renewAt = session.expiresAt - RUN_LIMIT_MS - WARM_RENEWAL_MARGIN_MS;
    expect(launch.watches.map(({ until }) => until)).toEqual([renewAt, renewAt]);
    expect(nth(launch.watches, 1).maybeSkipped).toEqual(Option.some(waiting([])));
  });

  test("asks `take` once for each new answer that shows a task", async () => {
    const launch = new FakeLaunch(
      farSession(),
      [
        { answer: waiting(["flow-a"]), arrives: [] },
        { answer: waiting(["flow-b"]), arrives: [] },
      ],
      BEHAVIOUR,
    );
    await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } });
    // The take that found nothing, then one for each answer.
    expect(launch.takes).toHaveLength(3);
    expect(launch.watches.map(({ maybeSkipped }) => maybeSkipped)).toEqual([Option.none(), Option.some(waiting(["flow-a"])), Option.some(waiting(["flow-b"]))]);
  });

  test("asks `take` again after a while when it refused a task the unchanged answer still shows, and gets it", async () => {
    // The take after the answer refuses, as one does when no model is free; the answer doesn't change.
    const launch = new FakeLaunch(farSession(), [{ answer: waiting(["flow-5"]), arrives: [task(5)] }, { timeout: true }], { ...BEHAVIOUR, refusedTakes: 2 });
    const runs = await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } });
    expect({ runs, reported: launch.reported }).toEqual({ runs: 1, reported: ["completed run-5"] });
    // Refused twice (the first take and the one after the answer), then asked again once the while had passed.
    expect(launch.takes).toHaveLength(4);
  });

  test("asks nothing on a timer while no task shows", async () => {
    const launch = new FakeLaunch(farSession(), [{ answer: waiting([]), arrives: [] }, { timeout: true }], BEHAVIOUR);
    await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "idle", seconds: 1 } });
    expect(launch.takes).toHaveLength(1);
  });

  test("renews its session before it is too short for a task, moves its deadline, and calls with the new session from then on", async () => {
    const renewed: MachineSession = { token: "jive_org_two", expiresAt: Date.now() + 2 * HOUR };
    const short: MachineSession = { token: "jive_org_one", expiresAt: Date.now() + RUN_LIMIT_MS + WARM_RENEWAL_MARGIN_MS - 1 };
    const deadline = new FakeDeadline();
    const launch = new FakeLaunch(short, [], { ...BEHAVIOUR, renewals: [Option.some(renewed)] });
    await work({ launch, deadline, keeping: { kind: "always" } });
    expect(launch.renewedFrom).toEqual(["jive_org_one"]);
    expect(deadline.moves).toEqual([renewed.expiresAt]);
    expect(launch.takes).toEqual(["jive_org_two"]);
    expect(launch.watches.map(({ token }) => token)).toEqual(["jive_org_two"]);
  });

  test("stops without taking a task when the launcher refuses to renew its session", async () => {
    const short: MachineSession = { token: "jive_org_one", expiresAt: Date.now() + RUN_LIMIT_MS + WARM_RENEWAL_MARGIN_MS - 1 };
    const deadline = new FakeDeadline();
    const launch = new FakeLaunch(short, [], { ...BEHAVIOUR, renewals: [Option.none()] });
    launch.queue.push(task(1));
    expect(await work({ launch, deadline, keeping: { kind: "always" } })).toBe(0);
    expect(launch.takes).toEqual([]);
    expect(deadline.moves).toEqual([]);
  });

  test("renews at the very moment its wait for a renewal ends, with no take on the old session", async () => {
    // The clock stands still on that moment, until a take, which there should be none of, lets it go on.
    const now = Date.now();
    setSystemTime(now);
    const launch = new (class extends FakeLaunch {
      override takeWith(session: MachineSession) {
        setSystemTime();
        return super.takeWith(session);
      }
    })({ token: "jive_org_one", expiresAt: now + RUN_LIMIT_MS + WARM_RENEWAL_MARGIN_MS }, [], { ...BEHAVIOUR, renewals: [Option.none()] });
    expect(await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } })).toBe(0);
    expect(launch.takes).toEqual([]);
    expect(launch.renewedFrom).toEqual(["jive_org_one"]);
  });

  test("a task that starts waiting while the session is renewed is taken with the new session, not missed", async () => {
    // The first wait ends when the session needs renewing; the task arrives during the renewal, before any new watch.
    const soon: MachineSession = { token: "jive_org_one", expiresAt: Date.now() + RUN_LIMIT_MS + WARM_RENEWAL_MARGIN_MS + 300 };
    const renewed: MachineSession = { token: "jive_org_two", expiresAt: Date.now() + 2 * HOUR };
    const launch = new FakeLaunch(soon, [{ timeout: true }], {
      ...BEHAVIOUR,
      renewals: [Option.some(renewed)],
      onRenew: (during) => during.queue.push(task(3)),
    });
    const runs = await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } });
    expect({ runs, reported: launch.reported }).toEqual({ runs: 1, reported: ["completed run-3"] });
    expect(launch.takes).toEqual(["jive_org_one", "jive_org_two", "jive_org_two"]);
    expect(launch.watches.map(({ token }) => token)).toEqual(["jive_org_one", "jive_org_two"]);
  });

  test("keeps nothing per run: many runs on one session give a count, and one organization client", async () => {
    const launch = new FakeLaunch(farSession(), [], BEHAVIOUR);
    for (let n = 1; n <= 300; n++) launch.queue.push(task(n));
    const runs = await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } });
    expect(runs).toBe(300);
    expect(launch.reported).toHaveLength(300);
    expect(launch.clients).toBe(1);
  });

  test("makes a new organization client only with a new session", async () => {
    const renewed: MachineSession = { token: "jive_org_two", expiresAt: Date.now() + 2 * HOUR };
    const short: MachineSession = { token: "jive_org_one", expiresAt: Date.now() + RUN_LIMIT_MS + WARM_RENEWAL_MARGIN_MS - 1 };
    const launch = new FakeLaunch(short, [], { ...BEHAVIOUR, renewals: [Option.some(renewed)] });
    for (let n = 1; n <= 3; n++) launch.queue.push(task(n));
    expect(await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } })).toBe(3);
    expect(launch.clients).toBe(2);
  });

  test("stops a run that passes its step's timeoutSeconds and leaves it unreported, so its lease ends it", async () => {
    const launch = new FakeLaunch(farSession(), [], BEHAVIOUR);
    launch.queue.push(task(0));
    const started = Date.now();
    const runs = await work({ launch, deadline: new FakeDeadline(), keeping: { kind: "always" } });
    expect(runs).toBe(1);
    expect(launch.reported).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
