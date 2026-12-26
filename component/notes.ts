import { Option } from "effect";
import type { TaskNote } from "../src/graph";
import { optionalField } from "../src/optional-field";
import type { Doc } from "./_generated/dataModel";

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
