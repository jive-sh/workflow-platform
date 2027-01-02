import { Context, Data, type Effect, Option } from "effect";
import type { TaskFile, TaskNote } from "../graph";

export class TasksCallFailed extends Data.TaggedError("TasksCallFailed")<{ readonly cause: unknown }> {
  override get message() {
    return `a call about tasks failed: ${String(this.cause)}`;
  }
}

/**
 * Where a task is now: waiting on a line, in a step, at an end state, as the workflow's diagram names them, or in the
 * manual-entry queue of a step (`manual`), where a task an operator moved to a step with several lines into it waits.
 */
export type TaskPlace = { readonly line: string } | { readonly step: string } | { readonly end: string } | { readonly manual: string };

/** Which tasks to look at: those waiting in front of a step, in a step, at an end state, or on one line. */
export type TasksAt = { readonly inFrontOf: string } | { readonly step: string } | { readonly end: string } | { readonly line: string };

/**
 * One task another step's run found: its fields as stored (encoded by its workflow's task schema), files, notes and place.
 * Its notes are those a step is given (`StepInput.notes`): past 1,024, the newest, after one saying older ones are left out.
 */
export interface FoundTask {
  readonly taskId: string;
  readonly workflow: string;
  readonly fields: unknown;
  readonly files: ReadonlyArray<TaskFile>;
  readonly notes: ReadonlyArray<TaskNote>;
  readonly at: TaskPlace;
}

/** A search for tasks of the step's own workflow, whatever their fields and wherever they are. */
export const FIND_DEFAULTS = { maybeWorkflow: Option.none(), maybeWhere: Option.none(), maybeAt: Option.none() } as const;

/** The longest key a task may claim, in characters. */
export const MAX_CLAIM_KEY = 200;
/** The most keys one task may hold at once. */
export const MOST_CLAIMS_PER_TASK = 16;

/**
 * What a claim of a key answers (`ITasks.claimKey`): the asking task holds the key, or another task of the workflow does,
 * and it is there now.
 */
export type KeyClaim = { readonly kind: "held" } | { readonly kind: "heldByOther"; readonly taskId: string; readonly at: TaskPlace };

/**
 * Other tasks a step's run can read, of the workflows its `access.tasks.read` lists. It writes to them through its
 * outcome's `others`, which Convex applies with the run's own result.
 */
export interface ITasks {
  /**
   * Tasks of `maybeWorkflow` (the step's own when none) whose fields equal every value in `maybeWhere`, compared as stored,
   * narrowed to one place by `maybeAt`; at most `limit` of them, in no set order. `FIND_DEFAULTS` narrows nothing.
   */
  find(input: {
    readonly maybeWorkflow: Option.Option<string>;
    readonly maybeWhere: Option.Option<Readonly<Record<string, unknown>>>;
    readonly maybeAt: Option.Option<TasksAt>;
    readonly limit: number;
  }): Effect.fn.Return<ReadonlyArray<FoundTask>, TasksCallFailed>;
  /**
   * Claims `key` for the run's own task, among the keys of the step's own workflow, in one transaction: the first task to
   * ask holds it, and keeps holding it however often it asks again, from this run or a later one. Every other task is
   * told which task holds it and where that task is. A holder that ended at one of `takeOverFrom`, end states of the
   * workflow, gives the key up to the task asking now; one that no longer exists gives it up too. A claim goes when its
   * task is deleted and when the workflow is removed. The step's access has to list its own workflow in `tasks.write`.
   */
  claimKey(input: { readonly key: string; readonly takeOverFrom: ReadonlyArray<string> }): Effect.fn.Return<KeyClaim, TasksCallFailed>;
}

export class Tasks extends Context.Service<Tasks, ITasks>()("Tasks") {}
