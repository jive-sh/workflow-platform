import type { DataModelFromSchemaDefinition, GenericMutationCtx, GenericQueryCtx, SchemaDefinition } from "convex/server";
import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { Option, Result } from "effect";
import { optionalField } from "../optional-field";
import type { workerTables } from "../worker-access/tables";
import type { WorkflowComponentApi } from "./component-api";
import type { takeReleasedFilesResult } from "./component-validators";

/**
 * The most bytes of a transcript one `transcript` call answers. Convex storage reads a file only whole, so every part
 * costs a read of the whole file: the part is large enough that a transcript up to 2 MiB comes in one call, and a file
 * at the 5,000,000-byte limit a worker may store (`MAX_FILE_BYTES`) in three. Its text, were every character one JSON
 * escapes into six bytes, still answers under the 16 MiB a Convex function may return.
 */
export const TRANSCRIPT_PART_BYTES = 2 * 1024 * 1024;

/** The organization's record of the files its workers stored, which says which task each was stored for. */
export type TranscriptFileModel = DataModelFromSchemaDefinition<SchemaDefinition<Pick<typeof workerTables, "workerFiles">, true>>;

/** Which transcript: the `transcript`th, from 0, that the run lists, of the task's try `call` of `step`. */
export const transcriptArgs = { workflow: v.string(), task: v.string(), step: v.string(), call: v.number(), transcript: v.number() };

/** Where a run's transcript is: stored on the organization's server for the run's task, or kept by the worker that ran it. */
export const transcriptPlaceValidator = v.union(
  v.object({ at: v.literal("stored"), name: v.string(), ref: v.id("_storage") }),
  v.object({ at: v.literal("worker"), name: v.string() }),
);
export type TranscriptPlace = Infer<typeof transcriptPlaceValidator>;
/** What `transcriptFile` answers: null for a transcript a member can't read. */
export const transcriptFileResult = v.union(v.null(), transcriptPlaceValidator);

/**
 * What `transcript` answers: a part of the text, with `next`, where the next part starts, while any is left; `notText`
 * for a file that isn't UTF-8 text; `gone` for a file no longer stored; `onWorker` for a file its worker kept.
 */
export const transcriptPartValidator = v.union(
  v.object({ outcome: v.literal("text"), name: v.string(), size: v.number(), from: v.number(), text: v.string(), next: v.optional(v.number()) }),
  v.object({ outcome: v.literal("notText"), name: v.string(), size: v.number() }),
  v.object({ outcome: v.literal("gone"), name: v.string() }),
  v.object({ outcome: v.literal("onWorker"), name: v.string() }),
);
export type TranscriptPart = Infer<typeof transcriptPartValidator>;

/** One answer for every transcript a member can't read, whatever the reason, so it tells nothing of what is stored. */
export const noSuchTranscript = (): ConvexError<{ tag: string; message: string }> =>
  new ConvexError({ tag: "TranscriptNotFound", message: "That run has no such transcript." });

/**
 * Whether the organization's record of a stored file says that run stored it: the record names the run, or, for a file
 * stored before records named runs, its workflow and task are the run's. What a run may report as its transcript
 * (`WorkerFunctions.complete`) and what a member may read as one (`findTranscriptPlace`). Pure.
 */
export const isStoredBy = (
  stored: Pick<TranscriptFileModel["workerFiles"]["document"], "workflow" | "task" | "run">,
  run: { readonly workflow: string; readonly task: string; readonly run: string },
): boolean =>
  stored.workflow === run.workflow &&
  stored.task === run.task &&
  Option.getOrElse(
    Option.map(Option.fromUndefinedOr(stored.run), (storedBy) => storedBy === run.run),
    () => true,
  );

/**
 * Where a run's transcript is, when the run's record lists it and, for a file stored on this server, the organization's
 * record says that run stored it (`isStoredBy`); none otherwise. The run's record holds what its worker reported, so a
 * reference there proves nothing by itself. A reference that is no file of this server's storage is one the worker's own
 * file store made, which keeps the file on the worker's machine.
 */
export const findTranscriptPlace = async (
  ctx: GenericQueryCtx<TranscriptFileModel>,
  component: WorkflowComponentApi,
  args: ObjectType<typeof transcriptArgs>,
): Promise<Option.Option<TranscriptPlace>> => {
  const maybeListed = Option.fromNullOr(await ctx.runQuery(component.tasks.runTranscript, args));
  if (Option.isNone(maybeListed)) return Option.none();
  const { task, file, run } = maybeListed.value;
  const maybeRef = Option.fromNullOr(ctx.db.system.normalizeId("_storage", file.ref));
  if (Option.isNone(maybeRef)) {
    const onWorker: TranscriptPlace = { at: "worker", name: file.name };
    return Option.some(onWorker);
  }
  const ref = maybeRef.value;
  const maybeStored = Option.fromNullOr(
    await ctx.db
      .query("workerFiles")
      .withIndex("by_ref", (q) => q.eq("ref", ref))
      .first(),
  );
  if (!Option.exists(maybeStored, (row) => isStoredBy(row, { workflow: args.workflow, task, run }))) return Option.none();
  const stored: TranscriptPlace = { at: "stored", name: file.name, ref };
  return Option.some(stored);
};

/**
 * How many of the organization's records of one stored file a deletion reads. A worker's file is recorded once, when it is
 * stored, so a file with this many records is none a run of one task wrote, and stays.
 */
const RECORDS_OF_A_FILE = 8;

/** What one `releaseFiles` transaction did: files deleted, files kept, and whether more are queued. */
export interface ReleasedTranscripts {
  readonly deleted: number;
  readonly kept: number;
  readonly more: boolean;
}

/**
 * Whether a released transcript is deleted by what the organization's records of it say (at most `RECORDS_OF_A_FILE`,
 * all there are): each says the released run stored it. A transcript is its run's alone, since a run may report only
 * transcripts it stored (`WorkerFunctions.complete`), so it goes with its run. A record from before records named runs
 * doesn't say which run of its task stored it, and another run of the task could name the file: it is deleted only once
 * the task is gone with all its runs, and kept otherwise, since keeping a file costs storage and deleting one still named
 * loses a transcript. Pure.
 */
const isReleasedRunsAlone = (
  records: ReadonlyArray<Pick<TranscriptFileModel["workerFiles"]["document"], "workflow" | "task" | "run">>,
  released: Infer<typeof takeReleasedFilesResult>["files"][number],
): boolean =>
  records.length > 0 &&
  records.length < RECORDS_OF_A_FILE &&
  records.every(
    (row) =>
      row.workflow === released.workflow &&
      row.task === released.task &&
      Option.match(Option.fromUndefinedOr(row.run), {
        onNone: () => released.taskGone,
        onSome: (storedBy) => Option.contains(Option.fromUndefinedOr(released.run), storedBy),
      }),
  );

/**
 * Takes a batch of the transcripts a workflow's component released when it deleted their runs (`takeReleasedFiles`), and
 * deletes each stored file, with the organization's records of it, when those records say the released run stored it
 * (`isReleasedRunsAlone`); the component already left out a file the task still names. Every other reference stays where
 * it is: the run's record holds what its worker reported, which proves nothing of a file (`findTranscriptPlace`). A
 * reference that is no file of this server's storage is one a worker keeps on its own machine.
 */
export const deleteReleasedTranscripts = async (
  ctx: GenericMutationCtx<TranscriptFileModel>,
  component: WorkflowComponentApi,
): Promise<ReleasedTranscripts> => {
  const { files, more } = await ctx.runMutation(component.retention.takeReleasedFiles, {});
  let deleted = 0;
  for (const file of files) {
    const maybeRef = Option.fromNullOr(ctx.db.system.normalizeId("_storage", file.ref));
    if (Option.isNone(maybeRef)) continue;
    const ref = maybeRef.value;
    const records = await ctx.db
      .query("workerFiles")
      .withIndex("by_ref", (q) => q.eq("ref", ref))
      .take(RECORDS_OF_A_FILE);
    if (!isReleasedRunsAlone(records, file)) continue;
    if (Option.isSome(Option.fromNullOr(await ctx.db.system.get(ref)))) await ctx.storage.delete(ref);
    for (const row of records) await ctx.db.delete(row._id);
    deleted += 1;
  }
  return { deleted, kept: files.length - deleted, more };
};

/** Decodes UTF-8 exactly: a byte sequence that isn't UTF-8 fails rather than becoming U+FFFD, and a BOM stays. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Whether the byte at `at` continues a character that starts before it. Pure. */
const continuesCharacter = (bytes: Uint8Array, at: number): boolean => Option.exists(Option.fromUndefinedOr(bytes.at(at)), (byte) => (byte & 0xc0) === 0x80);

/**
 * The text of UTF-8 `bytes` from byte `from`: at most `most` bytes of it, ended before the character the limit would
 * split, with where the next part starts while any is left. None for a `from` where no character starts. Pure.
 */
export const textPartOf = (
  bytes: Uint8Array,
  from: number,
  most = TRANSCRIPT_PART_BYTES,
): Option.Option<{ readonly text: string; readonly maybeNext: Option.Option<number> }> => {
  if (!Number.isInteger(from) || from < 0 || from > bytes.length || continuesCharacter(bytes, from)) return Option.none();
  let end = Math.min(bytes.length, from + most);
  while (continuesCharacter(bytes, end)) end -= 1;
  return Option.some({ text: utf8.decode(bytes.subarray(from, end)), maybeNext: end < bytes.length ? Option.some(end) : Option.none() });
};

/** A part asked for from where no part starts. */
const invalidPart = (): ConvexError<{ tag: string; message: string }> =>
  new ConvexError({ tag: "InvalidTranscriptPart", message: "A transcript is read from 0, then from the next each part answers." });

/**
 * What `transcript` answers for a stored file: `gone` without its bytes, `notText` for bytes that aren't UTF-8
 * throughout, else the part from `from`. A `from` no earlier part answered as its `next` is refused
 * (`InvalidTranscriptPart`). Pure.
 */
export const transcriptPartOf = (input: { readonly name: string; readonly maybeBytes: Option.Option<Uint8Array>; readonly from: number }): TranscriptPart => {
  const { name, from } = input;
  if (Option.isNone(input.maybeBytes)) return { outcome: "gone", name };
  const bytes = input.maybeBytes.value;
  if (Result.isFailure(Result.try(() => utf8.decode(bytes)))) return { outcome: "notText", name, size: bytes.length };
  const { text, maybeNext } = Option.getOrThrowWith(textPartOf(bytes, from), invalidPart);
  return { outcome: "text", name, size: bytes.length, from, text, ...optionalField("next", maybeNext) };
};
