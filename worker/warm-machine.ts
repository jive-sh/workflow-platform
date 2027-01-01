/**
 * A WARM MACHINE: a compute worker whose workflow keeps its machines warm (`keepWarm` of `idle` or `always`), which runs the
 * worker loop (`workAsMachine`) with what its launcher gives it. Its machine has no fixed lifetime. It takes its step's
 * tasks one after another and, when there is none, watches the launcher's `waiting` answer for its launch instead of
 * asking `take` on a timer. It asks `take` once for each new answer that shows a task its step could take. It stops when
 * the launcher answers that its launch is over (drained, ended, uninstalled), when the launcher refuses to renew its
 * session, and, for `idle`, once it has waited `seconds` since its last task. Its session ends at a deadline the launcher
 * sets and moves only when it renews it, between tasks, so a machine that stops renewing loses its session and is removed
 * past its deadline.
 */
import { Context, Duration, Effect, Option, Schema } from "effect";
import type { AnyWorkflow } from "../src/definition/workflow";
import { WARM_RENEWAL_MARGIN_MS } from "../src/compute/machine";
import type { WarmKeeping } from "../src/graph";
import { couldHandOut } from "../src/workflows/waiting";
import type { IWorkflowPlatformClient, PlatformCallFailed, WorkflowPlatformClient } from "./platform-client";
import { SessionDeadline } from "./session-watchdog";
import type { ServicesOfWorkflows, WorkerOptions, WorkerServices } from "./worker";
import { fixedCode, workAsMachine } from "./worker-loop";

export { logRun } from "./worker-loop";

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

/**
 * Works the steps of `options` on a warm machine until it should stop (see the module's comment), logs each run as it
 * ends, and returns how many it ran: the worker loop, signed in with the launcher's session and renewing it through the
 * launcher, watching the launcher's `waiting`, with the code the machine was started with. `options` and the
 * organization's client are made once per session, since what reaches the organization carries its token. Every run is
 * stopped at `runLimitMs`, the step's machine `timeoutSeconds`, and left unreported, so it ends as a run does whose
 * machine passed its deadline: its lease expires.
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
  const { workflows, maybeSteps } = input.options(input.session);
  return yield* workAsMachine<MachineSession, WaitingAnswer, Workflows>({
    signIn: {
      first: input.session,
      deadlineOf: (session) => Option.some({ renewAt: session.expiresAt - renewBelow, endsAt: session.expiresAt }),
      *renew(session) {
        const maybeRenewed = yield* launch.renew(session);
        // The watchdog ends the machine at its session's deadline, which moves only with a renewal.
        if (Option.isSome(maybeRenewed)) yield* deadline.move(maybeRenewed.value.expiresAt);
        return maybeRenewed;
      },
      platformWith: (session) => launch.platformWith(session),
    },
    watch: {
      nextAnswer: ({ session, maybeSkipped, until }) => launch.nextAnswer({ session, maybeSkipped, until }),
      read: (answer) => (answer.status === "stop" ? "stop" : showsTakeableTask(answer) ? "take" : "wait"),
    },
    code: fixedCode({ workflows, maybeSteps }),
    options: (session) => ({ ...input.options(session), maybeRunTimeout: Option.some(Duration.millis(input.runLimitMs)) }),
    stop: {
      idle: input.keeping.kind === "idle" ? { _tag: "After", ms: input.keeping.seconds * 1000 } : { _tag: "Never" },
      onFailedTurn: "stop",
    },
    retakeAfterMs: input.retakeAfterMs,
  });
};

/** Whether two answers say the same. Pure. */
export const isSameAnswer: (one: WaitingAnswer, other: WaitingAnswer) => boolean = Schema.toEquivalence(WaitingAnswer);
