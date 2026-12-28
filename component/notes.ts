import { Option, Schema } from "effect";
import type { TaskNote } from "../src/graph";
import { optionalField } from "../src/optional-field";
import type { Doc, Id } from "./_generated/dataModel";
import type { DatabaseReader } from "./_generated/server";

/** Convex sorts missing optional fields before every string, so `gt(undefined)` reads only runs with a note. */
const encodeNote = Schema.encodeSync(Schema.Tuple([Schema.Literal("note"), Schema.OptionFromUndefinedOr(Schema.String)]));

/** Only the runs of `task` that recorded a note, skipping every note-less or failed run via index range. */
export const stepRunsWithNotes = (db: DatabaseReader, task: Id<"tasks">) =>
  db
    .query("stepRuns")
    .withIndex("by_task_note", (q) => q.eq("task", task).gt(...encodeNote(["note", Option.none()])))
    .take(512);

/** Everything said about a task, oldest first: its step runs' notes, at when the run ended, and the notes calls left. */
export const notesOf = (input: {
  readonly task: Doc<"tasks">;
  readonly runs: ReadonlyArray<Doc<"stepRuns">>;
  readonly left: ReadonlyArray<Doc<"taskNotes">>;
}): Array<TaskNote> =>
  [
    ...input.runs.flatMap((run) =>
      Option.toArray(
        Option.map(Option.fromUndefinedOr(run.note), (note) => ({
          workflow: input.task.workflow,
          step: run.step,
          note,
          at: Option.getOrElse(Option.fromUndefinedOr(run.endedAt), () => run.startedAt),
        })),
      ),
    ),
    ...input.left.map((row) => ({
      workflow: input.task.workflow,
      ...optionalField("step", Option.fromUndefinedOr(row.step)),
      note: row.note,
      at: row.at,
      ...optionalField("by", Option.fromUndefinedOr(row.by)),
    })),
  ].sort((a, b) => a.at - b.at);
