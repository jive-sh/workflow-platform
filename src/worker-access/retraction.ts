import { Array as Arr, Option, Schema } from "effect";
import type { RetractionSettings } from "./settings";

/** A step already run for a task that acts outside the platform, and what of that stays after a retraction. */
const ChangeThatStays = Schema.Struct({ step: Schema.String, title: Schema.String, stays: Schema.String, note: Schema.optionalKey(Schema.String) });
export type ChangeThatStays = typeof ChangeThatStays.Type;

/** What `retractFeedback` answers, and `POST /worker/feedback/retract` sends with the status `statusOfRetraction` gives it. */
export const FeedbackRetraction = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("retracted"), task: Schema.String, changesThatStay: Schema.Array(ChangeThatStays) }),
  Schema.Struct({ outcome: Schema.Literal("retractedWhenStepEnds"), task: Schema.String, step: Schema.String, changesThatStay: Schema.Array(ChangeThatStays) }),
  Schema.Struct({ outcome: Schema.Literal("alreadyRetracted"), task: Schema.String, at: Schema.Finite }),
  Schema.Struct({ outcome: Schema.Literal("notFound") }),
  Schema.Struct({ outcome: Schema.Literal("ended"), task: Schema.String, endedAs: Schema.String, at: Schema.Finite, fields: Schema.Unknown }),
  Schema.Struct({ outcome: Schema.Literal("inStep"), task: Schema.String, step: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("notRetractableYet"), task: Schema.String, reason: Schema.String }),
]);
export type FeedbackRetraction = typeof FeedbackRetraction.Type;

/** The HTTP status of each answer: done or already done, no such item, or refused for the task's state. */
export const statusOfRetraction = (answer: FeedbackRetraction): number => {
  if (answer.outcome === "notFound") return 404;
  if (answer.outcome === "ended" || answer.outcome === "inStep" || answer.outcome === "notRetractableYet") return 409;
  return 200;
};

/** What `retractFeedback` reads of a task, from the component's `tasks.get`. */
export const TaskRead = Schema.Struct({
  fields: Schema.Unknown,
  endedAs: Schema.OptionFromOptionalKey(Schema.String),
  places: Schema.Array(Schema.Struct({ place: Schema.String })),
  stepRuns: Schema.Array(
    Schema.Struct({
      step: Schema.String,
      status: Schema.String,
      startedAt: Schema.Finite,
      endedAt: Schema.OptionFromOptionalKey(Schema.Finite),
      note: Schema.OptionFromOptionalKey(Schema.String),
    }),
  ),
  olderStepRunsLeftOut: Schema.OptionFromOptionalKey(Schema.Literal(true)),
});
type TaskRun = (typeof TaskRead.Type)["stepRuns"][number];

/** What the component's `tasks.withdraw` answers. */
export const Withdrawal = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("withdrawn") }),
  Schema.Struct({ outcome: Schema.Literal("whenStepEnds"), step: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("alreadyWithdrawn"), at: Schema.Finite }),
]);

/**
 * The refusal for a task with more step runs than `tasks.get` gives: what of them stays is told from every one, so the
 * task is left as it is. The route answers it as 409.
 */
export const RETRACTION_RUNS_LEFT_OUT = {
  tag: "TaskRunsLeftOut",
  message: "this item's task has more step runs than one read gives, so what of them stays can't be told",
} as const;

/** The refusal for an organization that gives no retraction settings or withdraw reference: the route answers it as 404. */
export const RETRACTION_NOT_OFFERED = { tag: "RetractionNotOffered", message: "this organization doesn't retract feedback" } as const;

/**
 * Each step already run for the task, ended or failed, that acts outside the platform (`acting`, by id to its title),
 * once, with its newest run's note and the workflow's words for what of it stays. Pure.
 */
export const changesOf = (input: {
  readonly runs: ReadonlyArray<TaskRun>;
  readonly acting: ReadonlyMap<string, string>;
  readonly retraction: RetractionSettings;
}): ReadonlyArray<ChangeThatStays> => {
  const finished = input.runs.filter(({ status, step }) => status !== "running" && input.acting.has(step));
  const steps = Arr.dedupe(finished.map(({ step }) => step));
  return steps.map((step) => {
    const maybeNewest = Arr.reduce(
      finished.filter((run) => run.step === step),
      Option.none<TaskRun>(),
      (maybeBest, run) => (Option.exists(maybeBest, (one) => one.startedAt >= run.startedAt) ? maybeBest : Option.some(run)),
    );
    const maybeNote = Option.flatMap(maybeNewest, (run) => run.note);
    return {
      step,
      title: Option.getOrElse(Option.fromUndefinedOr(input.acting.get(step)), () => step),
      stays: Option.getOrElse(Option.fromUndefinedOr(input.retraction.changesThatStay[step]), () => "what it changed stays"),
      ...(Option.isSome(maybeNote) ? { note: maybeNote.value } : {}),
    };
  });
};
