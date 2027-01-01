import { Array as Arr, Option, Schema } from "effect";
import type { TaskNote } from "../src/graph";
import { optionalField } from "../src/optional-field";
import type { Doc, Id } from "./_generated/dataModel";
import type { DatabaseReader } from "./_generated/server";

/**
 * The most notes of one task a reader is given, the newest kept: what its runs said and the notes left on it, together.
 * It is as many as the two reads before 6.6.0 gave at most, 512 each.
 */
export const MOST_NOTES = 1024;

/**
 * How many of a task's newest runs are read for their notes once more than `MOST_NOTES` runs left one. A task that runs
 * a step again and again keeps every run while it is in progress, so its runs are not all read on every take.
 */
const RUNS_READ_FOR_NOTES = 2 * MOST_NOTES;

/** The note of the platform's that comes first in a list of a task's notes that leaves older ones out. */
export const OLDER_NOTES_LEFT_OUT = "older notes on this task are left out: these are the newest";

/** What was read of one kind of note: every one, or only the newest of them. */
interface NoteRows<Row> {
  readonly rows: ReadonlyArray<Row>;
  readonly isEvery: boolean;
}

/** Convex sorts missing optional fields before every string, so `gt(undefined)` reads only runs with a note. */
const encodeNote = Schema.encodeSync(Schema.Tuple([Schema.Literal("note"), Schema.OptionFromUndefinedOr(Schema.String)]));

/**
 * The runs of `task` that recorded a note: every one, read by an index of only those, which orders them by their text;
 * or, once more than `MOST_NOTES` did, the ones among its newest `RUNS_READ_FOR_NOTES` runs.
 */
const stepRunsWithNotes = async (db: DatabaseReader, task: Id<"tasks">): Promise<NoteRows<Doc<"stepRuns">>> => {
  const every = await db
    .query("stepRuns")
    .withIndex("by_task_note", (q) => q.eq("task", task).gt(...encodeNote(["note", Option.none()])))
    .take(MOST_NOTES + 1);
  if (every.length <= MOST_NOTES) return { rows: every, isEvery: true };
  const newest = await db
    .query("stepRuns")
    .withIndex("by_task", (q) => q.eq("task", task))
    .order("desc")
    .take(RUNS_READ_FOR_NOTES);
  return { rows: newest.filter((run) => Option.isSome(Option.fromUndefinedOr(run.note))), isEvery: false };
};

/** The notes left on `task` outside its runs: every one, or once there are more than `MOST_NOTES`, the newest that many written. */
const notesLeftOn = async (db: DatabaseReader, task: Id<"tasks">): Promise<NoteRows<Doc<"taskNotes">>> => {
  const every = await db
    .query("taskNotes")
    .withIndex("by_task", (q) => q.eq("task", task))
    .take(MOST_NOTES + 1);
  if (every.length <= MOST_NOTES) return { rows: every, isEvery: true };
  const newest = await db
    .query("taskNotes")
    .withIndex("by_task", (q) => q.eq("task", task))
    .order("desc")
    .take(MOST_NOTES);
  return { rows: newest, isEvery: false };
};

/**
 * What was said about a task, oldest first: its step runs' notes, at when the run ended, and the notes calls left; past
 * `MOST_NOTES`, the newest that many, and that older ones are left out.
 */
const newestNotesOf = async (db: DatabaseReader, task: Doc<"tasks">): Promise<{ readonly kept: ReadonlyArray<TaskNote>; readonly isCut: boolean }> => {
  const runs = await stepRunsWithNotes(db, task._id);
  const left = await notesLeftOn(db, task._id);
  const notes = [
    ...runs.rows.flatMap((run) =>
      Option.toArray(
        Option.map(Option.fromUndefinedOr(run.note), (note) => ({
          workflow: task.workflow,
          step: run.step,
          note,
          at: Option.getOrElse(Option.fromUndefinedOr(run.endedAt), () => run.startedAt),
        })),
      ),
    ),
    ...left.rows.map((row) => ({
      workflow: task.workflow,
      ...optionalField("step", Option.fromUndefinedOr(row.step)),
      note: row.note,
      at: row.at,
      ...optionalField("by", Option.fromUndefinedOr(row.by)),
    })),
  ].sort((a, b) => a.at - b.at);
  const kept = notes.slice(Math.max(0, notes.length - MOST_NOTES));
  return { kept, isCut: !runs.isEvery || !left.isEvery || kept.length < notes.length };
};

/**
 * What was said about a task, oldest first, as a reader is given it: every note, or past `MOST_NOTES` the newest, after one
 * note of the platform's saying that older ones are left out, at the time of the oldest it keeps.
 */
export const notesOfTask = async (db: DatabaseReader, task: Doc<"tasks">): Promise<Array<TaskNote>> => {
  const { kept, isCut } = await newestNotesOf(db, task);
  if (!isCut) return [...kept];
  const at = Option.getOrElse(
    Option.map(Arr.head(kept), (oldest) => oldest.at),
    () => task._creationTime,
  );
  return [{ workflow: task.workflow, note: OLDER_NOTES_LEFT_OUT, at }, ...kept];
};

/** The latest thing said about a task, by a step or by a call that sent it back; none when nothing has been. */
export const latestNoteOf = async (db: DatabaseReader, task: Doc<"tasks">): Promise<Option.Option<string>> =>
  Option.map(Arr.last((await newestNotesOf(db, task)).kept), ({ note }) => note);

/**
 * Where a row is in a page of a task's notes: when its record was made, a run's before a note left at the same moment.
 * A page's cursor is the position of the last row it looked at.
 */
interface NotePosition {
  readonly creationTime: number;
  /** 0 for a run, 1 for a note left on the task. */
  readonly kind: 0 | 1;
}

const positionText = (position: NotePosition): string => `${position.creationTime}:${position.kind}`;

const positionOfCursor = (cursor: string): NotePosition => {
  const [creationTime = NaN, kind = NaN, ...more] = cursor.split(":").map(Number);
  if (more.length > 0 || !Number.isFinite(creationTime) || (kind !== 0 && kind !== 1)) throw new Error(`invalid cursor ${cursor}`);
  return { creationTime, kind };
};

const isAfter = (a: NotePosition, b: NotePosition): boolean => a.creationTime > b.creationTime || (a.creationTime === b.creationTime && a.kind > b.kind);

/** One row a page of notes looks at: a run, which may have said nothing, or a note left on the task. */
interface NoteRow {
  readonly position: NotePosition;
  readonly maybeNote: Option.Option<TaskNote>;
}

/**
 * ONE PAGE OF EVERY NOTE on a task (`taskNotes` of the workflow view), in the order their records were made: a run's
 * note where its run started, a note left on the task where it was left, each with its own `at`. Unlike `notesOfTask` it
 * leaves none out. Both kinds are read from the indexes every task already has (`by_task`, which ends in the creation
 * time), at most `numItems + 1` rows of each from the cursor on, so a page reads a bounded number of rows however many
 * notes the task has. A note left on the task later, and the note of a run that starts later, come after every page
 * already read; the note of a run still going while its page is read does not: it appears where that run started, which
 * may be in a page already read. A page can hold fewer than `numItems` notes, even none, where runs that said nothing
 * filled its reads; its cursor still moves past them.
 */
export const notesPageOf = async (
  db: DatabaseReader,
  input: { readonly task: Doc<"tasks">; readonly numItems: number; readonly maybeCursor: Option.Option<string> },
): Promise<{ readonly page: ReadonlyArray<TaskNote>; readonly isDone: boolean; readonly continueCursor: string }> => {
  const { task, numItems } = input;
  const maybeAfter = Option.map(
    Option.filter(input.maybeCursor, (cursor) => cursor !== ""),
    positionOfCursor,
  );
  const wanted = numItems + 1;
  // A row of a kind after the cursor's made at the same moment comes after it; one of the same kind or before, only later.
  const sinceFor = (kind: 0 | 1) => Option.map(maybeAfter, (after) => ({ creationTime: after.creationTime, inclusive: kind > after.kind }));
  const maybeRunsSince = sinceFor(0);
  const maybeLeftSince = sinceFor(1);
  const runs = await db
    .query("stepRuns")
    .withIndex("by_task", (q) => {
      const all = q.eq("task", task._id);
      if (Option.isNone(maybeRunsSince)) return all;
      const { creationTime, inclusive } = maybeRunsSince.value;
      return inclusive ? all.gte("_creationTime", creationTime) : all.gt("_creationTime", creationTime);
    })
    .take(wanted);
  const left = await db
    .query("taskNotes")
    .withIndex("by_task", (q) => {
      const all = q.eq("task", task._id);
      if (Option.isNone(maybeLeftSince)) return all;
      const { creationTime, inclusive } = maybeLeftSince.value;
      return inclusive ? all.gte("_creationTime", creationTime) : all.gt("_creationTime", creationTime);
    })
    .take(wanted);
  const runRow = (run: Doc<"stepRuns">): NoteRow => {
    const at = Option.getOrElse(Option.fromUndefinedOr(run.endedAt), () => run.startedAt);
    return {
      position: { creationTime: run._creationTime, kind: 0 },
      maybeNote: Option.map(Option.fromUndefinedOr(run.note), (note) => ({ workflow: task.workflow, step: run.step, note, at })),
    };
  };
  const leftRow = (row: Doc<"taskNotes">): NoteRow => ({
    position: { creationTime: row._creationTime, kind: 1 },
    maybeNote: Option.some({
      workflow: task.workflow,
      ...optionalField("step", Option.fromUndefinedOr(row.step)),
      note: row.note,
      at: row.at,
      ...optionalField("by", Option.fromUndefinedOr(row.by)),
    }),
  });
  const runRows = runs.map(runRow);
  const leftRows = left.map(leftRow);
  const byPosition = (a: NoteRow, b: NoteRow) => (isAfter(a.position, b.position) ? 1 : isAfter(b.position, a.position) ? -1 : 0);
  // Past the last row a kind read in full, a row of that kind may come before what the other kind holds.
  const lastRead = [runRows, leftRows].filter((kind) => kind.length === wanted).flatMap((kind) => Option.toArray(Arr.last(kind)));
  const maybeHorizon = Arr.head(lastRead.toSorted(byPosition));
  const unseenBefore = (row: NoteRow) => !Option.exists(maybeHorizon, (horizon) => isAfter(row.position, horizon.position));
  const rows = [...runRows, ...leftRows].filter(unseenBefore).toSorted(byPosition);
  const page: Array<TaskNote> = [];
  let maybeLast = Option.none<NotePosition>();
  let walked = 0;
  for (const row of rows) {
    if (page.length === numItems && Option.isSome(row.maybeNote)) break;
    walked += 1;
    maybeLast = Option.some(row.position);
    page.push(...Option.toArray(row.maybeNote));
  }
  return {
    page,
    isDone: Option.isNone(maybeHorizon) && walked === rows.length,
    continueCursor: Option.match(maybeLast, { onNone: () => Option.getOrElse(input.maybeCursor, () => ""), onSome: positionText }),
  };
};
