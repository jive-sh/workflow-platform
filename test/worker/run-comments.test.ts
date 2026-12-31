import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option, pipe, Schema } from "effect";
import { FileStore, FileStoreError } from "../../src/definition/file-store";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { WorkflowComments } from "../../src/definition/workflow-comments";
import type { TaskFile } from "../../src/graph";
import { nulls } from "../nulls";
import { QuietOrganization, takenFrom } from "./fakes";
import type { CompleteInput, ICommentCalls } from "../../worker/platform-client";
import { WorkflowPlatformClient } from "../../worker/platform-client";
import { workOnce, WORKER_DEFAULTS } from "../../worker/worker";

const answering = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "answering",
  task: TaskSchema.make({ fields: Schema.Struct({ comment: Schema.String, replied: Schema.optionalKey(Schema.String) }) }),
  endStates: ["answered"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    reply: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["answered"],
      access: { ...Workflow.NO_ACCESS, services: [WorkflowComments] },
      run: function* (task) {
        const comments = yield* WorkflowComments;
        const read = yield* comments.get({ comment: task.fields.comment });
        yield* comments.react({ comment: read.comment.id, agent: "clanker", emoji: "👀", on: true });
        const posted = yield* comments.reply({ conversation: read.conversation, agent: "clanker", text: "🤖: hello", key: `reply:${read.comment.id}` });
        return pipe(Workflow.outcome("answered"), Workflow.withFields({ replied: posted.comment }));
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "reply" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "reply", endState: "answered" }, to: { end: "answered" } },
  ],
});

const taken = takenFrom({ run: "run-7", workflow: "answering", step: "reply", task: { id: "task-1", fields: { comment: "c1" }, files: [], notes: [] } });

const conversation = {
  place: { workflow: "skillRefinement", version: { kind: "current" }, element: "step:judge", link: "https://jive.sh/c1", ...nulls("graph") },
  conversation: "c1",
  comment: { id: "c1", author: { kind: "person", account: "a1" }, text: "why?", createdAt: 1, reactions: [] },
  comments: [{ id: "c1", author: { kind: "person", account: "a1" }, text: "why?", createdAt: 1, reactions: [] }],
};

/** Comment calls that record what each was asked, with the run that asked. */
class RecordingCommentCalls implements ICommentCalls {
  readonly asked: Array<{ readonly call: string; readonly input: unknown }> = [];
  *get(input: { readonly run: string; readonly comment: string }) {
    this.asked.push({ call: "get", input });
    return conversation;
  }
  *react(input: unknown) {
    this.asked.push({ call: "react", input });
  }
  *reply(input: unknown) {
    this.asked.push({ call: "reply", input });
    return { comment: "c2", created: true };
  }
  *edit(input: unknown) {
    this.asked.push({ call: "edit", input });
  }
}

class OneTaskPlatform extends QuietOrganization {
  readonly completed: Array<CompleteInput> = [];
  constructor(private readonly calls: Option.Option<ICommentCalls>) {
    super();
  }
  override *takeNext() {
    return Option.some(taken);
  }
  override *complete(input: CompleteInput) {
    this.completed.push(input);
    return Option.none();
  }
  override commentCalls() {
    return this.calls;
  }
}

const unusedFileStore = {
  *write(input: { readonly name: string }): Effect.fn.Return<TaskFile, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: input.name, cause: "unused" }));
  },
  *read(file: TaskFile): Effect.fn.Return<Uint8Array, FileStoreError> {
    return yield* Effect.fail(new FileStoreError({ file: file.name, cause: "unused" }));
  },
};

const workWith = (platform: OneTaskPlatform) =>
  Effect.runPromiseExit(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [answering], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, platform),
      Effect.provideService(FileStore, unusedFileStore),
    ),
  );

describe("a step that uses WorkflowComments", () => {
  test("gets the run's own comments, and every call carries the run that made it", async () => {
    const calls = new RecordingCommentCalls();
    const platform = new OneTaskPlatform(Option.some(calls));
    const exit = await workWith(platform);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.asked).toEqual([
      { call: "get", input: { run: "run-7", comment: "c1" } },
      { call: "react", input: { run: "run-7", comment: "c1", agent: "clanker", emoji: "👀", on: true } },
      { call: "reply", input: { run: "run-7", conversation: "c1", agent: "clanker", text: "🤖: hello", key: "reply:c1" } },
    ]);
    expect(platform.completed.map((completed) => Option.fromUndefinedOr(completed.fields))).toEqual([Option.some({ comment: "c1", replied: "c2" })]);
  });

  test("is refused by a worker whose organization's server has no comment functions", async () => {
    const exit = await workWith(new OneTaskPlatform(Option.none()));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("WorkflowComments");
  });
});
