import { Option } from "effect";
import type { TaskFile } from "../src/graph";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { mutationHookReference } from "./hooks";

/**
 * RELEASED FILES: the stored transcripts of step runs that retention or `remove` deletes go to the organization, whose
 * `releaseFiles` hook deletes each file its own records say that run stored, and the task does not name
 * (`deleteReleasedTranscripts` in `src/workflows/transcripts.ts`): a run's record holds what its worker reported.
 */

/** The transcripts of one step run being deleted, with its id and task. */
export interface DeletedRun {
  readonly run: string;
  readonly task: string;
  readonly transcripts: ReadonlyArray<TaskFile>;
}

/** The hook a workflow was registered with that takes its released files, if it was. */
export const releaseHookOf = (row: Pick<Doc<"workflows">, "hooks">): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(row.hooks), (hooks) => Option.fromUndefinedOr(hooks.releaseFiles));

/** Schedules the organization's `releaseFiles` for `workflow`'s queue now. */
export const scheduleReleaseFiles = async (ctx: Pick<MutationCtx, "scheduler">, input: { readonly hook: string; readonly workflow: string }) => {
  await ctx.scheduler.runAfter(0, mutationHookReference(input.hook), { workflow: input.workflow });
};

/**
 * Queues the transcripts of `runs`, step runs of `workflow` this transaction deletes, in `releasedFiles`. A workflow
 * registered without the hook queues nothing: nothing would take the queue, so it would only grow, and its files stay, as
 * those of runs deleted before hooks took them did. The hook is scheduled only when the queue was empty, since while it holds rows a
 * hook is already scheduled or running, and the hook schedules itself again until the queue is empty; `register` schedules it
 * again where one failed. Runs without transcripts read nothing, not even the hook (`findHook`), and schedule nothing.
 */
export const releaseTranscripts = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  input: { readonly workflow: string; readonly runs: ReadonlyArray<DeletedRun>; readonly findHook: () => Promise<Option.Option<string>> },
): Promise<void> => {
  const { workflow } = input;
  const files = input.runs.flatMap(({ run, task, transcripts }) => transcripts.map(({ ref }) => ({ workflow, task, ref, run })));
  if (files.length === 0) return;
  const maybeHook = await input.findHook();
  if (Option.isNone(maybeHook)) return;
  const wasEmpty = Option.isNone(Option.fromNullOr(await ctx.db.query("releasedFiles").withIndex("by_creation_time").first()));
  for (const file of files) await ctx.db.insert("releasedFiles", file);
  if (wasEmpty) await scheduleReleaseFiles(ctx, { hook: maybeHook.value, workflow });
};

/** How many released files the organization takes in one transaction (`takeReleasedFiles`). */
export const RELEASED_FILES_PER_TRANSACTION = 50;
