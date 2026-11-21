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

/**
 * Where a workflow's list last put a task: on one of its lines, or among the items it says no run should start on, with
 * the reason (`label`) and what it waits for (`on`).
 */
export type Listed =
  | { readonly kind: 'line'; readonly label: string }
  | { readonly kind: 'wait'; readonly label: string; readonly on: string };

/**
 * WHERE A TASK'S NOTES LEAVE IT (`tasks.ts`, where the rule is written down): the newest of its outcomes, its blocks and
 * its returns to the queue decides. `removed`: its workflow no longer has the item.
 */
export type NotedStatus = 'queued' | 'blocked' | 'done' | 'removed';

/**
 * THE KIND THE ENGINE WRITES WHEN A RUN ENDS AT AN AGENT STEP NO AGENT CAN BE HAD FOR (`steps.ts` `untilAgentSlot`): its task
 * goes to the back of its queue, marked as needing an agent, with why in words. Alex, 2026-11-20: "if a workflow run is
 * paused because it needs an agent it should probably go to the back of the queue and the task gets marked for needing an
 * agent such that the workflow dequeuing logic can skip over functions which need an agent when the agentic budget is zero."
 */
export const NEEDS_AN_AGENT = 'needs an agent';
/** The kind the engine writes on a marked task after an agent step ran on it: it may need no agent now, so the mark clears. */
export const AGENT_STEP_RAN = 'an agent step ran';

/** The note kinds a status is read from, and what each leaves a task as. A run that stood down wrote no such note. */
export const STATUS_KINDS: Readonly<Record<string, NotedStatus>> = {
  queued: 'queued', unblocked: 'queued', 'listed again': 'queued', blocked: 'blocked', removed: 'removed', [NEEDS_AN_AGENT]: 'queued',
  // Kinds written before 2026-11-19, read as what they did: each put its task back in its queue, or held it out.
  reopened: 'queued', 'new input': 'queued', resumed: 'queued', released: 'queued', held: 'blocked', 'waits on': 'blocked',
};
/** The kinds after which a task's count of failed tries starts again: every return to the queue but a lapsed block's. */
export const TRIES_START_AGAIN_KINDS: ReadonlyArray<string> = ['queued', 'reopened', 'new input', 'resumed', 'released'];
/** The outcome of a run that stood down for its workflow's limits: no agent was called, so it is no try and no status. */
export const STOOD_DOWN_OUTCOME = 'stood down';
/** The kind a reading of its workflow's list writes on a task it holds again: back in its queue, its failed tries still counted. */
export const LISTED_AGAIN = 'listed again';
/** The kind the reorder call writes: its task goes ahead of the queue until a run takes it. */
export const MOVED_TO_FRONT = 'moved to front';

/** A task as its queue reads it, from one query: no note is read in code. */
export interface TaskState {
  readonly id: number;
  readonly ref: TaskRef;
  readonly listed: Listed | null;
  readonly status: NotedStatus;
  /** Why, in the words of the note that left it there; none for a task no note has moved. */
  readonly why: string | null;
  /** The kind of that note; none for a task no note has moved. */
  readonly kind: string | null;
  /** When it came to that status, unix seconds: its note's time, or when it was made. */
  readonly since: number;
  /** That note's id: what orders two tasks of one moment. 0 with none. */
  readonly note: number;
  /** The id of its `moved to front` note written since it came to that status; none otherwise. */
  readonly front: number | null;
  /** Failed tries since its count last started again. */
  readonly tries: number;
  /** The fingerprint of its inputs that note recorded (an outcome's, a block's); none where it recorded none. */
  readonly inputs: string | null;
  /** The other task that note is about: the one a blocked task waits on. */
  readonly about: TaskRef | null;
  /** Whether a step or a person put it back in its queue (`TRIES_START_AGAIN_KINDS`), and its final check has not passed since. */
  readonly returned: boolean;
  /** Notes on it that changed its text: what the flipping rule reads only where there are enough to flip. */
  readonly changes: number;
  /**
   * WHY IT NEEDS AN AGENT, from its newest `needs an agent` note, while that mark stands; none otherwise. Something new from
   * outside its workflow clears it (a return to its queue, a move to the front, any note by a person or another workflow),
   * and so do an agent step that ran on it and its final check passing (`AGENT_STEP_RAN`, a finished outcome).
   */
  readonly needsAgent: string | null;
  /**
   * THE FINGERPRINT ITS NEWEST RUN LEFT IT WITH, from that run's outcome, one that stood down included; none where no run
   * has ended on it, its outcome recorded none, or a note has brought it new input since (`NewNote.inputSha`). What a Pick
   * reads to pass over a task nothing new has reached since its last run while no agent can be had (`tasks.ts`
   * `passedOverWithoutAnAgent`).
   */
  readonly lastRunInputs: string | null;
}

/** How many of a workflow's tasks stood in one status from `at` on, unix seconds. */
export interface QueueCount {
  readonly at: number;
  readonly workflow: string;
  readonly bucket: string;
  readonly tasks: number;
}

/**
 * Tasks of one workflow that a step of another returned to their queue (`tasks.ts` `requeue`, `reopen`): how many notes,
 * the last when.
 */
export interface ReturnedBetween {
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

/** What a reading of a workflow's list changed. */
export interface ListingRecorded {
  /** Whether it put any task in the queue: one new to the list, or one it lists again. */
  readonly fresh: boolean;
}

export interface TaskStore {
  /**
   * Appends notes in one transaction, in order; each one's id, or null for an outcome a run already has (a resumed run ends
   * again, and keeps its first). Fails when the store cannot write.
   */
  readonly append: (notes: ReadonlyArray<NewNote>) => Effect.Effect<ReadonlyArray<number | null>, StorageError>;
  /**
   * In one transaction: appends a run's outcome on its task; where the run's step blocked it, a `blocked` note after it;
   * and, when the outcome is new and finished, a `queued` note on every task blocked waiting on it. Returns whether the
   * outcome was new and the tasks returned to their queues.
   */
  readonly appendOutcome: (r: {
    readonly task: TaskRef; readonly by: NoteBy; readonly why: string; readonly finished: boolean; readonly inputs: string | null;
    /** Why the run's step blocked the task, where it did. */
    readonly blocked: string | null;
    readonly resumedWhy: (waiter: TaskRef) => string;
  }) => Effect.Effect<{ readonly appended: boolean; readonly resumed: ReadonlyArray<TaskRef> }, StorageError>;
  /**
   * WHERE A WORKFLOW'S LIST PUTS EACH OF ITS ITEMS NOW, replacing the last listing in one transaction. `everyItem` says
   * which kind of list it is (`steps.ts` `WorkflowDeclaration`):
   *
   *   every item (`items`)   a task is made for each; one whose item left the list gets a `removed` note, and one listed
   *                          again a `listed again` note, which puts it in the queue. No status moves otherwise.
   *   work left (`pending`)  an item off the list is its workflow's task only while it is done, or once a step or a
   *                          person has put it back in the queue, until it finishes. One listed again after
   *                          it left, or listed as work while done (by a list read after it finished), gets a
   *                          `listed again` note, which puts it in the queue.
   */
  readonly recordListing: (r: {
    readonly workflow: string; readonly listed: ReadonlyArray<{ readonly item: string; readonly listed: Listed }>;
    readonly everyItem: boolean;
    /** When the list was read, unix seconds. */
    readonly readAt: number;
    readonly by: NoteBy;
  }) => Effect.Effect<ListingRecorded, StorageError>;
  /**
   * A workflow's tasks as their notes leave them. Only those that are its own now: on its list; or done; or put back in its
   * queue by a step or a person and not finished since, whatever its list says; never one
   * `removed`.
   */
  readonly statesOf: (workflow: string) => Effect.Effect<ReadonlyArray<TaskState>, StorageError>;
  /** One task as its notes leave it, its workflow's own now or not; none for a task no workflow has named. */
  readonly state: (task: TaskRef) => Effect.Effect<TaskState | null, StorageError>;
  /** A task's notes, oldest first. */
  readonly notes: (task: TaskRef) => Effect.Effect<ReadonlyArray<TaskNote>, StorageError>;
  /** A task's stable id; null for one no workflow has named yet. */
  readonly taskId: (task: TaskRef) => Effect.Effect<number | null, StorageError>;
  /** Records each queue's counts as they are `at`, a count only where it differs from the last recorded for it. */
  readonly recordQueueCounts: (r: { readonly at: number; readonly counts: ReadonlyArray<Omit<QueueCount, 'at'>> }) => Effect.Effect<void, StorageError>;
  /** Each count recorded since `since`, and for each queue and status the last recorded before it, oldest first. */
  readonly queueCountsSince: (since: number) => Effect.Effect<ReadonlyArray<QueueCount>, StorageError>;
  /** Every workflow a step of which returned another's tasks to their queue, by the two. */
  readonly returnedBetween: () => Effect.Effect<ReadonlyArray<ReturnedBetween>, StorageError>;
  /** Every wait a workflow's list puts its tasks on now, with how many. */
  readonly listedWaits: () => Effect.Effect<ReadonlyArray<ListedWait>, StorageError>;
  /** Whether the store can be written: false in a test that named no store. */
  readonly writable: () => boolean;
}
