import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { Array as Arr, Effect, Option, pipe, Predicate, Record, Result, Semaphore } from "effect";
import {
  affinityBranchProblems,
  formatAffinityKey,
  MAX_WARM_KEYS,
  parseAffinityKey,
  removeWarmKeys,
  touchWarmKey,
  type AffinityBranch,
} from "../src/affinity-branch";
import type { GitWorkspaceCheckout } from "../src/definition/step";
import { flockMirrorLocks, type IMirrorLocks } from "./mirror-lock";
import { GitWorkspaceError } from "./git-workspace-error";

export { GitWorkspaceError };

/** Outcome of a single git subprocess invocation. */
export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Host capability for executing git commands, injectable for fault-injection tests. */
export interface IGitRunner {
  run(input: {
    readonly args: ReadonlyArray<string>;
    readonly maybeCwd: Option.Option<string>;
    readonly env: Readonly<Record<string, string>>;
  }): Effect.fn.Return<GitCommandResult, GitWorkspaceError>;
}

/** Configuration for a worker's bare-mirror volume and its per-task checkouts, after `...GIT_MIRROR_WORKSPACE_DEFAULTS`. */
export interface GitMirrorWorkspaceOptions {
  /** Root of the volume where the shared bare mirrors live (`<mirrorsRoot>/<repo>.git`), which several machines may mount. */
  readonly mirrorsRoot: string;
  /**
   * A root on the machine's own disk where each task's checkout is made, and deleted when the task's run ends. Its name is
   * from 5.7.0, when checkouts were worktrees of the mirror.
   */
  readonly worktreesRoot: string;
  /** Resolves a logical repo identifier (e.g. `open-empires/aoe2-in-browser`) to a git remote URL, for `acquireCheckout`. */
  readonly resolveRemoteUrl: (repo: string) => string;
  /** Extra environment variables for git, merged over `process.env` without its `JIVE_` variables. */
  readonly maybeEnv: Option.Option<Readonly<Record<string, string>>>;
  /** Maximum warm affinity keys tracked per worker (capped at `MAX_WARM_KEYS` = 32). */
  readonly maybeMaxWarmKeys: Option.Option<number>;
  /** How long a write waits for its mirror's lock before the run fails with why (default 300_000 ms). */
  readonly maybeLockTimeoutMs: Option.Option<number>;
  /**
   * Whether the volume is mounted read-only (default false). Nothing on it is then written: a task is checked out from
   * what its mirror holds, and a mirror that is missing or older than its branch fails the run with which.
   */
  readonly maybeReadOnly: Option.Option<boolean>;
  /** Optional git command runner override for fault-injection tests. */
  readonly maybeGitRunner: Option.Option<IGitRunner>;
  /** Optional mirror lock override for tests; with none, the machine's `flock`. */
  readonly maybeMirrorLocks: Option.Option<IMirrorLocks>;
}

/** Default optional settings for `createGitMirrorWorkspace`. */
export const GIT_MIRROR_WORKSPACE_DEFAULTS = {
  maybeEnv: Option.none<Readonly<Record<string, string>>>(),
  maybeMaxWarmKeys: Option.none<number>(),
  maybeLockTimeoutMs: Option.none<number>(),
  maybeReadOnly: Option.none<boolean>(),
  maybeGitRunner: Option.none<IGitRunner>(),
  maybeMirrorLocks: Option.none<IMirrorLocks>(),
} as const;

const DEFAULT_LOCK_TIMEOUT_MS = 300_000;

/**
 * Options for every git call that talks to a remote: no `ext::` transport, and a transfer that stays under 1,000 bytes a
 * second for 60 seconds is abandoned, so a stalled fetch can't hold a mirror's lock for long.
 */
const REMOTE_SAFETY = ["-c", "protocol.ext.allow=never", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"] as const;

/** Variables the platform gives its own processes, such as the run's session token: git never needs them. */
const isPlatformVariable = (name: string): boolean => name.startsWith("JIVE_");

/** The process environment for git, without the platform's own variables, keeping auth settings such as `GIT_SSH_COMMAND`. */
const mergedGitEnv = (maybeExtra: Option.Option<Readonly<Record<string, string>>>): Readonly<Record<string, string>> => ({
  ...Record.filter(Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)), (_value, name) => !isPlatformVariable(name)),
  GIT_TERMINAL_PROMPT: "0",
  ...Option.getOrElse(maybeExtra, () => ({})),
});

/** Default git runner backed by async `Bun.spawn` so concurrent work never blocks the event loop. */
export const bunGitRunner: IGitRunner = {
  *run(input) {
    const operation = `git ${Option.getOrElse(Arr.head(input.args), () => "")}`.trim();
    if (Option.isNone(Option.fromNullOr(Bun.which("git")))) {
      return yield* Effect.fail(new GitWorkspaceError({ operation, repo: "", branch: "", cause: "git is not on this machine's image" }));
    }
    return yield* Effect.tryPromise({
      try: async () => {
        const proc = Bun.spawn(["git", ...input.args], {
          ...(Option.isSome(input.maybeCwd) ? { cwd: input.maybeCwd.value } : {}),
          env: { ...input.env },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { exitCode, stdout, stderr };
      },
      catch: (cause) => new GitWorkspaceError({ operation, repo: "", branch: "", cause: String(cause) }),
    });
  },
};

/**
 * Computes the canonical bare mirror path `<mirrorsRoot>/<repo>.git` and enforces strict containment inside `mirrorsRoot`.
 */
export const mirrorPathOf = (mirrorsRoot: string, repo: string): string => {
  const problems = affinityBranchProblems({ repo, branch: "main" });
  if (problems.length > 0) {
    throw new Error(`Invalid repository path "${repo}": ${problems.join("; ")}`);
  }
  const root = resolve(mirrorsRoot);
  const candidate = resolve(join(root, ...repo.split("/")) + ".git");
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!candidate.startsWith(rootPrefix)) {
    throw new Error(`Mirror path "${candidate}" escapes mirrorsRoot "${root}"`);
  }
  return candidate;
};

const checkoutPathOf = (checkoutsRoot: string, taskId: string): string => {
  const root = resolve(checkoutsRoot);
  const sanitized = taskId
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 48);
  const prefix = sanitized.length > 0 ? sanitized : "task";
  const unique = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const candidate = resolve(join(root, `${prefix}-${unique}`));
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!candidate.startsWith(rootPrefix)) {
    throw new Error(`Checkout path "${candidate}" escapes worktreesRoot "${root}"`);
  }
  return candidate;
};

const validateRemoteUrl = (remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<string, GitWorkspaceError> => {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0 || trimmed !== remoteUrl || trimmed.startsWith("-") || trimmed.includes("\0") || trimmed.toLowerCase().startsWith("ext::")) {
    return Effect.fail(
      new GitWorkspaceError({
        operation: "resolveRemoteUrl",
        repo: affinityBranch.repo,
        branch: affinityBranch.branch,
        cause: `unsafe or empty git remote URL "${remoteUrl}"`,
      }),
    );
  }
  return Effect.succeed(trimmed);
};

/**
 * git's own lock files that a writer which died left in a mirror (`packed-refs.lock`, `refs/…/<branch>.lock`): they would
 * make every later fetch fail. Only the holder of the mirror's lock may remove them, since only it can know no other
 * writer runs.
 */
const removeLeftGitLocks = (mirrorPath: string): void => {
  const top = readdirSync(mirrorPath)
    .filter((name) => name.endsWith(".lock"))
    .map((name) => join(mirrorPath, name));
  const refs = join(mirrorPath, "refs");
  const nested = existsSync(refs)
    ? readdirSync(refs, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".lock"))
        .map((name) => join(refs, name))
    : [];
  for (const path of [...top, ...nested]) rmSync(path, { force: true });
};

/** What a mirror's path holds, as far as the files and git prove it. Only `Damaged` lets a writer delete it. */
type MirrorState = { readonly _tag: "Absent" } | { readonly _tag: "Present" } | { readonly _tag: "Damaged"; readonly reason: string };
const ABSENT: MirrorState = { _tag: "Absent" };
const PRESENT: MirrorState = { _tag: "Present" };
const damaged = (reason: string): MirrorState => ({ _tag: "Damaged", reason });

/** The user id this process runs as; none on a system without one, such as Windows. */
export const processUserId = (): Option.Option<number> => Option.map(Option.fromUndefinedOr(process.getuid), (getuid) => getuid.call(process));

const isFsErrorWithCode = (error: unknown, code: string): boolean => Predicate.isObject(error) && "code" in error && error["code"] === code;

/** Whether `path` is missing. Any error but "no such file" is thrown: it says nothing about the path. */
const isMissing = (path: string): boolean => {
  try {
    statSync(path);
    return false;
  } catch (error) {
    if (isFsErrorWithCode(error, "ENOENT")) return true;
    throw error;
  }
};

/** A HEAD git can read: a symbolic ref, or a commit id of SHA-1 or SHA-256. */
const VALID_HEAD = /^(?:ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * What a mirror's files say, read directly rather than through git, so that an error reading them (a short NFS outage, a
 * stale handle) is thrown and read as "could not tell", never as damage. Damage is proved by what the files hold: no
 * `HEAD`, `objects` or `refs`, or a `HEAD` git cannot read.
 */
const readMirrorFiles = (mirrorPath: string): MirrorState => {
  if (isMissing(mirrorPath)) return ABSENT;
  const lacking = ["HEAD", "objects", "refs"].filter((name) => isMissing(join(mirrorPath, name)));
  if (lacking.length > 0) return damaged(`it has no ${lacking.join(", ")}`);
  const head = readFileSync(join(mirrorPath, "HEAD"), "utf8").trim();
  if (!VALID_HEAD.test(head)) return damaged(`its HEAD reads "${head.slice(0, 60)}", which is no ref or commit`);
  return PRESENT;
};

/**
 * Manages shared bare git mirrors on a volume that several machines may mount, and a disposable checkout per task on the
 * machine's own disk.
 *
 * Concurrency and crash-safety invariants:
 * - Only mirror writes (the first clone, `git fetch`, removing a damaged mirror) change the volume. Each holds the mirror's
 *   lock for its whole length: an in-process `Semaphore(1)`, then an exclusive `flock` on `<mirrorPath>.lock`
 *   (`IMirrorLocks`), which works across machines on NFS. A write that waits longer than `maybeLockTimeoutMs` fails.
 * - A first clone writes into a unique staging directory and is renamed into place, so a partial clone is never seen.
 * - The mirror never collects garbage (`gc.auto=0`, `maintenance.auto=false`): a checkout borrows its objects.
 * - A checkout is `git clone --shared --no-checkout` of the mirror, then a detached checkout of the exact commit. It writes
 *   nothing to the mirror, so it needs no lock and works on a read-only mount, and its `origin` is the repository, never
 *   the mirror. It is deleted in an `Effect.acquireRelease` finalizer on every exit path.
 */
export class GitMirrorWorkspace {
  private readonly mirrorsRoot: string;
  private readonly checkoutsRoot: string;
  private readonly resolveRemoteUrl: (repo: string) => string;
  private readonly env: Readonly<Record<string, string>>;
  private readonly maxWarmKeys: number;
  private readonly lockTimeoutMs: number;
  private readonly readOnly: boolean;
  private readonly gitRunner: IGitRunner;
  private readonly mirrorLocks: IMirrorLocks;
  private readonly mirrorSemaphores = new Map<string, Semaphore.Semaphore>();
  private currentWarmKeys: ReadonlyArray<string> = [];
  private warmKeysDirty = false;

  constructor(options: GitMirrorWorkspaceOptions) {
    this.mirrorsRoot = resolve(options.mirrorsRoot);
    this.checkoutsRoot = resolve(options.worktreesRoot);
    this.resolveRemoteUrl = options.resolveRemoteUrl;
    this.env = mergedGitEnv(options.maybeEnv);
    this.maxWarmKeys = Math.max(1, Math.min(MAX_WARM_KEYS, Math.floor(Option.getOrElse(options.maybeMaxWarmKeys, () => MAX_WARM_KEYS))));
    this.lockTimeoutMs = Option.getOrElse(options.maybeLockTimeoutMs, () => DEFAULT_LOCK_TIMEOUT_MS);
    this.readOnly = Option.getOrElse(options.maybeReadOnly, () => false);
    this.gitRunner = Option.getOrElse(options.maybeGitRunner, () => bunGitRunner);
    this.mirrorLocks = Option.getOrElse(options.maybeMirrorLocks, () => flockMirrorLocks);
  }

  /**
   * Why this machine can't keep the mirrors, or none: its image has no git, or, unless the mount is read-only, the user
   * the machine runs as may not write the mirrors root. The compute worker asks before it takes a task, so such a machine
   * ends before taking one, naming what is missing, instead of failing every run.
   */
  *machineProblem(): Effect.fn.Return<Option.Option<string>> {
    const version = yield* Effect.result(Effect.gen(() => this.gitRunner.run({ args: ["--version"], maybeCwd: Option.none(), env: this.env })));
    if (Result.isFailure(version)) return Option.some(version.failure.cause);
    const { exitCode, stderr } = version.success;
    if (exitCode !== 0) return Option.some(`git --version exited with code ${exitCode}: ${stderr.trim()}`);
    if (this.readOnly) return Option.none();
    try {
      accessSync(this.mirrorsRoot, constants.W_OK);
      return Option.none();
    } catch (error) {
      const code = Predicate.isObject(error) && "code" in error ? String(error["code"]) : String(error);
      const user = Option.match(processUserId(), { onNone: () => "this machine's user", onSome: (uid) => `user ${uid}` });
      return Option.some(
        `${user} may not write ${this.mirrorsRoot}, where the mirrors are kept (${code}): give that user write access to the share, or mount it read-only`,
      );
    }
  }

  /** Current bounded LRU list of warmed `<repo>#<branch>` affinity keys on this worker (at most 32). */
  warmKeys(): ReadonlyArray<string> {
    return [...this.currentWarmKeys];
  }

  /**
   * Returns the updated bounded `warmKeys` array ONLY when membership changed since the last consumed update,
   * allowing workers to piggyback `warmKeys` on `workpool.task.complete` or `workpool.machine.heartbeat` with
   * zero fan-out writes when unchanged.
   */
  consumeWarmKeysUpdate(): Option.Option<ReadonlyArray<string>> {
    if (!this.warmKeysDirty) return Option.none();
    this.warmKeysDirty = false;
    return Option.some([...this.currentWarmKeys]);
  }

  /** Evicts all warm keys belonging to `repo` from the worker's LRU cache (for example, after disk-budget cleanup). */
  evictRepoKeys(repo: string): ReadonlyArray<string> {
    const result = removeWarmKeys(this.currentWarmKeys, (key) => Option.exists(parseAffinityKey(key), (parsed) => parsed.repo === repo));
    this.currentWarmKeys = result.keys;
    if (result.membershipChanged) this.warmKeysDirty = true;
    return result.removed;
  }

  private markWarm(affinityBranch: AffinityBranch): void {
    const updated = touchWarmKey(this.currentWarmKeys, formatAffinityKey(affinityBranch), this.maxWarmKeys);
    this.currentWarmKeys = updated.keys;
    if (updated.membershipChanged) this.warmKeysDirty = true;
  }

  private semaphoreFor(mirrorPath: string): Semaphore.Semaphore {
    const maybeExisting = Option.fromUndefinedOr(this.mirrorSemaphores.get(mirrorPath));
    if (Option.isSome(maybeExisting)) return maybeExisting.value;
    const created = Semaphore.makeUnsafe(1);
    this.mirrorSemaphores.set(mirrorPath, created);
    return created;
  }

  /** Runs one mirror write with the mirror's lock held: this process's semaphore, then the lock every machine shares. */
  private withMirrorLock<A, E, R>(
    mirrorPath: string,
    affinityBranch: AffinityBranch,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | GitWorkspaceError, R> {
    const locks = this.mirrorLocks;
    const lockPath = `${mirrorPath}.lock`;
    const timeoutMs = this.lockTimeoutMs;
    const held = pipe(
      Effect.sync(() => {
        mkdirSync(dirname(lockPath), { recursive: true });
      }),
      Effect.andThen(Effect.gen(() => locks.hold({ lockPath, timeoutMs }))),
      Effect.mapError((error) => new GitWorkspaceError({ operation: "lock", repo: affinityBranch.repo, branch: affinityBranch.branch, cause: error.message })),
    );
    return this.semaphoreFor(mirrorPath).withPermit(Effect.scoped(Effect.andThen(held, effect)));
  }

  private runGit(
    operation: string,
    affinityBranch: AffinityBranch,
    args: ReadonlyArray<string>,
    maybeCwd: Option.Option<string> = Option.none(),
  ): Effect.Effect<GitCommandResult, GitWorkspaceError> {
    const runner = this.gitRunner;
    const env = this.env;
    return pipe(
      Effect.gen(() => runner.run({ args, maybeCwd, env })),
      Effect.mapError(
        (error) =>
          new GitWorkspaceError({
            operation,
            repo: affinityBranch.repo,
            branch: affinityBranch.branch,
            cause: error.cause,
          }),
      ),
    );
  }

  /** A git command in the mirror. Its files may belong to another user of the volume, which git trusts only when told. */
  private runMirrorGit(operation: string, affinityBranch: AffinityBranch, mirrorPath: string, args: ReadonlyArray<string>) {
    return this.runGit(operation, affinityBranch, ["-c", `safe.directory=${mirrorPath}`, "-C", mirrorPath, ...args]);
  }

  private failed(operation: string, affinityBranch: AffinityBranch, result: GitCommandResult, fallback: string): GitWorkspaceError {
    return new GitWorkspaceError({
      operation,
      repo: affinityBranch.repo,
      branch: affinityBranch.branch,
      cause: result.stderr.trim() || fallback,
    });
  }

  /**
   * What `mirrorPath` holds: nothing, a bare mirror, or something proved damaged. When neither its files nor git can say
   * (a read fails, git fails to start, or git refuses a mirror whose files look whole), it fails with "could not tell": the
   * mirror is kept, since running checkouts borrow its objects, and the run fails so its task is tried again.
   */
  private mirrorStateOf(mirrorPath: string, affinityBranch: AffinityBranch): Effect.Effect<MirrorState, GitWorkspaceError> {
    const couldNotTell = (cause: string) =>
      new GitWorkspaceError({
        operation: "verify-mirror",
        repo: affinityBranch.repo,
        branch: affinityBranch.branch,
        cause: `could not tell whether ${mirrorPath} holds a mirror (${cause}), so it is kept as it is, and this run fails so its task is tried again`,
      });
    return Effect.gen({ self: this }, function* () {
      const files = yield* Effect.try({ try: () => readMirrorFiles(mirrorPath), catch: (error) => couldNotTell(String(error)) });
      if (files._tag !== "Present") return files;
      const verified = yield* Effect.mapError(this.runMirrorGit("verify-mirror", affinityBranch, mirrorPath, ["rev-parse", "--is-bare-repository"]), (error) =>
        couldNotTell(error.cause),
      );
      if (verified.exitCode !== 0) return yield* Effect.fail(couldNotTell(verified.stderr.trim() || `git rev-parse exited with code ${verified.exitCode}`));
      return verified.stdout.trim() === "true" ? PRESENT : damaged("it is a repository with a working tree, not a bare mirror");
    });
  }

  /** Turns off garbage collection in a mirror, whose objects every checkout borrows. */
  private keepEveryObject(mirrorPath: string, affinityBranch: AffinityBranch): Effect.Effect<void, GitWorkspaceError> {
    return Effect.gen({ self: this }, function* () {
      for (const [key, value] of [
        ["gc.auto", "0"],
        ["maintenance.auto", "false"],
      ] as const) {
        const configured = yield* this.runMirrorGit("config", affinityBranch, mirrorPath, ["config", key, value]);
        if (configured.exitCode !== 0) return yield* Effect.fail(this.failed("config", affinityBranch, configured, `git config ${key} failed`));
      }
    });
  }

  private cloneMirrorAtomic(mirrorPath: string, remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<void, GitWorkspaceError> {
    return Effect.gen({ self: this }, function* () {
      mkdirSync(dirname(mirrorPath), { recursive: true });
      const stagingPath = `${mirrorPath}.init-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      yield* pipe(
        Effect.gen({ self: this }, function* () {
          const cloned = yield* this.runGit("clone", affinityBranch, [...REMOTE_SAFETY, "clone", "--bare", "--no-tags", "--", remoteUrl, stagingPath]);
          if (cloned.exitCode !== 0) return yield* Effect.fail(this.failed("clone", affinityBranch, cloned, `git clone exited with code ${cloned.exitCode}`));
          yield* this.keepEveryObject(stagingPath, affinityBranch);
          if (existsSync(mirrorPath)) {
            rmSync(mirrorPath, { recursive: true, force: true });
          }
          renameSync(stagingPath, mirrorPath);
        }),
        Effect.onError(() =>
          Effect.sync(() => {
            rmSync(stagingPath, { recursive: true, force: true });
          }),
        ),
      );
    });
  }

  /** With the mirror's lock held: makes or repairs the mirror, fetches the branch, and answers its tip. */
  private ensureAndRefreshMirrorLocked(mirrorPath: string, remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<string, GitWorkspaceError> {
    const branch = affinityBranch.branch;
    const remoteRef = `refs/remotes/origin/${branch}`;
    const refspec = `+refs/heads/${branch}:${remoteRef}`;
    const fetch = () => this.runMirrorGit("fetch", affinityBranch, mirrorPath, [...REMOTE_SAFETY, "fetch", "--no-tags", "--", remoteUrl, refspec]);

    return Effect.gen({ self: this }, function* () {
      const state = yield* this.mirrorStateOf(mirrorPath, affinityBranch);
      if (state._tag === "Damaged") {
        yield* Effect.logWarning(`replacing the mirror at ${mirrorPath}: ${state.reason}`);
        rmSync(mirrorPath, { recursive: true, force: true });
        this.evictRepoKeys(affinityBranch.repo);
      }
      if (state._tag === "Present") {
        removeLeftGitLocks(mirrorPath);
        yield* this.keepEveryObject(mirrorPath, affinityBranch);
      } else yield* this.cloneMirrorAtomic(mirrorPath, remoteUrl, affinityBranch);

      let fetched = yield* fetch();
      if (fetched.exitCode !== 0) {
        // A fetch fails far more often for the remote than for the mirror: rule the remote out with one cheap call before
        // checking the whole mirror, which on a large one over NFS could outlast every other writer's wait for the lock.
        const listed = yield* this.runGit("ls-remote", affinityBranch, [...REMOTE_SAFETY, "ls-remote", "--", remoteUrl, `refs/heads/${branch}`]);
        if (listed.exitCode !== 0) {
          return yield* Effect.fail(
            new GitWorkspaceError({
              operation: "fetch",
              repo: affinityBranch.repo,
              branch,
              cause: `${fetched.stderr.trim() || `git fetch exited with code ${fetched.exitCode}`}; ${remoteUrl} did not answer either (${listed.stderr.trim() || `git ls-remote exited with code ${listed.exitCode}`}), so the mirror is kept as it is`,
            }),
          );
        }
        if (listed.stdout.trim().length === 0) {
          return yield* Effect.fail(
            new GitWorkspaceError({ operation: "fetch", repo: affinityBranch.repo, branch, cause: `${affinityBranch.repo} has no branch ${branch}` }),
          );
        }
        // The remote has the branch, so the mirror may be what failed: check it, and replace it only when the check fails.
        const health = yield* this.runMirrorGit("fsck", affinityBranch, mirrorPath, ["fsck", "--connectivity-only"]);
        if (health.exitCode !== 0) {
          yield* Effect.logWarning(`replacing the mirror at ${mirrorPath}: git fsck found it damaged: ${health.stderr.trim().slice(0, 500)}`);
          rmSync(mirrorPath, { recursive: true, force: true });
          this.evictRepoKeys(affinityBranch.repo);
          yield* this.cloneMirrorAtomic(mirrorPath, remoteUrl, affinityBranch);
          fetched = yield* fetch();
        }
      }
      if (fetched.exitCode !== 0) return yield* Effect.fail(this.failed("fetch", affinityBranch, fetched, `git fetch exited with code ${fetched.exitCode}`));

      const resolved = yield* this.runMirrorGit("rev-parse", affinityBranch, mirrorPath, ["rev-parse", "--verify", `${remoteRef}^{commit}`]);
      if (resolved.exitCode !== 0 || resolved.stdout.trim().length === 0) {
        return yield* Effect.fail(this.failed("rev-parse", affinityBranch, resolved, `could not resolve commit for ${remoteRef}`));
      }
      this.markWarm(affinityBranch);
      return resolved.stdout.trim();
    });
  }

  /**
   * On a read-only mount: the branch's tip, when the mirror holds it. Writes nothing. A mirror that is missing, or older
   * than the branch, fails with which and what makes it current.
   */
  private findReadOnlyCommit(mirrorPath: string, remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<string, GitWorkspaceError> {
    const { repo, branch } = affinityBranch;
    const refusal = (cause: string) => new GitWorkspaceError({ operation: "read-only mirror", repo, branch, cause });
    return Effect.gen({ self: this }, function* () {
      const state = yield* this.mirrorStateOf(mirrorPath, affinityBranch);
      if (state._tag !== "Present") {
        const what = state._tag === "Damaged" ? `no usable mirror of ${repo} at ${mirrorPath} (${state.reason})` : `no mirror of ${repo} at ${mirrorPath}`;
        return yield* Effect.fail(
          refusal(
            `the volume holds ${what}, and this machine mounts it read-only, so it cannot make one. ` +
              "A step whose machine mounts the volume read-write makes the mirror when its task starts: run one first, or mount the volume read-write here",
          ),
        );
      }
      const listed = yield* this.runGit("ls-remote", affinityBranch, [...REMOTE_SAFETY, "ls-remote", "--", remoteUrl, `refs/heads/${branch}`]);
      if (listed.exitCode !== 0)
        return yield* Effect.fail(this.failed("ls-remote", affinityBranch, listed, `could not read where ${branch} is in ${remoteUrl}`));
      const maybeTip = Arr.head(
        listed.stdout
          .trim()
          .split(/\s+/)
          .filter((word) => word.length > 0),
      );
      if (Option.isNone(maybeTip)) return yield* Effect.fail(refusal(`${repo} has no branch ${branch}`));
      const tip = maybeTip.value;
      const held = yield* this.runMirrorGit("cat-file", affinityBranch, mirrorPath, ["cat-file", "-e", `${tip}^{commit}`]);
      if (held.exitCode !== 0) {
        const mirrored = yield* this.runMirrorGit("rev-parse", affinityBranch, mirrorPath, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`]);
        const holds = mirrored.exitCode === 0 ? `${branch} at ${mirrored.stdout.trim()}` : `no copy of ${branch}`;
        return yield* Effect.fail(
          refusal(
            `the mirror is older than ${branch}: it holds ${holds}, and ${branch} is at ${tip}. This machine mounts the volume read-only, so it cannot update it. ` +
              "A step whose machine mounts the volume read-write fetches the branch when its task starts; once one has, this run's task can be tried again",
          ),
        );
      }
      this.markWarm(affinityBranch);
      return tip;
    });
  }

  /** The commit a task of `affinityBranch` is checked out at: fetched under the mirror's lock, or, read-only, found. */
  private findCommit(mirrorPath: string, remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<string, GitWorkspaceError> {
    return this.readOnly
      ? this.findReadOnlyCommit(mirrorPath, remoteUrl, affinityBranch)
      : this.withMirrorLock(mirrorPath, affinityBranch, this.ensureAndRefreshMirrorLocked(mirrorPath, remoteUrl, affinityBranch));
  }

  /** Makes a task's own checkout at `commit`, borrowing the mirror's objects; leaves nothing behind when a step fails. */
  private makeCheckout(input: {
    readonly mirrorPath: string;
    readonly checkoutPath: string;
    readonly remoteUrl: string;
    readonly commit: string;
    readonly affinityBranch: AffinityBranch;
  }): Effect.Effect<void, GitWorkspaceError> {
    const { mirrorPath, checkoutPath, remoteUrl, commit, affinityBranch } = input;
    const maybeInCheckout = Option.some(checkoutPath);
    const steps: ReadonlyArray<{ readonly operation: string; readonly args: ReadonlyArray<string>; readonly maybeCwd: Option.Option<string> }> = [
      {
        operation: "clone-shared",
        args: ["-c", `safe.directory=${mirrorPath}`, "clone", "--shared", "--no-checkout", "--quiet", "--", mirrorPath, checkoutPath],
        maybeCwd: Option.none(),
      },
      // The checkout's origin is the repository, so nothing a step does reaches the mirror.
      { operation: "set-origin", args: ["remote", "set-url", "origin", remoteUrl], maybeCwd: maybeInCheckout },
      { operation: "checkout", args: ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit], maybeCwd: maybeInCheckout },
    ];
    return pipe(
      Effect.gen({ self: this }, function* () {
        mkdirSync(this.checkoutsRoot, { recursive: true });
        for (const step of steps) {
          const result = yield* this.runGit(step.operation, affinityBranch, step.args, step.maybeCwd);
          if (result.exitCode !== 0)
            return yield* Effect.fail(this.failed(step.operation, affinityBranch, result, `git ${step.operation} exited with code ${result.exitCode}`));
        }
      }),
      Effect.onError(() => Effect.sync(() => rmSync(checkoutPath, { recursive: true, force: true }))),
    );
  }

  /**
   * The branch tip for `affinityBranch` without making a checkout: fetched into the mirror under its lock, or, on a
   * read-only mount, found there. Returns the commit SHA and canonical bare mirror path.
   */
  *refreshBranch(
    affinityBranch: AffinityBranch,
  ): Effect.fn.Return<{ readonly commit: string; readonly mirrorPath: string; readonly affinityKey: string }, GitWorkspaceError> {
    const problems = affinityBranchProblems(affinityBranch);
    if (problems.length > 0) {
      return yield* Effect.fail(
        new GitWorkspaceError({
          operation: "validate",
          repo: affinityBranch.repo,
          branch: affinityBranch.branch,
          cause: problems.join("; "),
        }),
      );
    }
    const remoteUrl = yield* validateRemoteUrl(this.resolveRemoteUrl(affinityBranch.repo), affinityBranch);
    const mirrorPath = mirrorPathOf(this.mirrorsRoot, affinityBranch.repo);
    const commit = yield* this.findCommit(mirrorPath, remoteUrl, affinityBranch);
    return { commit, mirrorPath, affinityKey: formatAffinityKey(affinityBranch) };
  }

  /**
   * Scoped resource: the mirror brought up to `affinityBranch`'s tip (or, read-only, found holding it), and a clean
   * checkout of that commit for this task alone, from `remoteUrl`. The checkout is deleted when the scope closes (on
   * success, error, defect, lease loss, or shutdown).
   */
  acquireCheckoutFrom(input: { readonly taskId: string; readonly affinityBranch: AffinityBranch; readonly remoteUrl: string }) {
    const { taskId, affinityBranch } = input;

    const acquire = Effect.gen({ self: this }, function* () {
      const problems = affinityBranchProblems(affinityBranch);
      if (problems.length > 0) {
        return yield* Effect.fail(
          new GitWorkspaceError({
            operation: "validate",
            repo: affinityBranch.repo,
            branch: affinityBranch.branch,
            cause: problems.join("; "),
          }),
        );
      }
      const remoteUrl = yield* validateRemoteUrl(input.remoteUrl, affinityBranch);
      const mirrorPath = mirrorPathOf(this.mirrorsRoot, affinityBranch.repo);
      const checkoutPath = checkoutPathOf(this.checkoutsRoot, taskId);
      const commit = yield* this.findCommit(mirrorPath, remoteUrl, affinityBranch);
      yield* this.makeCheckout({ mirrorPath, checkoutPath, remoteUrl, commit, affinityBranch });
      return {
        repo: affinityBranch.repo,
        branch: affinityBranch.branch,
        affinityKey: formatAffinityKey(affinityBranch),
        commit,
        worktreePath: checkoutPath,
        mirrorPath,
      } satisfies GitWorkspaceCheckout;
    });

    const release = (checkout: GitWorkspaceCheckout) =>
      Effect.sync(() => {
        rmSync(checkout.worktreePath, { recursive: true, force: true });
      });

    return Effect.acquireRelease(acquire, release);
  }

  /** `acquireCheckoutFrom` with the remote `resolveRemoteUrl` names for the repository. */
  acquireCheckout(input: { readonly taskId: string; readonly affinityBranch: AffinityBranch }) {
    return pipe(
      Effect.sync(() => this.resolveRemoteUrl(input.affinityBranch.repo)),
      Effect.flatMap((remoteUrl) => this.acquireCheckoutFrom({ ...input, remoteUrl })),
    );
  }

  /**
   * Runs `use` with a clean disposable per-task checkout at the latest fetched tip of `affinityBranch`, guaranteeing the
   * checkout is deleted when `use` exits on any path.
   */
  withCheckout<A, E, R>(
    input: { readonly taskId: string; readonly affinityBranch: AffinityBranch },
    use: (checkout: GitWorkspaceCheckout) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | GitWorkspaceError, R> {
    return Effect.scoped(Effect.flatMap(this.acquireCheckout(input), use));
  }
}

/** Creates a `GitMirrorWorkspace` backed by a bare-mirror volume and a checkout root on the machine's own disk. */
export const createGitMirrorWorkspace = (options: GitMirrorWorkspaceOptions): GitMirrorWorkspace => new GitMirrorWorkspace(options);
