import { Effect, Option, Schema } from "effect";
import type { FoundTask, KeyClaim } from "../../src/definition/tasks";
import {
  type ClaimKeyInput,
  type FindTasksInput,
  type HeartbeatTarget,
  type ICommentCalls,
  type IResourceCalls,
  type IWorkflowPlatformClient,
  PlatformCallFailed,
  TakenStep,
  type TaskWithdrawal,
  type TakeInput,
  type WorkflowBudgets,
} from "../../worker/platform-client";

/** What tests give a worker in place of an organization. */

/** A taken step from the JSON an organization's `take` answers. */
export const takenFrom = Schema.decodeUnknownSync(TakenStep);

/** An organization with no task, no budget to read, and no comment, resource or claim function. A test overrides what it is about. */
export class QuietOrganization implements IWorkflowPlatformClient {
  *budgets(): Effect.fn.Return<Option.Option<WorkflowBudgets>, PlatformCallFailed> {
    return Option.none();
  }
  *takeNext(_input: TakeInput): Effect.fn.Return<Option.Option<TakenStep>, PlatformCallFailed> {
    return Option.none();
  }
  *complete(_input: unknown): Effect.fn.Return<Option.Option<TaskWithdrawal>, PlatformCallFailed> {
    return Option.none();
  }
  *fail(_input: unknown): Effect.fn.Return<void, PlatformCallFailed> {}
  *heartbeat(): Effect.fn.Return<Option.Option<TaskWithdrawal>, PlatformCallFailed> {
    return Option.none();
  }
  *findTasks(_input: FindTasksInput): Effect.fn.Return<ReadonlyArray<FoundTask>, PlatformCallFailed> {
    return [];
  }
  *claimKey(_input: ClaimKeyInput): Effect.fn.Return<KeyClaim, PlatformCallFailed> {
    return yield* Effect.fail(new PlatformCallFailed({ call: "claimKey", cause: "this organization has no claim of a key" }));
  }
  heartbeatTarget(): Option.Option<HeartbeatTarget> {
    return Option.none();
  }
  commentCalls(): Option.Option<ICommentCalls> {
    return Option.none();
  }
  resourceCalls(): Option.Option<IResourceCalls> {
    return Option.none();
  }
}
