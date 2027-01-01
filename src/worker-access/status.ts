import { Schema } from "effect";

/** What `feedbackStatus` reads of a task, from the component's `tasks.status`: null for no such task. */
export const TaskStatus = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("withdrawn"), endState: Schema.String, at: Schema.Finite }),
    Schema.Struct({ state: Schema.Literal("ended"), endedAs: Schema.String, at: Schema.Finite, fields: Schema.Unknown }),
    Schema.Struct({ state: Schema.Literal("inStep"), step: Schema.String, since: Schema.Finite }),
    Schema.Struct({ state: Schema.Literal("queued"), step: Schema.String }),
  ]),
);
type FoundTaskStatus = NonNullable<typeof TaskStatus.Type>;

/**
 * What `feedbackStatus` answers, and `GET /worker/feedback?item=` sends with the status `statusOfFeedbackStatus` gives
 * it. `ended` has the fields the task ended with, as a retraction refused at that end does: what an end means, such as
 * what `installed` installed, is in the fields of the workflow's own task schema.
 */
export const FeedbackStatus = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("queued"), task: Schema.String, step: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("inStep"), task: Schema.String, step: Schema.String, since: Schema.Finite }),
  Schema.Struct({ outcome: Schema.Literal("ended"), task: Schema.String, endedAs: Schema.String, at: Schema.Finite, fields: Schema.Unknown }),
  Schema.Struct({ outcome: Schema.Literal("retracted"), task: Schema.String, at: Schema.Finite }),
  Schema.Struct({ outcome: Schema.Literal("notFound") }),
]);
export type FeedbackStatus = typeof FeedbackStatus.Type;

/** The HTTP status of each answer: no such item of this machine's, or where its task is. */
export const statusOfFeedbackStatus = (answer: FeedbackStatus): number => (answer.outcome === "notFound" ? 404 : 200);

/** A feedback item's answer from where its task is: a withdrawn task is a retracted item, since only a retraction withdraws one. Pure. */
export const feedbackStatusOf = ({ task, status }: { readonly task: string; readonly status: FoundTaskStatus }): FeedbackStatus => {
  if (status.state === "withdrawn") return { outcome: "retracted", task, at: status.at };
  if (status.state === "ended") return { outcome: "ended", task, endedAs: status.endedAs, at: status.at, fields: status.fields };
  if (status.state === "inStep") return { outcome: "inStep", task, step: status.step, since: status.since };
  return { outcome: "queued", task, step: status.step };
};

/** The refusal for an organization that gives no task status reference (`maybeTaskStatus`): the route answers it as 404. */
export const FEEDBACK_STATUS_NOT_OFFERED = { tag: "FeedbackStatusNotOffered", message: "this organization doesn't tell what became of feedback" } as const;
