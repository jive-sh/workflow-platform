import { Effect, Schema } from "effect";
import { type IWorkflowComments, WorkflowCommentsCallFailed } from "../src/definition/workflow-comments";
import type { ICommentCalls, TakenStep } from "./platform-client";

const Version = Schema.Union([Schema.Struct({ kind: Schema.Literal("current") }), Schema.Struct({ kind: Schema.Literal("proposal"), ref: Schema.String })]);
const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("person"), account: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("agent"), agent: Schema.String, workflow: Schema.String, run: Schema.String }),
  ]),
  text: Schema.String,
  createdAt: Schema.Number,
  maybeEditedAt: Schema.OptionFromOptionalKey(Schema.Number),
  reactions: Schema.Array(
    Schema.Struct({
      emoji: Schema.String,
      by: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("person"), account: Schema.String }),
        Schema.Struct({ kind: Schema.Literal("agent"), agent: Schema.String }),
      ]),
    }),
  ),
}).pipe(Schema.encodeKeys({ maybeEditedAt: "editedAt" }));
const Conversation = Schema.Struct({
  place: Schema.Struct({ workflow: Schema.String, version: Version, element: Schema.String, link: Schema.String, graph: Schema.Unknown }),
  conversation: Schema.String,
  comment: Comment,
  comments: Schema.Array(Comment),
});
const Posted = Schema.Struct({ comment: Schema.String, created: Schema.Boolean });

/** The `WorkflowComments` a worker gives one run: every call goes to the organization's server as that run's. */
export class RunWorkflowComments implements IWorkflowComments {
  constructor(
    private readonly calls: ICommentCalls,
    private readonly taken: TakenStep,
  ) {}

  *get(input: { readonly comment: string }) {
    const answer = yield* Effect.mapError(
      Effect.gen(() => this.calls.get({ run: this.taken.run, comment: input.comment })),
      (cause) => new WorkflowCommentsCallFailed({ call: "get", cause }),
    );
    return yield* Effect.mapError(Schema.decodeUnknownEffect(Conversation)(answer), (cause) => new WorkflowCommentsCallFailed({ call: "get", cause }));
  }

  *react(input: { readonly comment: string; readonly agent: string; readonly emoji: string; readonly on: boolean }) {
    yield* Effect.mapError(
      Effect.gen(() => this.calls.react({ run: this.taken.run, ...input })),
      (cause) => new WorkflowCommentsCallFailed({ call: "react", cause }),
    );
  }

  *reply(input: { readonly conversation: string; readonly agent: string; readonly text: string; readonly key: string }) {
    const answer = yield* Effect.mapError(
      Effect.gen(() => this.calls.reply({ run: this.taken.run, ...input })),
      (cause) => new WorkflowCommentsCallFailed({ call: "reply", cause }),
    );
    return yield* Effect.mapError(Schema.decodeUnknownEffect(Posted)(answer), (cause) => new WorkflowCommentsCallFailed({ call: "reply", cause }));
  }

  *edit(input: { readonly comment: string; readonly text: string }) {
    yield* Effect.mapError(
      Effect.gen(() => this.calls.edit({ run: this.taken.run, ...input })),
      (cause) => new WorkflowCommentsCallFailed({ call: "edit", cause }),
    );
  }
}
