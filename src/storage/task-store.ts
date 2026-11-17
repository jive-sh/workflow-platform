/**
 * THE TASK STORE: one row per task (a workflow and its item), its append-only notes, and where its workflow's list last
 * put it. The queue's rules (`tasks.ts`) read and write only through this, so where tasks live is the store's business:
 * `sqlite-store.ts` keeps them beside the step records. Every call is an effect, so a remote store can answer it.
 */
import type { Effect } from 'effect';
import type { StorageError } from './storage-error';

/** A task, by its workflow and its item; the item matches in any case. */
export interface TaskRef {
  readonly workflow: string;
  readonly item: string;
}

/** Who wrote a note: a step of a run of a workflow; all null for a person, through the project's API. */
export interface NoteBy {
  readonly workflow: string | null;
  readonly run: string | null;
  readonly step: string | null;
}

/** A change to a task's text: both texts stored by hash (`TextStore`), and the diff between them. */
export interface TextChange {
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly flags: string;
  readonly diff: string;
}

export interface TaskNote {
  readonly id: number;
  readonly task: TaskRef;
  /** Unix seconds. */
  readonly at: number;
  readonly kind: string;
  readonly by: NoteBy;
  readonly why: string;
  /** Another task the note is about: a verdict's target, the task reopened or waited on. */
  readonly about: TaskRef | null;
  /** The hash of the `about` task's text the note was written against. */
  readonly aboutSha: string | null;
  /** On an outcome: whether it finished the task. */
  readonly finished: boolean | null;
  /** New input another workflow or step gave the task, stored by hash; none on any other note. */
  readonly inputSha: string | null;
  /** On an outcome: the fingerprint of the task's inputs as its run left them (`tasks.ts` `TaskInputs`); none where unknown. */
  readonly inputs: string | null;
  readonly change: TextChange | null;
}

/** A note to append. */
export interface NewNote {
  readonly task: TaskRef;
  readonly by: NoteBy;
  readonly kind: string;
  readonly why: string;
  readonly about?: TaskRef;
  readonly aboutSha?: string;
  readonly finished?: boolean;
  readonly inputSha?: string;
  readonly inputs?: string;
  readonly change?: TextChange;
}

/** Where a workflow's list last put a task: on one of its lines, or waiting on something it names. */
export type Listed =
  /** `position`: its place in the whole list, across its lines; `last`: its workflow's queue takes it after every other. */
  | { readonly kind: 'line'; readonly label: string; readonly position?: number; readonly last?: true }
  | { readonly kind: 'wait'; readonly label: string; readonly on: string };

/** A task as stored: its notes oldest first, and where its list last put it, none when off the list. */
export interface TaskFacts {
  readonly id: number;
  readonly ref: TaskRef;
  readonly listed: Listed | null;
  readonly notes: ReadonlyArray<TaskNote>;
}

/** How many of a workflow's tasks stood in one bucket from `at` on, unix seconds. */
export interface QueueCount {
  readonly at: number;
  readonly workflow: string;
  readonly bucket: string;
  readonly tasks: number;
}

/** New input one workflow's runs gave another workflow's tasks (`tasks.ts` `giveNewInput`): how many notes, the last when. */
export interface NewInputFlow {
  readonly from: string;
  readonly to: string;
  readonly notes: number;
  readonly last: number;
}

/** A workflow's tasks its list last put on one wait, by what they wait on and the list's words for it. */
export interface ListedWait {
  readonly workflow: string;
  readonly on: string;
  readonly label: string;
  readonly tasks: number;
}

export interface TaskStore {
  /**
   * Appends notes in one transaction, in order; each one's id, or null for an outcome a run already has (a resumed run ends
   * again, and keeps its first). Fails when the store cannot write.
   */
  readonly append: (notes: ReadonlyArray<NewNote>) => Effect.Effect<ReadonlyArray<number | null>, StorageError>;
  /**
   * In one transaction: appends a run's outcome on its task and, when it is new and finished, a 'resumed' note on every task
   * waiting on it and a 'waiter resumed' note on it for each. Returns whether the outcome was new and the tasks resumed.
   */
  readonly appendOutcome: (r: { readonly task: TaskRef; readonly by: NoteBy; readonly why: string; readonly finished: boolean; readonly inputs: string | null; readonly resumedWhy: (waiter: TaskRef) => { readonly resumed: string; readonly waiterResumed: string } }) => Effect.Effect<{ readonly appended: boolean; readonly resumed: ReadonlyArray<TaskRef> }, StorageError>;
  /**
   * Where a workflow's list puts each of its items now, replacing the last listing in one transaction. Returns whether any
   * item was not listed before, which is new work for its Pick.
   */
  readonly recordListing: (r: { readonly workflow: string; readonly listed: ReadonlyArray<{ readonly item: string; readonly listed: Listed }> }) => Effect.Effect<boolean, StorageError>;
  /** A workflow's tasks, each with its notes; none before the store has any. */
  readonly tasksOf: (workflow: string) => Effect.Effect<ReadonlyArray<TaskFacts>, StorageError>;
  /** One task with its notes; none for a task no workflow has named. */
  readonly task: (task: TaskRef) => Effect.Effect<TaskFacts | null, StorageError>;
  /** A task's notes, oldest first. */
  readonly notes: (task: TaskRef) => Effect.Effect<ReadonlyArray<TaskNote>, StorageError>;
  /** A task's stable id; null for one no workflow has named yet. */
  readonly taskId: (task: TaskRef) => Effect.Effect<number | null, StorageError>;
  /** Records each queue's counts as they are `at`, a count only where it differs from the last recorded for it. */
  readonly recordQueueCounts: (r: { readonly at: number; readonly counts: ReadonlyArray<Omit<QueueCount, 'at'>> }) => Effect.Effect<void, StorageError>;
  /** Each count recorded since `since`, and for each queue and bucket the last recorded before it, oldest first. */
  readonly queueCountsSince: (since: number) => Effect.Effect<ReadonlyArray<QueueCount>, StorageError>;
  /** Every workflow that gave another's tasks new input, by the two. */
  readonly newInputFlows: () => Effect.Effect<ReadonlyArray<NewInputFlow>, StorageError>;
  /** Every wait a workflow's list puts its tasks on now, with how many. */
  readonly listedWaits: () => Effect.Effect<ReadonlyArray<ListedWait>, StorageError>;
  /** Whether the store can be written: false in a test that named no store. */
  readonly writable: () => boolean;
}
