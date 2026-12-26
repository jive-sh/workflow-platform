import { Context, Data, type Effect, type Option } from "effect";

export class WorkflowCommentsCallFailed extends Data.TaggedError("WorkflowCommentsCallFailed")<{ readonly call: string; readonly cause: unknown }> {
  override get message() {
    return `the comment call ${this.call} failed: ${String(this.cause)}`;
  }
}

/** Which version of a workflow a comment is on: the installed one, or a proposal by its ref (a branch, or `pull/<number>`). */
export type WorkflowVersion = { readonly kind: "current" } | { readonly kind: "proposal"; readonly ref: string };

/** Who wrote a comment or reaction: a member of the organization, or an agent posting from a workflow's run. */
export type CommentAuthor =
  { readonly kind: "person"; readonly account: string } | { readonly kind: "agent"; readonly agent: string; readonly workflow: string; readonly run: string };

export interface CommentReaction {
  readonly emoji: string;
  readonly by: { readonly kind: "person"; readonly account: string } | { readonly kind: "agent"; readonly agent: string };
}

export interface WorkflowComment {
  readonly id: string;
  readonly author: CommentAuthor;
  readonly text: string;
  readonly createdAt: number;
  readonly maybeEditedAt: Option.Option<number>;
  readonly reactions: ReadonlyArray<CommentReaction>;
}

/**
 * One comment and the conversation it is in, as the organization's server keeps them: what it is on (a workflow's
 * version and one element of its graph, keyed `step:<id>`, `decision:<id>`, `end:<state>`, `event:<id>` or
 * `line:<id>`), a link a person opens to see it, that version's graph, and every comment of the conversation, root first.
 */
export interface CommentConversation {
  readonly place: {
    readonly workflow: string;
    readonly version: WorkflowVersion;
    readonly element: string;
    readonly link: string;
    /** The graph of that version as the organization holds it (registered, or the proposal's), or null when it holds none. */
    readonly graph: unknown;
  };
  /** The root comment's id, which a reply names. */
  readonly conversation: string;
  readonly comment: WorkflowComment;
  readonly comments: ReadonlyArray<WorkflowComment>;
}

/**
 * The comments people leave on the elements of a workflow's diagram, for the steps that answer them. The organization's
 * server keeps them; each call is made as the run that makes it, and the server refuses a run whose step doesn't list
 * this service. Every write is the agent's own: a person's comments and reactions are written only by that person.
 */
export interface IWorkflowComments {
  get(input: { readonly comment: string }): Effect.fn.Return<CommentConversation, WorkflowCommentsCallFailed>;
  /** Puts the agent's reaction on a comment, or takes it off; doing either twice changes nothing. */
  react(input: {
    readonly comment: string;
    readonly agent: string;
    readonly emoji: string;
    readonly on: boolean;
  }): Effect.fn.Return<void, WorkflowCommentsCallFailed>;
  /**
   * Posts the agent's reply in a conversation once: a second call with the same `key` posts nothing and answers the
   * reply the first one posted, with `created: false`.
   */
  reply(input: {
    readonly conversation: string;
    readonly agent: string;
    readonly text: string;
    readonly key: string;
  }): Effect.fn.Return<{ readonly comment: string; readonly created: boolean }, WorkflowCommentsCallFailed>;
  /** Replaces the text of one of the agent's own replies; the server refuses any other comment. */
  edit(input: { readonly comment: string; readonly text: string }): Effect.fn.Return<void, WorkflowCommentsCallFailed>;
}

export class WorkflowComments extends Context.Service<WorkflowComments, IWorkflowComments>()("WorkflowComments") {}
