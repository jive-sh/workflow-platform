/**
 * WHAT AN AGENT STEP CHANGED, read from the tree and not from what the agent said.
 *
 * A step with tools declares where it may write (`mayWrite`), and the definer hashes the project's tree before and after
 * it. Other sessions edit the same checkout, so a change outside those paths is refused when the agent's own tool calls name
 * the file, and recorded as not attributable when they do not: the record says which, and never guesses. (The first
 * project's Fix browser stop agents ran with no transcript kept, so what they edited was stored nowhere: 2026-11-04.)
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectTree, RunLightNow } from './project';

const SKIPPED_NAMES = new Set(['node_modules', '.next', '.git', '.DS_Store']);

export type TreeHashes = ReadonlyMap<string, string>;

/** Files read at once: read one after another on the runner's thread, the walk held it up to 6.5 s (2026-11-04). */
const READS_AT_ONCE = 64;

export interface Undone {
  readonly restored: ReadonlyArray<string>;
  /** Changed again since, in lines that overlap what is being taken back: left as they are, and named. */
  readonly conflicts: ReadonlyArray<string>;
}

export interface FilesChanged {
  /** Everything that differs from before, in the paths it may write or not. */
  readonly changed: ReadonlyArray<string>;
  /** Outside those paths, and named by the agent's own tool calls. */
  readonly refused: ReadonlyArray<string>;
  /** Outside those paths, with nothing tying them to this agent. */
  readonly notAttributable: ReadonlyArray<string>;
  /** Everything it changed that its own tool calls name, inside the paths or out: what an undo takes back. */
  readonly attributed: ReadonlyArray<string>;
}

/** What changed between two readings of the tree, and which of it a step may have written. Pure. */
export const filesChanged = (before: TreeHashes, after: TreeHashes, mayWrite: ReadonlyArray<string>, toolInputs: ReadonlyArray<string>): FilesChanged => {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f)).sort();
  const outside = changed.filter((f) => !mayWrite.some((p) => f === p || f.startsWith(`${p}/`)));
  const named = (f: string) => toolInputs.some((input) => input.includes(path.basename(f)));
  return { changed, refused: outside.filter(named), notAttributable: outside.filter((f) => !named(f)), attributed: changed.filter(named) };
};

const AFTER = '.after';
const MANIFEST = 'hashes.json';
const SNAPSHOT_KEPT_MS = 86_400_000;
const blobOf = (dir: string, hash: string): string => path.join(path.dirname(dir), 'blobs', hash.slice(0, 2), hash);

/** A step's snapshots of the project's tree, and taking back what it changed. */
export const makeStepFiles = (options: { readonly tree: ProjectTree; readonly runLightNow: RunLightNow }) => {
  const root = options.tree.root;
  const snapshots = options.tree.snapshots;

  const treeHashes = async (): Promise<TreeHashes> => {
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
        const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
        if (SKIPPED_NAMES.has(entry.name) || options.tree.notTree.includes(rel)) continue;
        if (entry.isDirectory()) await walk(rel);
        else if (entry.isFile()) files.push(rel);
      }
    };
    await walk('');
    const hashes = new Map<string, string>();
    let next = 0;
    const reader = async () => {
      while (next < files.length) {
        const rel = files[next++]!;
        // Others edit this checkout: a file gone since the walk is simply not there.
        const content = await fs.promises.readFile(path.join(root, rel)).catch(() => null);
        if (content !== null) hashes.set(rel, createHash('sha1').update(content).digest('hex'));
      }
    };
    await Promise.all(Array.from({ length: READS_AT_ONCE }, reader));
    return hashes;
  };

  /**
   * Where a step's record of the tree goes: its file hashes, and `.after` for what it changed. A file's content is kept
   * once, by its hash, in `blobs` beside the steps, so a step stores only what no earlier step has. Copying the whole tree
   * per step wrote about 39,000 files in 5 minutes (2026-11-04).
   */
  const snapshotOf = (stepRun: number | string): string => path.join(snapshots, String(stepRun));

  /**
   * One snapshot at a time in this process: a blob dropped as unused while another step's record was being written could be
   * one that record names, and an undo with its blob gone deletes the file it should restore.
   */
  let snapshotting: Promise<void> = Promise.resolve();

  /**
   * BLOBS NO STEP RECORD NAMES ARE DROPPED: a record a day old goes, and nothing else reads a blob, so one no remaining
   * `hashes.json` names can never be restored from. Before this the blobs were never dropped (984 MB on 2026-11-11).
   */
  const dropUnusedBlobs = async (): Promise<{ readonly dropped: number; readonly bytes: number }> => {
    const named = new Set<string>();
    for (const record of await fs.promises.readdir(snapshots)) {
      if (record === 'blobs') continue;
      const manifest = await fs.promises.readFile(path.join(snapshots, record, MANIFEST), 'utf8').catch(() => null);
      if (manifest === null) continue;
      let hashes: Record<string, string>;
      try {
        hashes = JSON.parse(manifest) as Record<string, string>;
      } catch {
        // A record whose names cannot be read may name any blob: none is dropped.
        return { dropped: 0, bytes: 0 };
      }
      for (const hash of Object.values(hashes)) named.add(hash);
    }
    const blobs = path.join(snapshots, 'blobs');
    let dropped = 0, bytes = 0;
    for (const prefix of await fs.promises.readdir(blobs).catch(() => [] as string[])) {
      for (const hash of await fs.promises.readdir(path.join(blobs, prefix))) {
        if (named.has(hash)) continue;
        const at = path.join(blobs, prefix, hash);
        bytes += (await fs.promises.stat(at)).blocks * 512;
        await fs.promises.rm(at, { force: true });
        dropped += 1;
      }
    }
    return { dropped, bytes };
  };

  const snapshotTreeNow = async (dir: string, hashes: TreeHashes): Promise<void> => {
    if (fs.existsSync(snapshots) && dir.startsWith(snapshots)) {
      for (const old of await fs.promises.readdir(snapshots)) {
        if (old === 'blobs') continue;
        const at = path.join(snapshots, old);
        if (Date.now() - (await fs.promises.stat(at)).mtimeMs > SNAPSHOT_KEPT_MS) await fs.promises.rm(at, { recursive: true, force: true });
      }
    }
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, MANIFEST), JSON.stringify(Object.fromEntries(hashes)));
    if (dir.startsWith(snapshots)) {
      const unused = await dropUnusedBlobs();
      if (unused.dropped > 0) console.log(`[step files] dropped ${unused.dropped} blobs no step record names, ${Math.round(unused.bytes / 1e6)} MB`);
    }
    const missing = [...hashes].filter(([, hash]) => !fs.existsSync(blobOf(dir, hash)));
    let next = 0;
    await Promise.all(Array.from({ length: READS_AT_ONCE }, async () => {
      while (next < missing.length) {
        const [rel, hash] = missing[next++]!;
        const to = blobOf(dir, hash);
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        await fs.promises.copyFile(path.join(root, rel), to, fs.constants.COPYFILE_FICLONE).catch(() => undefined);
      }
    }));
  };

  /** The tree as a step starts: its hashes, and the content of any file not stored yet. Older step records are dropped. */
  const snapshotTree = (dir: string, hashes: TreeHashes): Promise<void> => {
    const run = snapshotting.then(() => snapshotTreeNow(dir, hashes));
    snapshotting = run.catch(() => undefined);
    return run;
  };

  /** What the step left in the files it changed, so a later undo can tell its change from anyone's after it. */
  const keepWhatItChanged = (dir: string, files: ReadonlyArray<string>): void => {
    for (const rel of files) {
      if (!fs.existsSync(path.join(root, rel))) continue;
      const to = path.join(dir, AFTER, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(root, rel), to);
    }
  };

  /**
   * TAKES BACK WHAT A REFUSED STEP CHANGED, from the copy of the tree it started with. Others edit this checkout, so a file
   * changed again since the step ended has only the step's change taken out of it (`diff3`), and one where the two overlap is
   * left and named rather than overwritten. A change another session made to the same file while the step ran cannot be told
   * from the step's, and goes with it: the record names the file either way.
   */
  const undoFiles = (dir: string, files: ReadonlyArray<string>): Undone => {
    const restored: string[] = [];
    const conflicts: string[] = [];
    const read = (at: string): Buffer | null => (fs.existsSync(at) ? fs.readFileSync(at) : null);
    const same = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b));
    // A record from before hashes were kept has nothing to restore from: named, never guessed.
    const manifest = read(path.join(dir, MANIFEST));
    if (manifest === null) return { restored, conflicts: [...files] };
    const hashes = JSON.parse(manifest.toString()) as Readonly<Record<string, string>>;
    for (const rel of files) {
      const here = path.join(root, rel);
      const hash = hashes[rel];
      const beforeAt = hash === undefined ? path.join(dir, '.none') : blobOf(dir, hash);
      const afterAt = path.join(dir, AFTER, rel);
      const [now, before, after] = [read(here), read(beforeAt), read(afterAt)];
      if (same(now, before)) continue;
      if (same(now, after)) {
        if (before === null) fs.rmSync(here, { force: true });
        else { fs.mkdirSync(path.dirname(here), { recursive: true }); fs.writeFileSync(here, before); }
        restored.push(rel);
        continue;
      }
      if (now === null || before === null || after === null) { conflicts.push(rel); continue; }
      const merged = options.runLightNow(['diff3', '-m', here, afterAt, beforeAt]);
      if (merged.code === 0) { fs.writeFileSync(here, merged.stdoutBytes); restored.push(rel); } else conflicts.push(rel);
    }
    return { restored, conflicts };
  };

  return { treeHashes, snapshotOf, snapshotTree, dropUnusedBlobs, keepWhatItChanged, undoFiles };
};

export type StepFiles = ReturnType<typeof makeStepFiles>;
