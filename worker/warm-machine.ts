/**
 * A WARM MACHINE: the loop of a compute worker whose workflow keeps its machines warm (`keepWarm` of `idle` or `always`). Its
 * machine has no fixed lifetime. It takes its step's tasks one after another and, when there is none, watches the
 * launcher's `waiting` answer for its launch instead of asking `take` on a timer. It asks `take` once for each new answer
 * that shows a task its step could take. It stops when the launcher answers that its launch is over (drained, ended,
 * uninstalled), when the launcher refuses to renew its session, and, for `idle`, once it has waited `seconds` since its
 * last task. Its session ends at a deadline the launcher sets and moves only when it renews it, between tasks, so a
 * machine that stops renewing loses its session and is removed past its deadline.
 */
import { Clock, Context, Duration, Effect, Option, pipe, Result, Schema } from "effect";
import type { AnyWorkflow } from "../src/definition/workflow";
import { WARM_RENEWAL_MARGIN_MS } from "../src/compute/machine";
import type { WarmKeeping } from "../src/graph";
import { couldHandOut } from "../src/workflows/waiting";
import { type IWorkflowPlatformClient, PlatformCallFailed, WorkflowPlatformClient } from "./platform-client";
import { SessionDeadline } from "./session-watchdog";
import { type ServicesOfWorkflows, type WorkerOptions, type WorkerServices, type WorkResult, workOnce } from "./worker";

/** A warm machine's session: its token, and the deadline (milliseconds since the epoch) the token ends at. */
export interface MachineSession {
  readonly token: string;
  readonly expiresAt: number;
}

/**
 * What the launcher's `waiting` answers a warm machine: `stop` once its launch should end, or what decides whether its step
 * has a task it could take: the workflow paused, the oldest task at each of the step's queues, the runs in the step's budget
 * and that budget's limit, and, for a workflow with an in-progress limit, its tasks in progress. A change of any of them can
 * change what `take` gives.
 */
export const WaitingAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("stop") }),
  Schema.Struct({
    status: Schema.Literal("waiting"),
    paused: Schema.Boolean,
    heads: Schema.Array(Schema.String),
    running: Schema.Number,
    limit: Schema.Number,
    inProgress: Schema.optionalKey(Schema.Number),
  }),
]);
export type WaitingAnswer = typeof WaitingAnswer.Type;

/** Whether an answer shows a task the machine's step could take now. Pure. */
export const showsTakeableTask = (answer: WaitingAnswer): boolean => answer.status === "waiting" && couldHandOut(answer);

/** What a warm machine asks of the launcher that started it, beside the organization's worker functions. */
export interface IMachineLaunch {
  /** The session the launcher started the machine with. */
  readonly firstSession: MachineSession;
  /** A new session for this launch, ending later; none when the launcher refuses, and the machine then stops. */
  renew(session: MachineSession): Effect.fn.Return<Option.Option<MachineSession>, PlatformCallFailed>;
  /**
   * The launcher's first `waiting` answer for this launch that differs from `maybeSkipped`, or none once the clock reaches
   * `until` (milliseconds since the epoch) first. Answers arrive as the launcher's data changes: nothing is asked on a timer.
   */
  nextAnswer(input: {
    readonly session: MachineSession;
    readonly maybeSkipped: Option.Option<WaitingAnswer>;
    readonly until: number;
  }): Effect.fn.Return<Option.Option<WaitingAnswer>, PlatformCallFailed>;
  /** The organization's worker functions, called with `session`. */
  platformWith(session: MachineSession): IWorkflowPlatformClient;
}

export class MachineLaunch extends Context.Service<MachineLaunch, IMachineLaunch>()("MachineLaunch") {}

/** How long a warm machine waits after a renewal or a watch failed before it tries again: no faster than the launcher's own turn. */
const RETRY_AFTER_FAILURE = Duration.seconds(30);

/** What a wait ended with: the machine stops, or it asks `take` again, after the answer that showed a task when there was one. */
type Waited = { readonly _tag: "Stop" } | { readonly _tag: "Take"; readonly maybeAnswer: Option.Option<WaitingAnswer> };

/**
 * Works the steps of `options` on a warm machine until it should stop (see the module's comment), logs each run as it
 * ends, and returns how many it ran: a machine kept for `always` lives as long as its workflow does, so it keeps nothing
 * per run or per session. `options` and the organization's client are made once per session, since what reaches the
 * organization carries its token. Every run is stopped at `runLimitMs`, the step's machine `timeoutSeconds`, and left
 * unreported, so it ends as a run does whose machine passed its deadline: its lease expires.
 */
export const workWhileWarm = function* <const Workflows extends ReadonlyArray<AnyWorkflow>>(input: {
  readonly options: (session: MachineSession) => WorkerOptions<Workflows>;
  readonly keeping: WarmKeeping;
  readonly runLimitMs: number;
  /** How often `take` is asked again while an answer shows a task it gave nothing for (`WARM_RETAKE_AFTER_MS`). */
  readonly retakeAfterMs: number;
  readonly session: MachineSession;
}): Effect.fn.Return<number, unknown, MachineLaunch | SessionDeadline | Exclude<WorkerServices<ServicesOfWorkflows<Workflows>>, WorkflowPlatformClient>> {
  const launch = yield* MachineLaunch;
  const deadline = yield* SessionDeadline;
  const renewBelow = input.runLimitMs + WARM_RENEWAL_MARGIN_MS;
  let runs = 0;
  let session = input.session;
  /** What a session's takes go with: made again only when the session is. */
  const withSession = (one: MachineSession) => ({
    options: { ...input.options(one), maybeRunTimeout: Option.some(Duration.millis(input.runLimitMs)) },
    platform: launch.platformWith(one),
  });
  let current = withSession(session);
  let lastWorkAt = yield* Clock.currentTimeMillis;
  let maybeTried = Option.none<WaitingAnswer>();

  /**
   * Waits for an answer that shows a task, other than the one already tried, or for the clock to call for a renewal or
   * the end of the wait. While the answer last tried still shows a task, `take` is asked again every `retakeAfterMs`:
   * it may have refused for what the answer doesn't show (no model free, the spending hold, an in-progress limit per
   * value), and the launcher counts this machine as the one for that task.
   */
  const waitForWork = function* (): Effect.fn.Return<Waited, never> {
    let maybeSkipped = maybeTried;
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const maybeIdleEnd = input.keeping.kind === "idle" ? Option.some(lastWorkAt + input.keeping.seconds * 1000) : Option.none<number>();
      if (Option.exists(maybeIdleEnd, (end) => now >= end)) return { _tag: "Stop" };
      const renewAt = session.expiresAt - renewBelow;
      if (now >= renewAt) return { _tag: "Take", maybeAnswer: Option.none() };
      const maybeShowing = Option.filter(maybeSkipped, showsTakeableTask);
      const ends = [renewAt, ...Option.toArray(maybeIdleEnd), ...Option.toArray(Option.map(maybeShowing, () => now + input.retakeAfterMs))];
      const until = Math.min(...ends);
      const watched = yield* Effect.result(Effect.gen(() => launch.nextAnswer({ session, maybeSkipped, until })));
      if (Result.isFailure(watched)) {
        yield* Effect.logWarning(`could not watch for tasks: ${watched.failure.message}`);
        yield* Effect.sleep(RETRY_AFTER_FAILURE);
        continue;
      }
      if (Option.isNone(watched.success)) {
        if (Option.isSome(maybeShowing) && (yield* Clock.currentTimeMillis) >= now + input.retakeAfterMs) return { _tag: "Take", maybeAnswer: maybeShowing };
        continue;
      }
      const answer = watched.success.value;
      if (answer.status === "stop") return { _tag: "Stop" };
      if (showsTakeableTask(answer)) return { _tag: "Take", maybeAnswer: Option.some(answer) };
      maybeSkipped = Option.some(answer);
    }
  };

  while (true) {
    const now = yield* Clock.currentTimeMillis;
    if (session.expiresAt - now <= renewBelow) {
      const renewed = yield* Effect.result(Effect.gen(() => launch.renew(session)));
      if (Result.isFailure(renewed)) {
        if (now >= session.expiresAt) return runs;
        yield* Effect.logWarning(`could not renew the machine's session: ${renewed.failure.message}`);
        yield* Effect.sleep(RETRY_AFTER_FAILURE);
        continue;
      }
      if (Option.isNone(renewed.success)) {
        yield* Effect.log("the launcher refused to renew this machine's session, so it stops");
        return runs;
      }
      session = renewed.success.value;
      current = withSession(session);
      yield* deadline.move(session.expiresAt);
    }
    const result = yield* pipe(
      Effect.gen(() => workOnce(current.options)),
      Effect.provideService(WorkflowPlatformClient, current.platform),
    );
    if (result._tag === "Ran") {
      runs += 1;
      yield* logRun(result);
      lastWorkAt = yield* Clock.currentTimeMillis;
      maybeTried = Option.none();
      continue;
    }
    const waited = yield* waitForWork();
    if (waited._tag === "Stop") return runs;
    // An answer that showed a task this `take` couldn't have is skipped from now on, until the next one differs.
    maybeTried = Option.orElse(waited.maybeAnswer, () => maybeTried);
  }
};

/** Logs a run as it ends: its run, step, task and how it ended. */
export const logRun = (result: Extract<WorkResult, { readonly _tag: "Ran" }>) =>
  Effect.log(`run ${result.taken.run}: step ${result.taken.step} of task ${result.taken.task.id} ${result.outcome}`);

/** Whether two answers say the same. Pure. */
export const isSameAnswer: (one: WaitingAnswer, other: WaitingAnswer) => boolean = Schema.toEquivalence(WaitingAnswer);
