import type { TaskNote } from "../src/graph"
import type { Doc } from "./_generated/dataModel"

/** Everything said about a task, oldest first: its step runs' notes, at when the run ended, and the notes calls left. */
export const notesOf = (input: {
  readonly task: Doc<"tasks">
  readonly runs: ReadonlyArray<Doc<"stepRuns">>
  readonly left: ReadonlyArray<Doc<"taskNotes">>
}): Array<TaskNote> =>
  [
    ...input.runs.flatMap((run) => (run.note === undefined ? [] : [{ workflow: input.task.workflow, step: run.step, note: run.note, at: run.endedAt ?? run.startedAt }])),
    ...input.left.map((row) => ({
      workflow: input.task.workflow,
      ...(row.step !== undefined ? { step: row.step } : {}),
      note: row.note,
      at: row.at,
      ...(row.by !== undefined ? { by: row.by } : {}),
    })),
  ].sort((a, b) => a.at - b.at)
