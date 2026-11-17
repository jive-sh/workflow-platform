/**
 * TASKS: ONE UNIQUE UNIT OF WORK, a workflow and its item, with its own append-only notes, and the bucket it stands in.
 *
 * Alex, 2026-11-06: "we should be thinking about a job or a task as a unique unit of work and many of these are assigned to
 * different buckets on a workflow. The note belongs to a task and all tasks have their own append only notes log." The
 * engine creates a task the first time a workflow lists, picks or records an item, and gives it a stable id; a reference is
 * `{ workflow, item }`, the item matched in any case.
 *
 * A WORKFLOW DECLARES ONLY its items (its list of work), each run's outcome (`defineWorkflow`'s `outcomes`), and when a
 * task waits on another (`reopen`). Every bucket is derived, never stored: from a task's notes, the line its workflow's list
 * last put it on, and the runs going now (`summarize`), in this order:
 *
 *   running  a run of its workflow is on it;
 *   done     its workflow's list no longer holds it and no reopen is open;
 *   waiting  its list names it as waiting on something, or it waits on another task not yet done (`reopen`);
 *   held   `hold` held it, or its text went back to an earlier one `HOLD_AFTER_RETURNS` times, since its last release;
 *   stuck    run over `STUCK_AFTER_RUNS` times with no success since its last success, release or reopen;
 *   waiting  its last run, not a stand-down, left it with the inputs it has now (`TaskInputs`), and no note opened it since;
 *   queued  the rest, picked in `queueRank`'s order: a task the project marks urgent first, then one reopened or given new
 *            input by another workflow or step, until a run has tried it with that input.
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
import type { Listed, NewNote, NoteBy, TaskFacts, TaskNote, TaskRef, TaskStore } from './storage/task-store';

export type { Listed, NoteBy, TaskFacts, TaskNote, TaskRef } from './storage/task-store';

export const BUCKETS = ['queued', 'running', 'waiting', 'stuck', 'held', 'done'] as const;
export type Bucket = (typeof BUCKETS)[number];

/** Each bucket in the page's words. */
export const BUCKET_WORDS: Readonly<Record<Bucket, string>> = {
  queued: 'queued', running: 'running', waiting: 'waiting', stuck: 'stuck', held: 'held', done: 'done',
};

/** The kinds only the engine writes. */
export const ENGINE_NOTE_KINDS = ['outcome', 'reopened', 'new input', 'waits on', 'resumed', 'waiter resumed', 'released', 'held'] as const;

/**
 * The kinds that open a task again and put it at the front of its workflow's queue, its count of runs started again: another
 * task reopened it, a workflow or step gave it new input, or the task it waited on finished, so what it needed has changed.
 */
const OPENING_KINDS: ReadonlyArray<string> = ['reopened', 'new input', 'resumed'];

/** Runs of one workflow on one item with no success after which it is stuck: it gets no agent again until released. */
export const STUCK_AFTER_RUNS = 10;
/** Returns to an earlier text after which a task is held from automatic edits. */
export const HOLD_AFTER_RETURNS = 2;

/** The lines its buckets put a task on in the workflow's list as the page draws it. */
export const STUCK_LINE = `stuck: no success in over ${STUCK_AFTER_RUNS} runs`;
export const HELD_LINE = 'held: undone and redone, or held by a step';
export const REOPENED_LINE = 'reopened by another task, outside this phase\'s gap';
export const WAITING_ON_A_TASK = { on: 'another task', label: 'waiting on another task' } as const;
export const WAITING_ON_INPUTS = { on: 'its inputs', label: 'waits for its inputs to change' } as const;

/**
 * WHAT A TASK RUNS ON NOW, as its workflow reads it (`WorkflowDeclaration.taskInputs`). Each outcome records the fingerprint
 * its run left the task with, so a task is not run again until its inputs or its notes change.
 */
export interface TaskInputs {
  /** Of everything a run reads for the task: its text, its stored result, the versions of the checks it must pass. */
  readonly fingerprint: string;
}

/** The outcome of a run that stood down for its workflow's budget: no agent was called, so it is no try. */
export const STOOD_DOWN_OUTCOME = 'stood down';

/**
 * WHAT A WORKFLOW HAS TO DO, as one definition, and what a dashboard draws for it. Each line is a group of its list's items,
 * and its items are the workflow's list: the trigger starts runs on exactly them and Pick takes from them. Alex, 2026-11-04:
 * "it's totally unintuitive that you're displaying these numbers as gaps in the phase, then they don't count as work to be
 * done".
 *
 * The one way off a list: an item that truly waits on a person's decision or on another job is a `waits` line naming what it
 * waits for. Running out of tries, or an agent saying it cannot, is neither: the item stays, and its failures go to the next
 * try.
 */
export interface PendingWork {
  /** `outsideGap`: a line of tasks its workflow does not list, reopened by another task, not counted in its phase's gap. */
  readonly lines: ReadonlyArray<{ readonly label: string; readonly items: ReadonlyArray<string>; readonly title?: string; readonly outsideGap?: true }>;
  readonly waits: ReadonlyArray<{ readonly on: string; readonly label: string; readonly items: ReadonlyArray<string> }>;
  /** Items its queue takes after every other it lists (`queueRank`). */
  readonly last?: ReadonlyArray<string>;
}

/** A workflow's list of work: every item on its lines. */
export const listOf = (work: PendingWork): ReadonlyArray<string> => work.lines.flatMap((l) => l.items);

/** A task and the bucket it is in now. */
export interface TaskSummary {
  readonly id: number;
  readonly ref: TaskRef;
  readonly bucket: Bucket;
  /** Why it is in that bucket, in words. */
  readonly why: string;
  /** Runs since its last success, release or reopen, a run that stood down for its budget left out. */
  readonly tries: number;
  readonly lastTryAt: number | null;
  readonly lastOutcome: string | null;
  /** Whether another task reopened it, or a workflow or step gave it new input, and it has not finished since. */
  readonly reopened: boolean;
  /** Whether it goes to the front of its workflow's queue: reopened or given new input, and no run has tried it since. */
  readonly front: boolean;
  /** Whether the project's rule marks it urgent (`TaskRules.urgent`): first in the queue. */
  readonly urgent: boolean;
  /** Whether its last run, not a stand-down, left it with the inputs it has now, and no note opened it since: it waits for them to change. */
  readonly unchanged: boolean;
  readonly listed: Listed | null;
}

/** What a project adds to the queue's rules. */
export interface TaskRules {
  /** A task its notes make urgent, which its queue takes before every other. */
  readonly urgent: (notes: ReadonlyArray<TaskNote>) => boolean;
}

export class TaskStoreError extends Data.TaggedError('TaskStoreError')<{ readonly reason: string }> {}

const keyOf = (item: string) => item.toLowerCase();
const sameTask = (a: TaskRef, b: TaskRef) => a.workflow === b.workflow && keyOf(a.item) === keyOf(b.item);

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

const lastAt = (notes: ReadonlyArray<TaskNote>, test: (n: TaskNote) => boolean): number | null => {
  for (let k = notes.length - 1; k >= 0; k -= 1) if (test(notes[k]!)) return notes[k]!.at;
  return null;
};

/** Notes after the task's last release. */
const sinceRelease = (notes: ReadonlyArray<TaskNote>): ReadonlyArray<TaskNote> => {
  const released = notes.map((n) => n.kind).lastIndexOf('released');
  return notes.slice(released + 1);
};

/**
 * How often a task's text went back to the text it had two changes earlier (A→B→A), since its last release: its texts in
 * order, each change's before and after, a change that changed nothing left out. Pure.
 */
export const returnsToEarlierText = (notes: ReadonlyArray<TaskNote>): number => {
  const texts: string[] = [];
  for (const n of sinceRelease(notes)) {
    if (n.change === null) continue;
    for (const sha of [n.change.beforeSha, n.change.afterSha]) if (texts[texts.length - 1] !== sha) texts.push(sha);
  }
  return texts.filter((sha, i) => i >= 2 && texts[i - 2] === sha).length;
};

/** Whether a task's reopen or new input is still open: after its last finished outcome. Pure. */
const openReopen = (notes: ReadonlyArray<TaskNote>): boolean => {
  // By the notes' order, as `atFront`, not their times: two notes written in one millisecond tie on time.
  let opened = -1;
  let finished = -1;
  notes.forEach((n, k) => { if (OPENING_KINDS.includes(n.kind)) opened = k; if (n.kind === 'outcome' && n.finished === true) finished = k; });
  return opened >= 0 && opened > finished;
};

/** Whether a task is at the front of its queue: reopened or given new input after its last run's outcome. Pure. */
const atFront = (notes: ReadonlyArray<TaskNote>): boolean => {
  let opened = -1;
  let tried = -1;
  notes.forEach((n, k) => { if (OPENING_KINDS.includes(n.kind)) opened = k; if (n.kind === 'outcome') tried = k; });
  return opened > tried;
};

/** A task's newest outcome, and whether a note opened it again after it, by the notes' order. Pure. */
const newestOutcome = (notes: ReadonlyArray<TaskNote>): { readonly outcome: TaskNote | null; readonly openedSince: boolean } => {
  let openedSince = false;
  for (let k = notes.length - 1; k >= 0; k -= 1) {
    const n = notes[k]!;
    if (OPENING_KINDS.includes(n.kind)) openedSince = true;
    if (n.kind === 'outcome') return { outcome: n, openedSince };
  }
  return { outcome: null, openedSince };
};

/**
 * Whether its newest outcome left the task as it found it: no note opened it since, and its inputs now are those its run took
 * it with. Never for a workflow that declares no task inputs. Pure.
 */
const inputsUnchanged = (newest: ReturnType<typeof newestOutcome>, inputs: TaskInputs | undefined): boolean =>
  inputs !== undefined && newest.outcome !== null && !newest.openedSince && newest.outcome.inputs === inputs.fingerprint;

/** Done: off its workflow's list, no run on it and no reopen open. Pure. */
export const isDone = (facts: Pick<TaskFacts, 'listed' | 'notes'>, running: boolean): boolean =>
  !running && facts.listed === null && !openReopen(facts.notes);

/** The other tasks this one waits on and has not been resumed from, oldest first. Pure. */
export const openWaits = (notes: ReadonlyArray<TaskNote>): ReadonlyArray<TaskRef> => {
  const open: TaskRef[] = [];
  for (const n of notes) {
    if (n.about === null) continue;
    if (n.kind === 'waits on' && !open.some((o) => sameTask(o, n.about!))) open.push(n.about);
    if (n.kind === 'resumed') {
      const at = open.findIndex((o) => sameTask(o, n.about!));
      if (at >= 0) open.splice(at, 1);
    }
  }
  return open;
};

/** A task's bucket and why, from its facts, whether a run is on it, and whether each task it waits on is done. Pure. */
export const summarize = (input: { readonly facts: TaskFacts; readonly running: boolean; readonly done: (task: TaskRef) => boolean; readonly rules: TaskRules; readonly inputs?: TaskInputs }): TaskSummary => {
  const { facts, running } = input;
  const notes = facts.notes;
  const reset = Math.max(
    lastAt(notes, (n) => n.kind === 'outcome' && n.finished === true) ?? -Infinity,
    lastAt(notes, (n) => n.kind === 'released' || OPENING_KINDS.includes(n.kind)) ?? -Infinity,
  );
  const tried = notes.filter((n) => n.kind === 'outcome' && n.finished !== true && n.why !== STOOD_DOWN_OUTCOME && n.at > reset);
  const newest = tried[tried.length - 1];
  const reopened = openReopen(notes);
  const front = atFront(notes);
  const latest = newestOutcome(notes);
  // A stand-down is no try, and a finished task is done: neither waits on its inputs here.
  const unchanged = inputsUnchanged(latest, input.inputs) && latest.outcome!.why !== STOOD_DOWN_OUTCOME && latest.outcome!.finished !== true;
  const base = { id: facts.id, ref: facts.ref, tries: tried.length, lastTryAt: newest?.at ?? null, lastOutcome: newest?.why ?? null, reopened, front, urgent: input.rules.urgent(notes), unchanged, listed: facts.listed };
  if (running) return { ...base, bucket: 'running', why: 'a run is on it now' };
  if (isDone(facts, false)) return { ...base, bucket: 'done', why: 'its workflow\'s list no longer holds it' };
  if (facts.listed?.kind === 'wait') return { ...base, bucket: 'waiting', why: `waits on ${facts.listed.on}: ${facts.listed.label}` };
  const waitingOn = openWaits(notes).filter((t) => !input.done(t));
  if (waitingOn.length > 0) return { ...base, bucket: 'waiting', why: `waits on ${waitingOn.map((t) => `${t.workflow} ${t.item}`).join(', ')}` };
  const held = sinceRelease(notes).filter((n) => n.kind === 'held');
  if (held.length > 0) return { ...base, bucket: 'held', why: held[held.length - 1]!.why };
  const returns = returnsToEarlierText(notes);
  if (returns >= HOLD_AFTER_RETURNS) return { ...base, bucket: 'held', why: `its text went back to an earlier one ${returns} times (A→B→A); nothing changes it until it is released` };
  if (tried.length > STUCK_AFTER_RUNS) return { ...base, bucket: 'stuck', why: `${tried.length} runs with no success since its last` };
  if (unchanged) return { ...base, bucket: 'waiting', why: `${WAITING_ON_INPUTS.label}: its last run (${latest.outcome!.why}) left it with the inputs it has now` };
  const opening = [...notes].reverse().find((n) => OPENING_KINDS.includes(n.kind));
  return { ...base, bucket: 'queued', why: front && opening !== undefined ? `front of the queue, ${opening.kind}: ${opening.why}` : reopened ? 'reopened by another task' : tried.length === 0 ? 'not tried yet' : `tried ${tried.length} times` };
};

/**
 * THE ONE ORDER OF A QUEUE, before the workflow's own: an urgent task; then a task reopened or given new input and not tried
 * since; then every other, one its workflow lists last (`Listed.last`) after every one it does not, and within each, one not
 * tried since its last success before one tried, the oldest try first. Negative when `a` goes first; a task with no summary
 * is one never tried. Pure.
 */
export const queueRank = (a: TaskSummary | undefined, b: TaskSummary | undefined): number => {
  const group = (t: TaskSummary | undefined) => {
    if (t?.urgent === true) return 0;
    if (t?.front === true) return 1;
    const last = t?.listed?.kind === 'line' && t.listed.last === true ? 2 : 0;
    return 2 + last + ((t?.tries ?? 0) === 0 ? 0 : 1);
  };
  const tried = (g: number) => g === 3 || g === 5;
  return group(a) - group(b) || (tried(group(a)) ? (a!.lastTryAt ?? 0) - (b!.lastTryAt ?? 0) : 0);
};

/**
 * THE ORDER A PICK TAKES ITS CANDIDATES IN, given in the workflow's own order: none running, stuck, held or waiting on another
 * task (a candidate its workflow offers is work, whatever its last listing said), in the queue's one order (`queueRank`), one
 * reopened or given new input that the candidates do not hold built by `fromItem`; the workflow's own order within each
 * group. `alsoLeaveOut` names items the workflow knows are not to be taken. For a workflow whose Pick takes candidates of its
 * own; one whose Pick takes the head of its queue reads `queueOrder`. Pure.
 */
export const inPickOrder = <C>(input: {
  readonly candidates: ReadonlyArray<C>;
  readonly subjectOf: (c: C) => string;
  readonly tasks: ReadonlyArray<TaskSummary>;
  readonly fromItem?: (item: string) => C | null;
  readonly alsoLeaveOut?: ReadonlySet<string>;
}): ReadonlyArray<C> => {
  const byItem = new Map(input.tasks.map((t) => [keyOf(t.ref.item), t]));
  const leaveOut = new Set([...(input.alsoLeaveOut ?? [])].map(keyOf));
  const free = (item: string) => {
    const t = byItem.get(keyOf(item));
    return !leaveOut.has(keyOf(item)) && (t === undefined || t.bucket === 'queued' || t.bucket === 'done' || (t.bucket === 'waiting' && t.listed?.kind === 'wait'));
  };
  const given = new Set(input.candidates.map((c) => keyOf(input.subjectOf(c))));
  const fromItem = input.fromItem;
  const built = fromItem === undefined ? [] : input.tasks
    .filter((t) => (t.reopened || t.front) && t.bucket === 'queued' && !given.has(keyOf(t.ref.item)) && free(t.ref.item))
    .flatMap((t) => { const c = fromItem(t.ref.item); return c === null ? [] : [{ c, item: t.ref.item }]; });
  const open = [...input.candidates.filter((c) => free(input.subjectOf(c))).map((c) => ({ c, item: input.subjectOf(c) })), ...built]
    .map((o, i) => ({ c: o.c, i, t: byItem.get(keyOf(o.item)) }));
  return open.sort((a, b) => queueRank(a.t, b.t) || a.i - b.i).map((o) => o.c);
};

/**
 * A WORKFLOW'S QUEUE: its queued tasks, in the order its Pick takes them and a dashboard lists them: `queueRank`, then the
 * order its list gives (`Listed.position`), then the oldest task first. Pure.
 */
export const queueOrder = (tasks: ReadonlyArray<TaskSummary>): ReadonlyArray<TaskSummary> => {
  const position = (t: TaskSummary) => (t.listed?.kind === 'line' && t.listed.position !== undefined ? t.listed.position : Number.MAX_SAFE_INTEGER);
  return tasks.filter((t) => t.bucket === 'queued').sort((a, b) => queueRank(a, b) || position(a) - position(b) || a.id - b.id);
};

/**
 * A WORKFLOW'S LIST AS ITS BUCKETS DRAW IT: the same items, a stuck or a held one on a line of its own and one waiting on a
 * task among the waits, so its gaps still equal its list; a reopened task the list does not hold on a line outside the gap.
 * Pure.
 */
export const bucketView = (work: PendingWork, tasks: ReadonlyArray<TaskSummary>): PendingWork => {
  const byItem = new Map(tasks.map((t) => [keyOf(t.ref.item), t]));
  const bucketOfItem = (item: string) => byItem.get(keyOf(item))?.bucket ?? 'queued';
  const unchangedItem = (item: string) => byItem.get(keyOf(item))?.unchanged === true;
  const listed = work.lines.flatMap((l) => l.items);
  const moved = (bucket: Bucket) => listed.filter((i) => bucketOfItem(i) === bucket);
  const onList = new Set([...listed, ...work.waits.flatMap((w) => w.items)].map(keyOf));
  const reopened = tasks.filter((t) => t.reopened && t.bucket !== 'done' && !onList.has(keyOf(t.ref.item))).map((t) => t.ref.item);
  const line = (label: string, items: ReadonlyArray<string>, outsideGap = false) => (items.length === 0 ? [] : [{ label, items, ...(outsideGap ? { outsideGap: true as const } : {}) }]);
  const stays = (i: string) => !['stuck', 'held', 'waiting'].includes(bucketOfItem(i));
  return {
    lines: [
      ...work.lines.map((l) => ({ ...l, items: l.items.filter(stays) })),
      ...line(STUCK_LINE, moved('stuck')), ...line(HELD_LINE, moved('held')), ...line(REOPENED_LINE, reopened, true),
    ],
    waits: [
      ...work.waits,
      ...[{ ...WAITING_ON_A_TASK, items: moved('waiting').filter((i) => !unchangedItem(i)) }, { ...WAITING_ON_INPUTS, items: moved('waiting').filter(unchangedItem) }].filter((w) => w.items.length > 0),
    ],
  };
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

/** A workflow's tasks counted by bucket. Pure. */
export const bucketCounts = (tasks: ReadonlyArray<TaskSummary>): Readonly<Record<Bucket, number>> =>
  Object.fromEntries(BUCKETS.map((b) => [b, tasks.filter((t) => t.bucket === b).length])) as Record<Bucket, number>;

// -------------------------------------------------------------------------------------------------------------- stored

/** The task queue of one project: its rules applied to its stored tasks, every write waking the Picks it can change. */
export const makeTasks = (deps: {
  readonly store: TaskStore;
  readonly engine: EngineRecords;
  readonly stepRecords: StepRecords;
  readonly wakes: PickWakes;
  readonly texts: TextStore;
  readonly rules: TaskRules;
}) => {
  const { store, wakes } = deps;

  /** Any note can change what its workflow's Pick can claim; the wake reaches it once this write has committed. */
  const appended = (notes: ReadonlyArray<NewNote>, ids: ReadonlyArray<number | null>): void => {
    notes.forEach((n, k) => { if (ids[k] !== null) wakes.wakePicksOf(n.task.workflow, `a note on one of its tasks: ${n.kind}`); });
  };

  /** A write a step asks for: it fails, typed, rather than going missing. */
  const inStore = (notes: ReadonlyArray<NewNote>): Effect.Effect<ReadonlyArray<number | null>, TaskStoreError> => Effect.suspend(() => {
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
    if ((ENGINE_NOTE_KINDS as ReadonlyArray<string>).includes(input.kind)) return yield* Effect.fail(new TaskStoreError({ reason: `'${input.kind}' is a kind only the engine writes` }));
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
   * Another task's work is needed first: `task` goes back to queued, done or not, ahead of its workflow's other items, and
   * `waiting` waits on it until it finishes. Both get a note.
   */
  const reopen = (input: { readonly task: TaskRef; readonly waiting: TaskRef; readonly by: NoteBy; readonly why: string }): Effect.Effect<void, TaskStoreError> =>
    Effect.asVoid(inStore([
      { task: input.task, by: input.by, kind: 'reopened', why: input.why, about: input.waiting },
      { task: input.waiting, by: input.by, kind: 'waits on', why: input.why, about: input.task },
    ]));

  /**
   * NEW INPUT FOR A TASK, FROM ANOTHER WORKFLOW OR STEP: it goes to the front of its workflow's queue, done or not, until a run
   * has tried it, and its count of runs starts again. `input` is stored by hash and read with `noteText(note.inputSha)`.
   */
  const giveNewInput = (input: { readonly task: TaskRef; readonly by: NoteBy; readonly why: string; readonly input?: string; readonly about?: TaskRef }): Effect.Effect<void, TaskStoreError> =>
    Effect.gen(function* () {
      const inputSha = input.input === undefined ? undefined : yield* storeText(input.input, 'the input');
      yield* inStore([{ task: input.task, by: input.by, kind: 'new input', why: input.why, ...(input.about === undefined ? {} : { about: input.about }), ...(inputSha === undefined ? {} : { inputSha }) }]);
    });

  /** Holds a task from automatic work until it is released. */
  const hold = (input: { readonly task: TaskRef; readonly by: NoteBy; readonly why: string }): Effect.Effect<void, TaskStoreError> =>
    Effect.asVoid(inStore([{ task: input.task, by: input.by, kind: 'held', why: input.why }]));

  /** Takes a task out of the stuck or held bucket: its count of runs starts again from now. False where nothing could be written. */
  const releaseTask = (input: { readonly task: TaskRef; readonly why: string }): Effect.Effect<boolean> => {
    const note: NewNote = { task: input.task, by: { workflow: null, run: null, step: null }, kind: 'released', why: input.why };
    return Effect.map(engineWrite(`release ${input.task.workflow} ${input.task.item}`, store.append([note])), (ids) => {
      if (ids === null) return false;
      appended([note], ids);
      return true;
    });
  };

  /**
   * WHAT BECAME OF ONE ITEM WHEN ITS RUN ENDED, on its task, with the run and the step it ended on. One that finished the task
   * resumes every task waiting on it, with a note on both. Run again on a resume, it keeps the first.
   */
  const appendOutcome = (r: { readonly workflow: string; readonly run: string; readonly subject: string | null; readonly outcome: string; readonly finished: boolean; readonly inputs: string | null }): Effect.Effect<void> => Effect.gen(function* () {
    const item = r.subject ?? (yield* engineWrite(`the item of run ${r.run}`, deps.stepRecords.subjectOfRun(r.run)));
    if (item === null) return;
    const task = { workflow: r.workflow, item };
    const by = { workflow: r.workflow, run: r.run, step: (yield* engineWrite(`the step of run ${r.run}`, deps.stepRecords.stepOfRun(r.run)))?.step ?? null };
    const done = yield* engineWrite(`outcome of run ${r.run}`, store.appendOutcome({
      task, by, why: r.outcome, finished: r.finished, inputs: r.inputs,
      resumedWhy: (w) => ({ resumed: `${r.workflow} ${item} finished (${r.outcome}), so this goes back to queued`, waiterResumed: `${w.workflow} ${w.item} waited on this, and goes back to queued` }),
    }));
    if (done === null || !done.appended) return;
    wakes.wakePicksOf(r.workflow, 'a note on one of its tasks: outcome');
    for (const w of done.resumed) wakes.wakePicksOf(w.workflow, 'a note on one of its tasks: resumed');
  });

  /** Where a workflow's list puts each of its items now: the engine's one reading of it, which makes its tasks. */
  const recordListing = (workflow: string, work: PendingWork): Effect.Effect<void> => Effect.gen(function* () {
    const at = new Map<string, { readonly item: string; readonly listed: Listed }>();
    const last = new Set((work.last ?? []).map(keyOf));
    let position = 0;
    for (const l of work.lines) {
      for (const item of l.items) at.set(keyOf(item), { item, listed: { kind: 'line', label: l.label, position: position++, ...(last.has(keyOf(item)) ? { last: true as const } : {}) } });
    }
    for (const w of work.waits) for (const item of w.items) at.set(keyOf(item), { item, listed: { kind: 'wait', label: w.label, on: w.on } });
    const fresh = yield* engineWrite(`the list of ${workflow}`, store.recordListing({ workflow, listed: [...at.values()] }));
    // An item new to the list is work its Pick may claim; the list read again with the same items wakes nothing.
    if (fresh === true) wakes.wakePicksOf(workflow, 'an item new to its list');
  });

  /** The items each workflow's unfinished runs are on now, lower case; a run named in `excludingRun` is left out. */
  const itemsRunningNow = (excludingRun?: string): Effect.Effect<ReadonlyMap<string, ReadonlySet<string>>, StorageError> =>
    Effect.gen(function* () {
      const out = new Map<string, Set<string>>();
      for (const r of yield* deps.engine.unfinishedRuns()) {
        if (r.run === excludingRun) continue;
        const subject = yield* deps.stepRecords.subjectOfRun(r.run);
        if (subject === null) continue;
        out.set(r.workflow, (out.get(r.workflow) ?? new Set()).add(keyOf(subject)));
      }
      return out;
    });

  const summarizeAll = (facts: ReadonlyArray<TaskFacts>, running: ReadonlyMap<string, ReadonlySet<string>>, inputs?: ReadonlyMap<string, TaskInputs>): Effect.Effect<ReadonlyArray<TaskSummary>, StorageError> => Effect.gen(function* () {
    const waitedOn = [...new Map(facts.flatMap((f) => openWaits(f.notes)).map((t) => [`${t.workflow}\0${keyOf(t.item)}`, t])).values()];
    const others = (yield* Effect.forEach(waitedOn, (t) => store.task(t))).flatMap((f) => (f === null ? [] : [f]));
    const isRunning = (ref: TaskRef) => running.get(ref.workflow)?.has(keyOf(ref.item)) === true;
    const done = (t: TaskRef) => {
      const f = others.find((o) => sameTask(o.ref, t));
      return f === undefined || isDone(f, isRunning(t));
    };
    return facts.map((f) => {
      const own = inputs?.get(keyOf(f.ref.item));
      return summarize({ facts: f, running: isRunning(f.ref), done, rules: deps.rules, ...(own === undefined ? {} : { inputs: own }) });
    });
  });

  /**
   * EACH TASK'S INPUTS AS ITS WORKFLOW LAST READ THEM (`steps.ts` `queueNow`, at each Pick and each reading of its list), by
   * item in lower case: what every summary of its tasks is made with, so a page and a Pick put a task in one bucket.
   */
  const inputsRead = new Map<string, ReadonlyMap<string, TaskInputs>>();
  const recordTaskInputs = (workflow: string, inputs: ReadonlyMap<string, TaskInputs>): void => { inputsRead.set(workflow, inputs); };

  /**
   * Every task of a workflow and the bucket it is in now, with its inputs as last read (`recordTaskInputs`). `running` is for
   * a test.
   */
  const taskSummaries = (input: { readonly workflow: string; readonly excludingRun?: string; readonly running?: ReadonlyMap<string, ReadonlySet<string>> }): Effect.Effect<ReadonlyArray<TaskSummary>, StorageError> => Effect.gen(function* () {
    const facts = yield* store.tasksOf(input.workflow);
    const running = input.running ?? (yield* itemsRunningNow(input.excludingRun));
    return yield* summarizeAll(facts, running, inputsRead.get(input.workflow));
  });

  /** One task's bucket now, and why; a task no workflow has named yet is queued. */
  const bucketOf = (task: TaskRef): Effect.Effect<TaskSummary, StorageError> => Effect.gen(function* () {
    const facts = yield* store.task(task);
    const summary = facts === null ? undefined : (yield* summarizeAll([facts], yield* itemsRunningNow(), inputsRead.get(task.workflow)))[0];
    return summary
      ?? { id: 0, ref: task, bucket: 'queued', why: 'no workflow has named it yet', tries: 0, lastTryAt: null, lastOutcome: null, reopened: false, front: false, urgent: false, unchanged: false, listed: null };
  });

  /** What a run's agent is told of its own task: its notes, as `notesText` words them; empty with none, or with no store. */
  const notesForAgent = (task: TaskRef): Effect.Effect<string, StorageError> => (store.writable() ? Effect.map(store.notes(task), (notes) => notesText(notes)) : Effect.succeed(''));

  return {
    appendTaskNote, noteText, reopen, giveNewInput, hold, releaseTask, appendOutcome, recordListing, recordTaskInputs,
    taskNotes: store.notes, taskIdOf: store.taskId, itemsRunningNow, taskSummaries, bucketOf, notesForAgent,
  };
};

export type Tasks = ReturnType<typeof makeTasks>;
