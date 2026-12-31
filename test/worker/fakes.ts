import { type Effect, Option, Schema } from "effect";
import type { FoundTask } from "../../src/definition/tasks";
import {
  type FindTasksInput,
  type HeartbeatTarget,
  type ICommentCalls,
  type IResourceCalls,
  type IWorkflowPlatformClient,
  type PlatformCallFailed,
  TakenStep,
  type TaskWithdrawal,
  type TakeInput,
  type WorkflowBudgets,
} from "../../worker/platform-client";

/** What tests give a worker in place of an organization. */

/** A taken step from the JSON an organization's `take` answers. */
export const takenFrom = Schema.decodeUnknownSync(TakenStep);

/** An organization with no task, no budget to read, and no comment or resource function. A test overrides what it is about. */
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
