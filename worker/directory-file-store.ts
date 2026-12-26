import { createHash } from "node:crypto";
import { Effect, FileSystem, Layer, Path, pipe } from "effect";
import { FileStore, FileStoreError, type IFileStore } from "../src/definition/file-store";
import type { TaskFile } from "../src/graph";

/** A file store in a directory every worker can reach. A file's reference is `<sha-256 of its bytes>/<name>`, so equal files are stored once. */
export class DirectoryFileStore implements IFileStore {
  constructor(
    private readonly fileSystem: FileSystem.FileSystem,
    private readonly path: Path.Path,
    private readonly root: string,
  ) {}

  *write(input: { readonly name: string; readonly bytes: Uint8Array }) {
    const ref = `${createHash("sha256").update(input.bytes).digest("hex")}/${this.path.basename(input.name)}`;
    const target = this.path.join(this.root, ref);
    yield* pipe(
      this.fileSystem.makeDirectory(this.path.dirname(target), { recursive: true }),
      Effect.andThen(this.fileSystem.writeFile(target, input.bytes)),
      Effect.mapError((cause) => new FileStoreError({ file: input.name, cause })),
    );
    const file: TaskFile = { name: input.name, ref };
    return file;
  }

  *read(file: TaskFile) {
    return yield* pipe(
      this.fileSystem.readFile(this.path.join(this.root, file.ref)),
      Effect.mapError((cause) => new FileStoreError({ file: file.name, cause })),
    );
  }
}

/** The directory file store as the `FileStore` an organization gives its workers; a relative root is resolved against the worker's working directory. */
export const directoryFileStoreLayer = (root: string): Layer.Layer<FileStore, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    FileStore,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return new DirectoryFileStore(yield* FileSystem.FileSystem, path, path.resolve(root));
    }),
  );
