/**
 * TASKS: ONE UNIQUE UNIT OF WORK, a workflow and its item, with its own append-only notes, and the status it stands in.
 *
 * Alex, 2026-11-06: "we should be thinking about a job or a task as a unique unit of work and many of these are assigned to
 * different buckets on a workflow. The note belongs to a task and all tasks have their own append only notes log." The
 * engine creates a task the first time a workflow lists, picks or records an item, and gives it a stable id; a reference is
 * `{ workflow, item }`, the item matched in any case.
 *
 * FOUR STATUSES (Alex, 2026-11-19: "idk why we need to differentiate between queued and waiting or between held and stuck.
 * if we're 'waiting' on feedback from something else, shouldn't that just mean a step in the workflow?"):
 *
 *   queued       ready for a run;
 *   in progress  a run of its workflow is on it;
 *   blocked      a step decided no run should start on it, with the reason in words;
 *   done         its workflow's final check passed.
 *
 * A STATUS IS READ FROM THE TASK'S NOTES, and nothing stores a second copy (`storage/task-store.ts` `TaskState`): the
 * newest of a run's outcome (finished: done; otherwise back to queued), a `blocked` note and a return to the queue
 * (`queued`, `unblocked`, `listed again`) decides it, and a run on it now makes it in progress. Its workflow's list can name
 * it as one no run should start on, with the reason: that blocks it while the list says so.
 *
 * THE QUEUE IS FIRST IN, FIRST OUT, with one escape hatch (Alex, 2026-11-19: "the queue should essentially be fifo with an
 * escape hatch api to reorder work on a queue manually"). A task's place is when it entered the queue: the time of the note
 * that put it there, or when it was made (`TaskState.entered`). A block for nothing new is no leaving it: when the block
 * lapses, the task is back at the place it held. `moveToFront` is the escape hatch: the tasks it names go first, in the order
 * given, until a run takes them. There is no other ordering rule.
 *
 * BLOCKING IS A STEP'S LOGIC (Alex, 2026-11-19, of not retrying a task nothing new has reached: "why can't that be logic in
 * one of the steps?"). A Pick reads its queue through `settleQueue`, which blocks each queued task one of the standard
 * reasons holds for and returns each blocked task whose reason has lapsed to the queue; a workflow's own step blocks with
 * `block`, or says so with its run's outcome (`RunOutcome.blocked`). The standard reasons: `BLOCK_AFTER_TRIES` failed
 * tries; it keeps flipping between two versions; nothing new since its last failed try. A page only counts what the notes
 * say (`taskSummaries`).
 *
 * A WORKFLOW THAT WORKS ON NO ITEM HAS ONE TASK A RUN, where it runs on its own trigger and has runs of its own (`steps.ts`
 * `tasksAreRuns`; Alex, 2026-11-21: "a workflow is a workflow"): its item is the run's id, made as the run starts
 * (`runStarted`), in progress while it goes, done when it succeeds, blocked when it fails or stands down, with why. A trigger
 * whose start its run limit refuses leaves no run waiting, so none is queued: its next turn tries again. One that runs as a
 * step of another's run has no tasks of its own: they are that workflow's, passing through it.
 *
 * NOTES ARE APPEND-ONLY. The engine appends every run's outcome, with its run, step and time ('outcome'), and its own kinds
 * below; a step or an agent appends its own through `appendTaskNote`. A run's agent is given its task's notes
 * (`notesForAgent`). Where tasks live is the task store's business (`storage/task-store.ts`).
 */
import { Data, Effect, pipe } from 'effect';
import type { TextStore } from './project';
import type { PickWakes } from './pick-wakes';
import type { EngineRecords } from './storage/engine-records';
import type { StepRecords } from './storage/step-records';
import type { StorageError } from './storage/storage-error';
import { AGENT_STEP_RAN, AGENT_TAKEN, MOVED_TO_FRONT, NEEDS_AN_AGENT, STATUS_KINDS, TRIES_START_AGAIN_KINDS, UNBLOCKED_INPUTS_CHANGED, type Listed, type NewNote, type NoteBy, type TaskNote, type TaskRef, type TaskState, type TaskStore } from './storage/task-store';

export { AGENT_STEP_RAN, AGENT_TAKEN, NEEDS_AN_AGENT, STOOD_DOWN_OUTCOME, TRIES_START_AGAIN_KINDS } from './storage/task-store';
export type { Listed, NoteBy, TaskNote, TaskRef, TaskState } from './storage/task-store';

export const TASK_STATUSES = ['queued', 'in progress', 'blocked', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** The kinds only the engine writes: a step's own note takes another. */
export const ENGINE_NOTE_KINDS: ReadonlyArray<string> = ['outcome', MOVED_TO_FRONT, AGENT_TAKEN, AGENT_STEP_RAN, ...Object.keys(STATUS_KINDS), 'waiter resumed'];

/** Failed tries of one workflow on one item after which a Pick blocks it: it gets no run again until someone returns it to the queue. */
export const BLOCK_AFTER_TRIES = 10;
/** Returns to an earlier text after which a Pick blocks a task as flipping between two versions. */
export const BLOCK_AFTER_RETURNS = 2;

/** The standard reasons a Pick blocks a task for, in the words its page shows. */
export const BLOCKED_NOTHING_NEW = 'nothing new since its last failed try';
export const BLOCKED_FLIPPING = 'it keeps flipping between two versions';
export const blockedAfterTries = (tries: number): string => `${tries} failed tries`;
export { UNBLOCKED_INPUTS_CHANGED };
/**
 * Why a task blocked for its failed tries went back to its queue: fewer count now, as when a release stops counting a kind
 * of run (0.6.2, a run an outside service failed). Its count stands, so the next failed try that brings it to
 * `BLOCK_AFTER_TRIES` blocks it again.
 */
export const UNBLOCKED_FEWER_TRIES = `fewer than ${BLOCK_AFTER_TRIES} failed tries count now`;

/**
 * WHAT A TASK RUNS ON NOW, as its workflow reads it (`WorkflowDeclaration.taskInputs`). Each outcome records the fingerprint
 * its run left the task with, so a Pick can tell a task nothing new has reached since its last failed try.
 */
export interface TaskInputs {
  /** Of everything a run reads for the task: its text, its stored result, the versions of the checks it must pass. */
  readonly fingerprint: string;
}

/**
 * A WORKFLOW'S LIST OF WORK, as one definition. Each line is a group of its list's items; `waits` are items it says no run
 * should start on, each group with the reason (`label`) and what it waits for (`on`): those are blocked with that reason
 * while the list says so.
 */
export interface PendingWork {
  readonly lines: ReadonlyArray<{ readonly label: string; readonly items: ReadonlyArray<string>; readonly title?: string; readonly outsideGap?: true }>;
  readonly waits: ReadonlyArray<{ readonly on: string; readonly label: string; readonly items: ReadonlyArray<string> }>;
}

/** A workflow's list of work: every item on its lines. */
export const listOf = (work: PendingWork): ReadonlyArray<string> => work.lines.flatMap((l) => l.items);

/** A task and the status it is in now. */
export interface TaskSummary {
  readonly id: number;
  readonly ref: TaskRef;
  readonly status: TaskStatus;
  /** Why it is in that status, in words: for a blocked task, the reason its page shows beside it. */
  readonly why: string;
  /** Failed tries since its count last started again, a run that stood down left out. */
  readonly tries: number;
  /** When it came to the status its notes leave it in, unix seconds. */
  readonly since: number;
  /** Whether the reorder call moved it to the front of its queue, and no run has taken it since. */
  readonly movedToFront: boolean;
  /** Whether a step or a person put it back in its queue (`requeue`, `reopen`), and its final check has not passed since. */
  readonly returned: boolean;
  /**
   * Why it needs an agent, in words, while it is marked so (`TaskState.needsAgent`): its Pick passes over it while no agent
   * is free for its workflow. None otherwise.
   */
  readonly needsAgent: string | null;
  readonly listed: Listed | null;
  /** What its notes say, for the rules that read them (`standardBlock`). */
  readonly noted: TaskState;
}

export class TaskStoreError extends Data.TaggedError('TaskStoreError')<{ readonly reason: string }> {}

const keyOf = (item: string) => item.toLowerCase();

// ---------------------------------------------------------------------------------------------------------------- pure

/** The lines removed (`-`) and added (`+`), with 2 lines around each and `@@ line N` before each run. Pure. */
export const lineDiff = (before: string, after: string): string => {
  if (before === after) return '';
  const a = before.split('\n');
  const b = after.split('\n');
  const common: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const ops: Array<{ readonly mark: ' ' | '-' | '+'; readonly text: string; readonly line: number }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { ops.push({ mark: ' ', text: a[i]!, line: i + 1 }); i += 1; j += 1; }
    else if (i < a.length && (j === b.length || common[i + 1]![j]! >= common[i]![j + 1]!)) { ops.push({ mark: '-', text: a[i]!, line: i + 1 }); i += 1; }
    else { ops.push({ mark: '+', text: b[j]!, line: i + 1 }); j += 1; }
  }
  const near = ops.map((_, k) => ops.slice(Math.max(0, k - 2), k + 3).some((o) => o.mark !== ' '));
  const out: string[] = [];
  ops.forEach((o, k) => {
    if (!near[k]) return;
    if (k === 0 || !near[k - 1]) out.push(`@@ line ${o.line}`);
    out.push(`${o.mark}${o.text}`);
  });
  return out.join('\n');
};

/** Notes after the task was last returned to its queue by a step or a person. */
const sinceReturned = (notes: ReadonlyArray<TaskNote>): ReadonlyArray<TaskNote> => {
  let returned = -1;
  notes.forEach((n, k) => { if (TRIES_START_AGAIN_KINDS.includes(n.kind)) returned = k; });
  return notes.slice(returned + 1);
};

/**
 * How often a task's text went back to the text it had two changes earlier (A→B→A), since it was last returned to its
 * queue: its texts in order, each change's before and after, a change that changed nothing left out. Pure.
 */
export const returnsToEarlierText = (notes: ReadonlyArray<TaskNote>): number => {
  const texts: string[] = [];
  for (const n of sinceReturned(notes)) {
    if (n.change === null) continue;
    for (const sha of [n.change.beforeSha, n.change.afterSha]) if (texts[texts.length - 1] !== sha) texts.push(sha);
  }
  return texts.filter((sha, i) => i >= 2 && texts[i - 2] === sha).length;
};

/** Fewer changes of its text than this cannot hold `BLOCK_AFTER_RETURNS` returns to an earlier one: its notes are not read. */
export const CHANGES_THAT_CAN_FLIP = BLOCK_AFTER_RETURNS + 1;

/** A task's status and why, from what its notes say and whether a run is on it. Pure. */
export const summarize = (input: { readonly state: TaskState; readonly running: boolean }): TaskSummary => {
  const { state, running } = input;
  const base = {
    id: state.id, ref: state.ref, tries: state.tries, since: state.since, listed: state.listed, noted: state,
    movedToFront: state.front !== null,
    returned: state.returned,
    needsAgent: state.needsAgent,
  };
  if (running) return { ...base, status: 'in progress', why: 'a run is on it now' };
  if (state.listed?.kind === 'wait') return { ...base, status: 'blocked', why: state.listed.label };
  if (state.status === 'done') return { ...base, status: 'done', why: state.why ?? 'its final check passed' };
  if (state.status === 'blocked') return { ...base, status: 'blocked', why: state.why ?? 'blocked by a step' };
  const said = state.kind === null ? 'not tried yet' : state.kind === 'outcome' ? `tried ${state.tries} time${state.tries === 1 ? '' : 's'}; the last: ${state.why}` : `${state.kind}: ${state.why}`;
  // A mark a later note of its own workflow left standing is said too: its Pick passes over it while no agent is free.
  const marked = state.needsAgent === null || state.kind === NEEDS_AN_AGENT ? said : `${said}; ${NEEDS_AN_AGENT}: ${state.needsAgent}`;
  return { ...base, status: 'queued', why: state.front === null ? marked : `moved to the front by hand; ${marked}` };
};

/** How many of a workflow's queued tasks need an agent, for one reason each, most tasks first. Pure. */
export const needsAgentReasons = (tasks: ReadonlyArray<TaskSummary>): ReadonlyArray<BlockedReason> => {
  const counts = new Map<string, number>();
  for (const t of tasks) if (t.status === 'queued' && t.needsAgent !== null) counts.set(t.needsAgent, (counts.get(t.needsAgent) ?? 0) + 1);
  return [...counts].map(([why, n]) => ({ why, tasks: n })).sort((a, b) => b.tasks - a.tasks || a.why.localeCompare(b.why));
};

/**
 * THE ONE ORDER OF A QUEUE: first in, first out, by when each task entered it (`TaskState.entered`), after the tasks the
 * reorder call moved to the front, the last moved first. Pure.
 */
export const queueOrder = (tasks: ReadonlyArray<TaskSummary>): ReadonlyArray<TaskSummary> =>
  tasks.filter((t) => t.status === 'queued').sort((a, b) =>
    (b.noted.front ?? 0) - (a.noted.front ?? 0) || a.noted.entered.at - b.noted.entered.at || a.noted.entered.note - b.noted.entered.note || a.id - b.id);

/**
 * THE STANDARD REASON A PICK BLOCKS A QUEUED TASK FOR, none where none holds: `BLOCK_AFTER_TRIES` failed tries; or nothing
 * new since its last failed try, where its workflow says what its tasks run on (`inputs`) and they are those its last
 * failed run left it with. Flipping is read from its notes (`returnsToEarlierText`). Pure.
 */
export const standardBlock = (task: TaskSummary, inputs: TaskInputs | undefined): string | null => {
  if (task.status !== 'queued') return null;
  if (task.tries >= BLOCK_AFTER_TRIES) return blockedAfterTries(task.tries);
  if (task.noted.kind === 'outcome' && inputs !== undefined && task.noted.inputs === inputs.fingerprint) return BLOCKED_NOTHING_NEW;
  return null;
};

/** Why a Pick passes over a task nothing new has reached since its last run, while no agent is free. */
export const NOTHING_NEW_SINCE_ITS_LAST_RUN = 'nothing new since its last run, which no agent could finish';

/**
 * WHY A PICK PASSES OVER A QUEUED TASK WHILE NO AGENT IS FREE (`steps.ts` `whyNoAgentIsFree`: none can be had, or every one
 * is in use), none where it takes it: it is marked as needing an agent
 * (`TaskSummary.needsAgent`), or nothing new has reached it since its last run (its inputs now are those its newest run's
 * outcome recorded, and no note has brought it new input since: `TaskState.lastRunInputs`). A run on it could only repeat
 * the steps that need no agent on what they already ran on, and stop at its agent step again. A task whose workflow
 * declares no inputs, or whose last run recorded none, is taken. Pure.
 */
export const passedOverWithoutAnAgent = (task: TaskSummary, inputs: TaskInputs | undefined): string | null => {
  if (task.status !== 'queued') return null;
  if (task.needsAgent !== null) return task.needsAgent;
  if (inputs !== undefined && task.noted.lastRunInputs !== null && task.noted.lastRunInputs === inputs.fingerprint) return NOTHING_NEW_SINCE_ITS_LAST_RUN;
  return null;
};

/**
 * Why a blocked task's reason has lapsed, none where it still holds: it was blocked for nothing new, and its inputs now are
 * not those it was blocked with; or for its failed tries, and fewer than `BLOCK_AFTER_TRIES` count now. Pure.
 */
export const blockLapsed = (task: TaskSummary, inputs: TaskInputs | undefined): string | null => {
  if (task.noted.status !== 'blocked') return null;
  if (task.noted.why === BLOCKED_NOTHING_NEW && (inputs === undefined || inputs.fingerprint !== task.noted.inputs)) return UNBLOCKED_INPUTS_CHANGED;
  if (task.noted.why !== null && /^\d+ failed tries$/.test(task.noted.why) && task.tries < BLOCK_AFTER_TRIES) return UNBLOCKED_FEWER_TRIES;
  return null;
};

/**
 * THE ORDER A PICK TAKES ITS OWN CANDIDATES IN, given in the workflow's own order: none blocked or in progress; those in
 * its queue first, in the queue's order (`queueOrder`), then the rest in the workflow's own. A task a step or a person
 * returned to the queue that the candidates do not hold is built by `fromItem`. `alsoLeaveOut` names items the workflow
 * knows are not to be taken. For a workflow whose Pick takes candidates of its own; one whose Pick takes the head of its
 * queue reads `queueOrder`. Pure.
 */
export const inPickOrder = <C>(input: {
  readonly candidates: ReadonlyArray<C>;
  readonly subjectOf: (c: C) => string;
  readonly tasks: ReadonlyArray<TaskSummary>;
  readonly fromItem?: (item: string) => C | null;
  readonly alsoLeaveOut?: ReadonlySet<string>;
}): ReadonlyArray<C> => {
  const byItem = new Map(input.tasks.map((t) => [keyOf(t.ref.item), t]));
  const place = new Map(queueOrder(input.tasks).map((t, i) => [keyOf(t.ref.item), i]));
  const leaveOut = new Set([...(input.alsoLeaveOut ?? [])].map(keyOf));
  const free = (item: string) => {
    const t = byItem.get(keyOf(item));
    return !leaveOut.has(keyOf(item)) && (t === undefined || t.status === 'queued' || t.status === 'done');
  };
  const given = new Set(input.candidates.map((c) => keyOf(input.subjectOf(c))));
  const fromItem = input.fromItem;
  const built = fromItem === undefined ? [] : input.tasks
    .filter((t) => t.returned && t.status === 'queued' && !given.has(keyOf(t.ref.item)) && free(t.ref.item))
    .flatMap((t) => { const c = fromItem(t.ref.item); return c === null ? [] : [{ c, item: t.ref.item }]; });
  const open = [...input.candidates.filter((c) => free(input.subjectOf(c))).map((c) => ({ c, item: input.subjectOf(c) })), ...built]
    .map((o, i) => ({ c: o.c, i, at: place.get(keyOf(o.item)) ?? Number.MAX_SAFE_INTEGER }));
  return open.sort((a, b) => a.at - b.at || a.i - b.i).map((o) => o.c);
};

/** A task's notes as its run's agent reads them: every note but an outcome, and its last 3 outcomes, newest last. Pure. */
export const notesText = (notes: ReadonlyArray<TaskNote>, limit = 4000): string => {
  const outcomes = notes.filter((n) => n.kind === 'outcome').slice(-3).map((n) => n.id);
  const lines = notes.filter((n) => n.kind !== 'outcome' || outcomes.includes(n.id)).map((n) => [
    `${new Date(n.at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${n.by.workflow ?? 'by hand'}${n.by.run === null ? '' : ` (run ${n.by.run}${n.by.step === null ? '' : `, step ${n.by.step}`})`}: ${n.kind}${n.about === null ? '' : ` (${n.about.workflow} ${n.about.item})`}. ${n.why}`,
    ...(n.change === null || n.change.diff === '' ? [] : ['```diff', n.change.diff, '```']),
  ].join('\n'));
  const kept: string[] = [];
  let size = 0;
  for (let k = lines.length - 1; k >= 0 && size + lines[k]!.length <= limit; k -= 1) { kept.unshift(lines[k]!); size += lines[k]!.length + 2; }
  return kept.join('\n\n');
};

/** How many of a workflow's tasks are blocked for one reason. */
export interface BlockedReason {
  readonly why: string;
  readonly tasks: number;
}

/**
 * WHY A WORKFLOW'S BLOCKED TASKS ARE BLOCKED, most tasks first: a count for each reason, so a page says the reason beside
 * the number. Reasons that differ only by a count or by which task is waited on are one reason. Pure.
 */
export const blockedReasons = (tasks: ReadonlyArray<TaskSummary>): ReadonlyArray<BlockedReason> => {
  const reason = (t: TaskSummary) => (/^\d+ failed tries$/.test(t.why) ? `${BLOCK_AFTER_TRIES} or more failed tries` : t.noted.about !== null && t.noted.status === 'blocked' ? `waits on a task of ${t.noted.about.workflow}` : t.why);
  const counts = new Map<string, number>();
  for (const t of tasks) if (t.status === 'blocked') counts.set(reason(t), (counts.get(reason(t)) ?? 0) + 1);
  return [...counts].map(([why, n]) => ({ why, tasks: n })).sort((a, b) => b.tasks - a.tasks || a.why.localeCompare(b.why));
};

/** A workflow's tasks counted by status: every status, a zero as much as any other, so they add up to its tasks. Pure. */
export const statusCounts = (tasks: ReadonlyArray<TaskSummary>): Readonly<Record<TaskStatus, number>> =>
  Object.fromEntries(TASK_STATUSES.map((s) => [s, tasks.filter((t) => t.status === s).length])) as Record<TaskStatus, number>;

// -------------------------------------------------------------------------------------------------------------- stored

/** The task queue of one project: the rules above applied to its stored tasks, every write waking the Picks it can change. */
export const makeTasks = (deps: {
  readonly store: TaskStore;
  readonly engine: EngineRecords;
  readonly stepRecords: StepRecords;
  readonly wakes: PickWakes;
  readonly texts: TextStore;
}) => {
  const { store, wakes } = deps;

  /** A note can change what its workflow's Pick can claim; the wake reaches it once this write has committed, once per workflow. */
  const appended = (notes: ReadonlyArray<NewNote>, ids: ReadonlyArray<number | null>): void => {
    const woken = new Map<string, string>();
    notes.forEach((n, k) => { if (ids[k] !== null && !woken.has(n.task.workflow)) woken.set(n.task.workflow, n.kind); });
    for (const [workflow, kind] of woken) wakes.wakePicksOf(workflow, `a note on one of its tasks: ${kind}`);
  };

  /** A write a step asks for: it fails, typed, rather than going missing. */
  const inStore = (notes: ReadonlyArray<NewNote>): Effect.Effect<ReadonlyArray<number | null>, TaskStoreError> => Effect.suspend(() => {
    if (notes.length === 0) return Effect.succeed([]);
    if (!store.writable()) return Effect.fail(new TaskStoreError({ reason: 'no task store is open: a test names one' }));
    return pipe(
      store.append(notes),
      Effect.mapError((e) => new TaskStoreError({ reason: e.reason })),
      Effect.tap((ids) => Effect.sync(() => appended(notes, ids))),
    );
  });

  /** A write the engine makes as a run ends or a list is read: it never fails what it records, and says when it could not. */
  const engineWrite = <A>(what: string, write: Effect.Effect<A, StorageError>): Effect.Effect<A | null> =>
    !store.writable() ? Effect.succeed(null) : Effect.catchTag(write, 'StorageError', (e) => Effect.as(Effect.logError(`[tasks] ${what}: ${e.reason}`), null));

  const storeText = (text: string, what: string): Effect.Effect<string, TaskStoreError> =>
    Effect.try({ try: () => deps.texts.write(text), catch: (e) => new TaskStoreError({ reason: `${what} could not be stored: ${e instanceof Error ? e.message : String(e)}` }) });

  /** Appends a note of a step's or an agent's own. A change stores both texts by hash, with the diff between them. */
  const appendTaskNote = (input: {
    readonly task: TaskRef;
    readonly by: NoteBy;
    readonly kind: string;
    readonly why: string;
    readonly about?: TaskRef;
    readonly aboutSha?: string;
    readonly change?: { readonly before: string; readonly after: string; readonly flags: string };
  }): Effect.Effect<TaskNote, TaskStoreError> => Effect.gen(function* () {
    if (ENGINE_NOTE_KINDS.includes(input.kind)) return yield* Effect.fail(new TaskStoreError({ reason: `'${input.kind}' is a kind only the engine writes` }));
    const change = input.change === undefined ? undefined : {
      beforeSha: yield* storeText(input.change.before, 'the texts'), afterSha: yield* storeText(input.change.after, 'the texts'), flags: input.change.flags, diff: lineDiff(input.change.before, input.change.after),
    };
    const now = Date.now() / 1000;
    const note: NewNote = { task: input.task, by: input.by, kind: input.kind, why: input.why, ...(input.about === undefined ? {} : { about: input.about }), ...(input.aboutSha === undefined ? {} : { aboutSha: input.aboutSha }), ...(change === undefined ? {} : { change }) };
    const [id] = yield* inStore([note]);
    return {
      id: id ?? 0, task: input.task, at: now, kind: input.kind, by: input.by, why: input.why, about: input.about ?? null, aboutSha: input.aboutSha ?? null, finished: null, inputSha: null, inputs: null, change: change ?? null,
    };
  });

  /** A stored text a note's change names, checked against its hash. */
  const noteText = (sha: string): Effect.Effect<string, TaskStoreError> =>
    Effect.try({ try: () => deps.texts.read(sha), catch: (e) => new TaskStoreError({ reason: `text ${sha} could not be read: ${e instanceof Error ? e.message : String(e)}` }) });

  /**
   * PUTS A TASK BACK IN ITS QUEUE, done or blocked or not: it joins the back, and its count of failed tries starts again.
   * `input` is new text for its next run, stored by hash and read with `noteText(note.inputSha)`.
   */
  const requeue = (input: { readonly task: TaskRef; readonly by: NoteBy; readonly why: string; readonly input?: string; readonly about?: TaskRef }): Effect.Effect<void, TaskStoreError> =>
    Effect.gen(function* () {
      const inputSha = input.input === undefined ? undefined : yield* storeText(input.input, 'the input');
      yield* inStore([{ task: input.task, by: input.by, kind: 'queued', why: input.why, ...(input.about === undefined ? {} : { about: input.about }), ...(inputSha === undefined ? {} : { inputSha }) }]);
    });

  /**
   * BLOCKS A TASK: a step's decision that no run should start on it, with the reason in words, until a step or a person
   * puts it back (`requeue`). `inputs` is what it ran on when it was blocked, where the reason is that nothing is new.
   */
  const block = (input: { readonly task: TaskRef; readonly by: NoteBy; readonly why: string; readonly about?: TaskRef; readonly inputs?: string }): Effect.Effect<void, TaskStoreError> =>
    Effect.asVoid(inStore([{ task: input.task, by: input.by, kind: 'blocked', why: input.why, ...(input.about === undefined ? {} : { about: input.about }), ...(input.inputs === undefined ? {} : { inputs: input.inputs }) }]));

  /**
   * Another task's work is needed first: `task` goes back to its queue, done or not, and `waiting` is blocked on it until it
   * finishes, when it goes back to its own (`appendOutcome`). Both get a note.
   */
  const reopen = (input: { readonly task: TaskRef; readonly waiting: TaskRef; readonly by: NoteBy; readonly why: string }): Effect.Effect<void, TaskStoreError> =>
    Effect.asVoid(inStore([
      { task: input.task, by: input.by, kind: 'queued', why: input.why, about: input.waiting },
      { task: input.waiting, by: input.by, kind: 'blocked', why: `waits on ${input.task.workflow} ${input.task.item}: ${input.why}`, about: input.task },
    ]));

  /**
   * THE ESCAPE HATCH: moves tasks of one workflow to the front of its queue, in the order given, ahead of every task moved
   * before. Each keeps its place there until a run takes it. An item that is no task of the workflow now is named, not made.
   */
  const moveToFront = (input: { readonly workflow: string; readonly items: ReadonlyArray<string>; readonly by: NoteBy; readonly why: string }): Effect.Effect<{ readonly moved: ReadonlyArray<string>; readonly notItsTasks: ReadonlyArray<string> }, TaskStoreError> =>
    Effect.gen(function* () {
      const states = yield* Effect.mapError(store.statesOf(input.workflow), (e) => new TaskStoreError({ reason: e.reason }));
      const own = new Map(states.map((s) => [keyOf(s.ref.item), s.ref.item]));
      const named = [...new Map(input.items.map((item) => [keyOf(item), item])).values()];
      const moved = named.flatMap((item) => { const stored = own.get(keyOf(item)); return stored === undefined ? [] : [stored]; });
      // The last note written is the first in the queue, so they are written last first.
      yield* inStore([...moved].reverse().map((item) => ({ task: { workflow: input.workflow, item }, by: input.by, kind: MOVED_TO_FRONT, why: input.why })));
      return { moved, notItsTasks: named.filter((item) => !own.has(keyOf(item))) };
    });

  /**
   * WHAT BECAME OF ONE ITEM WHEN ITS RUN ENDED, on its task, with the run and the step it ended on. `blocked` is why the
   * run's step blocked it, where it did. One that finished the task returns every task blocked waiting on it to its queue.
   * Run again on a resume, it keeps the first.
   */
  const appendOutcome = (r: { readonly workflow: string; readonly run: string; readonly subject: string | null; readonly outcome: string; readonly finished: boolean; readonly inputs: string | null; readonly blocked: string | null }): Effect.Effect<void> => Effect.gen(function* () {
    const item = r.subject ?? (yield* engineWrite(`the item of run ${r.run}`, deps.stepRecords.subjectOfRun(r.run)));
    if (item === null) return;
    const task = { workflow: r.workflow, item };
    const by = { workflow: r.workflow, run: r.run, step: (yield* engineWrite(`the step of run ${r.run}`, deps.stepRecords.stepOfRun(r.run)))?.step ?? null };
    const done = yield* engineWrite(`outcome of run ${r.run}`, store.appendOutcome({
      task, by, why: r.outcome, finished: r.finished, inputs: r.inputs, blocked: r.blocked,
      resumedWhy: () => `${r.workflow} ${item} finished (${r.outcome}), so this goes back to its queue`,
    }));
    if (done === null || !done.appended) return;
    wakes.wakePicksOf(r.workflow, 'a note on one of its tasks: outcome');
    for (const w of done.resumed) wakes.wakePicksOf(w.workflow, 'a note on one of its tasks: queued');
  });

  /**
   * WHERE A WORKFLOW'S LIST PUTS EACH OF ITS ITEMS NOW: the engine's one reading of it, which makes its tasks
   * (`TaskStore.recordListing`, where the two kinds of list are written down). `everyItem`: the list is every item it has,
   * done or not; otherwise only its work left.
   */
  const recordListing = (input: { readonly workflow: string; readonly work: PendingWork; readonly everyItem: boolean; readonly readAt?: number }): Effect.Effect<void> => Effect.gen(function* () {
    const at = new Map<string, { readonly item: string; readonly listed: Listed }>();
    for (const l of input.work.lines) for (const item of l.items) at.set(keyOf(item), { item, listed: { kind: 'line', label: l.label } });
    for (const w of input.work.waits) for (const item of w.items) at.set(keyOf(item), { item, listed: { kind: 'wait', label: w.label, on: w.on } });
    const recorded = yield* engineWrite(`the list of ${input.workflow}`, store.recordListing({
      workflow: input.workflow, listed: [...at.values()], everyItem: input.everyItem, readAt: input.readAt ?? Date.now() / 1000, by: { workflow: input.workflow, run: null, step: null },
    }));
    // An item new to the list, or listed again, is work its Pick may claim; the list read again with the same items wakes nothing.
    if (recorded?.fresh === true) wakes.wakePicksOf(input.workflow, 'an item new to its list');
  });

  /**
   * The items each workflow's unfinished runs are on now, lower case; a run named in `excludingRun` is left out. Each run's
   * own id is among them too: the item of a run's own task (`runStarted`), which no other workflow names.
   */
  const itemsRunningNow = (excludingRun?: string): Effect.Effect<ReadonlyMap<string, ReadonlySet<string>>, StorageError> =>
    Effect.gen(function* () {
      const out = new Map<string, Set<string>>();
      for (const r of yield* deps.engine.unfinishedRuns()) {
        if (r.run === excludingRun) continue;
        const items = out.get(r.workflow) ?? new Set<string>();
        out.set(r.workflow, items.add(keyOf(r.run)));
        const subject = yield* deps.stepRecords.subjectOfRun(r.run);
        if (subject !== null) items.add(keyOf(subject));
      }
      return out;
    });

  /**
   * A RUN'S OWN TASK, for a workflow whose tasks are its runs (`steps.ts` `tasksAreRuns`): made as its trigger starts the run,
   * its item the run's id, with a `queued` note, so it is its workflow's task (`TaskState.returned`) and in progress while
   * the run is going. Its outcome makes it done, or blocked with why (`appendOutcome`). A run resumed after a restart starts
   * again here and finds its task made. It wakes no Pick: no Pick claims a run's own task (the engine has its queue counted).
   */
  const runStarted = (r: { readonly workflow: string; readonly run: string }): Effect.Effect<void> => Effect.gen(function* () {
    const task = { workflow: r.workflow, item: r.run };
    const made = yield* engineWrite(`the task of run ${r.run}`, store.taskId(task));
    if (made !== null) return;
    yield* engineWrite(`the task of run ${r.run}`, store.append([{ task, by: { workflow: r.workflow, run: r.run, step: null }, kind: 'queued', why: 'its trigger started a run' }]));
  });

  /**
   * EACH TASK'S INPUTS AS ITS WORKFLOW LAST READ THEM (`steps.ts` `readTaskInputs`, at each Pick), by item in lower case:
   * what `settleQueue` blocks a task with nothing new by.
   */
  const inputsRead = new Map<string, ReadonlyMap<string, TaskInputs>>();
  const recordTaskInputs = (workflow: string, inputs: ReadonlyMap<string, TaskInputs>): void => { inputsRead.set(workflow, inputs); };
  /** Why its Pick passes over a task while no agent can be had (`passedOverWithoutAnAgent`), by its inputs as its workflow last read them. */
  const passedOverNow = (task: TaskSummary): string | null => passedOverWithoutAnAgent(task, inputsRead.get(task.ref.workflow)?.get(keyOf(task.ref.item)));

  /** Every task of a workflow and the status it is in now. `running` is for a test. */
  const taskSummaries = (input: { readonly workflow: string; readonly excludingRun?: string; readonly running?: ReadonlyMap<string, ReadonlySet<string>> }): Effect.Effect<ReadonlyArray<TaskSummary>, StorageError> => Effect.gen(function* () {
    const states = yield* store.statesOf(input.workflow);
    const running = (input.running ?? (yield* itemsRunningNow(input.excludingRun))).get(input.workflow);
    return states.map((state) => summarize({ state, running: running?.has(keyOf(state.ref.item)) === true }));
  });

  /**
   * THE STANDARD BLOCKING, RUN BY THE STEP THAT PICKS, before it reads its queue: each queued task a standard reason holds
   * for is blocked with it (`standardBlock`, and flipping, read from the notes of a task with enough changes to flip), and
   * each blocked task whose reason has lapsed goes back to the queue (`blockLapsed`). `by` is the Pick. Returns the
   * workflow's tasks as that leaves them, another run's left in progress and `excludingRun`'s own free.
   */
  const settleQueue = (input: { readonly workflow: string; readonly by: NoteBy; readonly excludingRun?: string }): Effect.Effect<ReadonlyArray<TaskSummary>, StorageError> => Effect.gen(function* () {
    const tasks = yield* taskSummaries({ workflow: input.workflow, ...(input.excludingRun === undefined ? {} : { excludingRun: input.excludingRun }) });
    if (!store.writable()) return tasks;
    const inputs = inputsRead.get(input.workflow);
    const notes: NewNote[] = [];
    const settled: TaskSummary[] = [];
    for (const t of tasks) {
      const own = inputs?.get(keyOf(t.ref.item));
      if (t.status === 'queued') {
        const flips = t.noted.changes < CHANGES_THAT_CAN_FLIP ? 0 : returnsToEarlierText(yield* store.notes(t.ref));
        const why = flips >= BLOCK_AFTER_RETURNS ? BLOCKED_FLIPPING : standardBlock(t, own);
        if (why !== null) {
          notes.push({ task: t.ref, by: input.by, kind: 'blocked', why, ...(t.noted.inputs === null ? {} : { inputs: t.noted.inputs }) });
          settled.push({ ...t, status: 'blocked', why });
          continue;
        }
      }
      const lapsed = t.status === 'blocked' ? blockLapsed(t, own) : null;
      if (lapsed !== null) {
        notes.push({ task: t.ref, by: input.by, kind: 'unblocked', why: lapsed });
        // A lapsed block for nothing new keeps the place it held: `entered` passes over its note (`sqlite-store.ts`).
        settled.push({ ...t, status: 'queued', why: lapsed, since: Date.now() / 1000 });
        continue;
      }
      settled.push(t);
    }
    if (notes.length === 0) return tasks;
    const written = yield* Effect.result(store.append(notes));
    // Unwritten, nothing was settled: the tasks stand as they were read, and the next Pick tries again.
    if (written._tag === 'Failure') return yield* Effect.as(Effect.logError(`[tasks] ${input.workflow}: its queue could not be settled: ${written.failure.reason}`), tasks);
    return settled;
  });

  /** One task's status now, and why; a task no workflow has named yet is queued. */
  const statusOf = (task: TaskRef): Effect.Effect<TaskSummary, StorageError> => Effect.gen(function* () {
    const state = (yield* store.state(task)) ?? { id: 0, ref: task, listed: null, status: 'queued' as const, why: null, kind: null, since: Date.now() / 1000, note: 0, entered: { at: Date.now() / 1000, note: 0 }, front: null, tries: 0, inputs: null, about: null, changes: 0, returned: false, needsAgent: null, lastRunInputs: null };
    return summarize({ state, running: (yield* itemsRunningNow()).get(task.workflow)?.has(keyOf(task.item)) === true });
  });

  /** What a run's agent is told of its own task: its notes, as `notesText` words them; empty with none, or with no store. */
  const notesForAgent = (task: TaskRef): Effect.Effect<string, StorageError> => (store.writable() ? Effect.map(store.notes(task), (notes) => notesText(notes)) : Effect.succeed(''));

  /**
   * MARKS A TASK AS NEEDING AN AGENT, by the run on it that found no agent it could claim, or could no longer use the one it
   * held (`steps.ts` `claimAgentsOrEnd`, `beforeAgentCall`): the note puts it at the back of its queue, and its Pick passes
   * over it while no agent is free. Whether it was written: with no store, or a write that failed, the run ends all the same.
   */
  const markNeedsAgent = (input: { readonly task: TaskRef; readonly by: NoteBy; readonly why: string }): Effect.Effect<boolean> =>
    Effect.map(engineWrite(`the mark that ${input.task.workflow} ${input.task.item} needs an agent`, store.append([{ task: input.task, by: input.by, kind: NEEDS_AN_AGENT, why: input.why }])), (ids) => ids !== null);

  /**
   * Whether a task is one its workflow's Pick reads: on its list, or returned to its queue by a step or a person. A mark on
   * any other is on a task no Pick passes over.
   */
  const readByItsPick = (task: TaskRef): Effect.Effect<boolean, StorageError> =>
    Effect.map(store.state(task), (s) => s !== null && s.status !== 'removed' && (s.listed !== null || s.returned));

  /** After a run on a task marked as needing an agent took an agent for it: the mark has done its work, and clears. */
  const agentTaken = (input: { readonly task: TaskRef; readonly by: NoteBy }): Effect.Effect<void> => Effect.gen(function* () {
    const state = yield* engineWrite(`the state of ${input.task.workflow} ${input.task.item}`, store.state(input.task));
    if (state === null || state.needsAgent === null) return;
    yield* engineWrite(`the end of the mark on ${input.task.workflow} ${input.task.item}`, store.append([{ task: input.task, by: input.by, kind: AGENT_TAKEN, why: `${input.by.step ?? 'a run'} took an agent for it` }]));
  });

  return {
    appendTaskNote, noteText, requeue, block, reopen, moveToFront, appendOutcome, recordListing, recordTaskInputs,
    taskNotes: store.notes, taskIdOf: store.taskId, itemsRunningNow, taskSummaries, settleQueue, statusOf, notesForAgent,
    markNeedsAgent, readByItsPick, agentTaken, passedOverNow, runStarted,
  };
};

export type Tasks = ReturnType<typeof makeTasks>;

