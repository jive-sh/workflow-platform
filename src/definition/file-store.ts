import { Context, Data, type Effect } from "effect";
import type { TaskFile } from "../graph";

export class FileStoreError extends Data.TaggedError("FileStoreError")<{ readonly file: string; readonly cause: unknown }> {
  override get message() {
    return `file ${this.file} could not be stored or read: ${String(this.cause)}`;
  }
}

/**
 * The interface a workflow uses to save and read its task files; the organization provides the implementation. Convex
 * keeps only each file's reference (`TaskFile.ref`), so large files never reach the Convex bill.
 */
export interface IFileStore {
  write(input: { readonly name: string; readonly bytes: Uint8Array }): Effect.fn.Return<TaskFile, FileStoreError>;
  read(file: TaskFile): Effect.fn.Return<Uint8Array, FileStoreError>;
}

export class FileStore extends Context.Service<FileStore, IFileStore>()("FileStore") {}
