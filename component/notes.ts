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
