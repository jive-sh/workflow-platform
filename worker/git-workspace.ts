import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { Array as Arr, Data, Duration, Effect, Option, pipe, Predicate, Schema, Semaphore } from "effect";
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

/** Failure raised while validating, refreshing, checking out, or cleaning up a bare-mirror git workspace. */
export class GitWorkspaceError extends Data.TaggedError("GitWorkspaceError")<{
  readonly operation: string;
  readonly repo: string;
  readonly branch: string;
  readonly cause: string;
}> {
  override get message() {
    return `git workspace ${this.operation} failed for ${this.repo}#${this.branch}: ${this.cause}`;
  }
}

/** Configuration for a worker's persistent bare-mirror volume and disposable per-task worktree root, after `...GIT_MIRROR_WORKSPACE_DEFAULTS`. */
export interface GitMirrorWorkspaceOptions {
  /** Persistent volume root where shared bare git mirrors live (`<mirrorsRoot>/<repo>.git`). */
  readonly mirrorsRoot: string;
  /** Writable scratch root where disposable per-task worktrees are checked out and deleted on exit. */
  readonly worktreesRoot: string;
  /** Resolves a logical repo identifier (e.g. `open-empires/aoe2-in-browser`) to a git remote URL or local mirror path. */
  readonly resolveRemoteUrl: (repo: string) => string;
  /** Optional extra environment variables merged over `process.env` (never strips `GIT_SSH_COMMAND` or signing config). */
  readonly maybeEnv: Option.Option<Readonly<Record<string, string>>>;
  /** Maximum warm affinity keys tracked per worker (capped at `MAX_WARM_KEYS` = 32). */
  readonly maybeMaxWarmKeys: Option.Option<number>;
  /** Maximum time to wait for a cross-process mirror lock before failing (default 60_000 ms). */
  readonly maybeLockTimeoutMs: Option.Option<number>;
  /** Age after which an orphaned cross-process lockfile is treated as stale and reclaimed (default 300_000 ms). */
  readonly maybeStaleLockMs: Option.Option<number>;
  /** Optional git command runner override for fault-injection tests. */
  readonly maybeGitRunner: Option.Option<IGitRunner>;
}

/** Default optional settings for `createGitMirrorWorkspace`. */
export const GIT_MIRROR_WORKSPACE_DEFAULTS = {
  maybeEnv: Option.none<Readonly<Record<string, string>>>(),
  maybeMaxWarmKeys: Option.none<number>(),
  maybeLockTimeoutMs: Option.none<number>(),
  maybeStaleLockMs: Option.none<number>(),
  maybeGitRunner: Option.none<IGitRunner>(),
} as const;

const DEFAULT_LOCK_TIMEOUT_MS = 60_000;
const DEFAULT_STALE_LOCK_MS = 300_000;
const LOCK_POLL_INTERVAL_MS = 25;

const LockPayload = Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, createdAt: Schema.Number }));

const isFsErrorWithCode = (error: unknown, code: string): boolean => Predicate.isObject(error) && "code" in error && error["code"] === code;

/** Builds a clean process environment preserving existing auth/SSH settings such as `GIT_SSH_COMMAND`. */
const mergedGitEnv = (maybeExtra: Option.Option<Readonly<Record<string, string>>>): Readonly<Record<string, string>> => {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") base[key] = value;
  }
  base["GIT_TERMINAL_PROMPT"] = "0";
  if (Option.isSome(maybeExtra)) {
    for (const [key, value] of Object.entries(maybeExtra.value)) {
      base[key] = value;
    }
  }
  return base;
};

/** Default git runner backed by async `Bun.spawn` so concurrent work never blocks the event loop. */
export const bunGitRunner: IGitRunner = {
  *run(input) {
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
      catch: (cause) =>
        new GitWorkspaceError({
          operation: `git ${Option.getOrElse(Arr.head(input.args), () => "")}`.trim(),
          repo: "",
          branch: "",
          cause: String(cause),
        }),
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

const worktreePathOf = (worktreesRoot: string, taskId: string): string => {
  const root = resolve(worktreesRoot);
  const sanitized = taskId
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 48);
  const prefix = sanitized.length > 0 ? sanitized : "task";
  const unique = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const candidate = resolve(join(root, `${prefix}-${unique}`));
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!candidate.startsWith(rootPrefix)) {
    throw new Error(`Worktree path "${candidate}" escapes worktreesRoot "${root}"`);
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

const readLockPayload = (lockPath: string): Option.Option<{ readonly pid: number; readonly createdAt: number }> => {
  try {
    const raw = readFileSync(lockPath, "utf8");
    return Schema.decodeUnknownOption(LockPayload)(raw);
  } catch {
    return Option.none();
  }
};

/**
 * Manages shared bare git mirrors on a persistent volume and disposable per-task `git worktree` checkouts.
 *
 * Concurrency and crash-safety invariants:
 * - Mirror clone, `git fetch`, `git worktree add`, `git worktree remove`, and `git worktree prune` are serialized
 *   per repository mirror via both an in-process Effect `Semaphore(1)` and a cross-process atomic lockfile.
 * - Initial bare clones write into a unique staging directory and atomically rename on success so partial clones
 *   are never visible to concurrent tasks.
 * - Every task gets a clean detached worktree (`git worktree add --detach`) pinned to the exact fetched commit SHA,
 *   so parallel tasks on the same branch never collide and never mutate the shared bare mirror.
 * - Worktree cleanup runs unconditionally in `Effect.acquireRelease` finalizers (success, error, lease loss, or
 *   interruption), with `rmSync` + `worktree prune` fallback so no directory or admin entry leaks.
 */
export class GitMirrorWorkspace {
  private readonly mirrorsRoot: string;
  private readonly worktreesRoot: string;
  private readonly resolveRemoteUrl: (repo: string) => string;
  private readonly env: Readonly<Record<string, string>>;
  private readonly maxWarmKeys: number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly gitRunner: IGitRunner;
  private readonly mirrorSemaphores = new Map<string, Semaphore.Semaphore>();
  private currentWarmKeys: ReadonlyArray<string> = [];
  private warmKeysDirty = false;

  constructor(options: GitMirrorWorkspaceOptions) {
    this.mirrorsRoot = resolve(options.mirrorsRoot);
    this.worktreesRoot = resolve(options.worktreesRoot);
    this.resolveRemoteUrl = options.resolveRemoteUrl;
    this.env = mergedGitEnv(options.maybeEnv);
    this.maxWarmKeys = Math.max(1, Math.min(MAX_WARM_KEYS, Math.floor(Option.getOrElse(options.maybeMaxWarmKeys, () => MAX_WARM_KEYS))));
    this.lockTimeoutMs = Option.getOrElse(options.maybeLockTimeoutMs, () => DEFAULT_LOCK_TIMEOUT_MS);
    this.staleLockMs = Option.getOrElse(options.maybeStaleLockMs, () => DEFAULT_STALE_LOCK_MS);
    this.gitRunner = Option.getOrElse(options.maybeGitRunner, () => bunGitRunner);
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

  private semaphoreFor(mirrorPath: string): Semaphore.Semaphore {
    const maybeExisting = Option.fromUndefinedOr(this.mirrorSemaphores.get(mirrorPath));
    if (Option.isSome(maybeExisting)) return maybeExisting.value;
    const created = Semaphore.makeUnsafe(1);
    this.mirrorSemaphores.set(mirrorPath, created);
    return created;
  }

  /** Acquires a cross-process atomic lockfile beside `mirrorPath` with stale-lock reclamation. */
  private withFileLock<A, E, R>(
    mirrorPath: string,
    affinityBranch: AffinityBranch,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | GitWorkspaceError, R> {
    const lockPath = `${mirrorPath}.lock`;
    const lockTimeoutMs = this.lockTimeoutMs;
    const staleLockMs = this.staleLockMs;

    const acquire = Effect.gen(function* () {
      mkdirSync(dirname(lockPath), { recursive: true });
      const deadline = Date.now() + lockTimeoutMs;
      while (true) {
        try {
          const fd = openSync(lockPath, "wx");
          try {
            writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
          } finally {
            closeSync(fd);
          }
          return lockPath;
        } catch (error) {
          if (!isFsErrorWithCode(error, "EEXIST")) {
            return yield* Effect.fail(
              new GitWorkspaceError({
                operation: "lock",
                repo: affinityBranch.repo,
                branch: affinityBranch.branch,
                cause: String(error),
              }),
            );
          }
          const maybePayload = readLockPayload(lockPath);
          if (Option.exists(maybePayload, (payload) => Date.now() - payload.createdAt > staleLockMs)) {
            try {
              unlinkSync(lockPath);
              continue;
            } catch {
              // Another process reclaimed or removed it concurrently.
            }
          }
          if (Date.now() >= deadline) {
            return yield* Effect.fail(
              new GitWorkspaceError({
                operation: "lock",
                repo: affinityBranch.repo,
                branch: affinityBranch.branch,
                cause: `timed out after ${lockTimeoutMs}ms waiting for mirror lock ${lockPath}`,
              }),
            );
          }
          yield* Effect.sleep(Duration.millis(LOCK_POLL_INTERVAL_MS));
        }
      }
    });

    const release = (acquiredPath: string) =>
      Effect.sync(() => {
        try {
          unlinkSync(acquiredPath);
        } catch {
          // Lock already removed.
        }
      });

    return Effect.scoped(Effect.andThen(Effect.acquireRelease(acquire, release), effect));
  }

  /** Serializes operations on a single bare mirror across both fibers in this process and sibling processes. */
  private withMirrorLock<A, E, R>(
    mirrorPath: string,
    affinityBranch: AffinityBranch,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | GitWorkspaceError, R> {
    return this.semaphoreFor(mirrorPath).withPermit(this.withFileLock(mirrorPath, affinityBranch, effect));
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

  private cloneMirrorAtomic(mirrorPath: string, remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<void, GitWorkspaceError> {
    return Effect.gen({ self: this }, function* () {
      mkdirSync(dirname(mirrorPath), { recursive: true });
      const stagingPath = `${mirrorPath}.init-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      yield* pipe(
        Effect.gen({ self: this }, function* () {
          const cloned = yield* this.runGit("clone", affinityBranch, [
            "-c",
            "protocol.ext.allow=never",
            "clone",
            "--bare",
            "--no-tags",
            "--",
            remoteUrl,
            stagingPath,
          ]);
          if (cloned.exitCode !== 0) {
            return yield* Effect.fail(
              new GitWorkspaceError({
                operation: "clone",
                repo: affinityBranch.repo,
                branch: affinityBranch.branch,
                cause: cloned.stderr.trim() || `git clone exited with code ${cloned.exitCode}`,
              }),
            );
          }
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

  private ensureAndRefreshMirrorLocked(mirrorPath: string, remoteUrl: string, affinityBranch: AffinityBranch): Effect.Effect<string, GitWorkspaceError> {
    const branch = affinityBranch.branch;
    const remoteRef = `refs/remotes/origin/${branch}`;
    const refspec = `+refs/heads/${branch}:${remoteRef}`;

    return Effect.gen({ self: this }, function* () {
      let needsClone = !existsSync(mirrorPath);
      if (!needsClone) {
        const verified = yield* this.runGit("verify-mirror", affinityBranch, ["-C", mirrorPath, "rev-parse", "--is-bare-repository"]);
        if (verified.exitCode !== 0 || verified.stdout.trim() !== "true") {
          rmSync(mirrorPath, { recursive: true, force: true });
          this.evictRepoKeys(affinityBranch.repo);
          needsClone = true;
        }
      }

      if (needsClone) {
        yield* this.cloneMirrorAtomic(mirrorPath, remoteUrl, affinityBranch);
      }

      let fetched = yield* this.runGit("fetch", affinityBranch, [
        "-C",
        mirrorPath,
        "-c",
        "protocol.ext.allow=never",
        "fetch",
        "--no-tags",
        "--",
        remoteUrl,
        refspec,
      ]);

      if (fetched.exitCode !== 0) {
        // Distinguish local bare-mirror corruption from transient remote/branch errors; recover corrupted mirrors once.
        const health = yield* this.runGit("fsck", affinityBranch, ["-C", mirrorPath, "fsck", "--quick"]);
        if (health.exitCode !== 0) {
          rmSync(mirrorPath, { recursive: true, force: true });
          this.evictRepoKeys(affinityBranch.repo);
          yield* this.cloneMirrorAtomic(mirrorPath, remoteUrl, affinityBranch);
          fetched = yield* this.runGit("fetch", affinityBranch, [
            "-C",
            mirrorPath,
            "-c",
            "protocol.ext.allow=never",
            "fetch",
            "--no-tags",
            "--",
            remoteUrl,
            refspec,
          ]);
        }
      }

      if (fetched.exitCode !== 0) {
        return yield* Effect.fail(
          new GitWorkspaceError({
            operation: "fetch",
            repo: affinityBranch.repo,
            branch,
            cause: fetched.stderr.trim() || `git fetch exited with code ${fetched.exitCode}`,
          }),
        );
      }

      const resolved = yield* this.runGit("rev-parse", affinityBranch, ["-C", mirrorPath, "rev-parse", "--verify", `${remoteRef}^{commit}`]);
      if (resolved.exitCode !== 0 || resolved.stdout.trim().length === 0) {
        return yield* Effect.fail(
          new GitWorkspaceError({
            operation: "rev-parse",
            repo: affinityBranch.repo,
            branch,
            cause: resolved.stderr.trim() || `could not resolve commit for ${remoteRef}`,
          }),
        );
      }

      const affinityKey = formatAffinityKey(affinityBranch);
      const updated = touchWarmKey(this.currentWarmKeys, affinityKey, this.maxWarmKeys);
      this.currentWarmKeys = updated.keys;
      if (updated.membershipChanged) this.warmKeysDirty = true;

      return resolved.stdout.trim();
    });
  }

  /**
   * Serialized mirror refresh for `affinityBranch` without creating a worktree.
   * Returns the resolved branch tip commit SHA and canonical bare mirror path.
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
    const commit = yield* this.withMirrorLock(mirrorPath, affinityBranch, this.ensureAndRefreshMirrorLocked(mirrorPath, remoteUrl, affinityBranch));
    return { commit, mirrorPath, affinityKey: formatAffinityKey(affinityBranch) };
  }

  /**
   * Scoped resource that refreshes the shared bare mirror for `affinityBranch`, checks out a clean disposable
   * per-task `git worktree --detach` at the fetched branch tip, and unconditionally removes & prunes the worktree
   * when the scope closes (on success, error, defect, lease loss, or shutdown).
   */
  acquireCheckout(input: { readonly taskId: string; readonly affinityBranch: AffinityBranch }) {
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
      const remoteUrl = yield* validateRemoteUrl(this.resolveRemoteUrl(affinityBranch.repo), affinityBranch);
      const mirrorPath = mirrorPathOf(this.mirrorsRoot, affinityBranch.repo);
      const worktreePath = worktreePathOf(this.worktreesRoot, taskId);
      const affinityKey = formatAffinityKey(affinityBranch);

      return yield* this.withMirrorLock(
        mirrorPath,
        affinityBranch,
        Effect.gen({ self: this }, function* () {
          const commit = yield* this.ensureAndRefreshMirrorLocked(mirrorPath, remoteUrl, affinityBranch);
          mkdirSync(this.worktreesRoot, { recursive: true });
          const added = yield* this.runGit("worktree-add", affinityBranch, ["-C", mirrorPath, "worktree", "add", "--detach", "--", worktreePath, commit]);
          if (added.exitCode !== 0) {
            // Clean up any partial directory or worktree admin state on acquisition failure so nothing leaks.
            rmSync(worktreePath, { recursive: true, force: true });
            yield* Effect.ignore(this.runGit("worktree-prune", affinityBranch, ["-C", mirrorPath, "worktree", "prune"]));
            return yield* Effect.fail(
              new GitWorkspaceError({
                operation: "worktree-add",
                repo: affinityBranch.repo,
                branch: affinityBranch.branch,
                cause: added.stderr.trim() || `git worktree add exited with code ${added.exitCode}`,
              }),
            );
          }
          return {
            repo: affinityBranch.repo,
            branch: affinityBranch.branch,
            affinityKey,
            commit,
            worktreePath,
            mirrorPath,
          } satisfies GitWorkspaceCheckout;
        }),
      );
    });

    const release = (checkout: GitWorkspaceCheckout) =>
      pipe(
        this.withMirrorLock(
          checkout.mirrorPath,
          affinityBranch,
          Effect.gen({ self: this }, function* () {
            yield* Effect.ignore(
              this.runGit("worktree-remove", affinityBranch, ["-C", checkout.mirrorPath, "worktree", "remove", "--force", "--", checkout.worktreePath]),
            );
            rmSync(checkout.worktreePath, { recursive: true, force: true });
            yield* Effect.ignore(this.runGit("worktree-prune", affinityBranch, ["-C", checkout.mirrorPath, "worktree", "prune"]));
          }),
        ),
        Effect.catchCause((cause) =>
          pipe(
            Effect.sync(() => {
              // Always remove the worktree directory even if acquiring the mirror lock failed during shutdown.
              rmSync(checkout.worktreePath, { recursive: true, force: true });
            }),
            Effect.andThen(Effect.logWarning(`worktree cleanup warning for ${checkout.worktreePath}: ${String(cause)}`)),
          ),
        ),
      );

    return Effect.acquireRelease(acquire, release);
  }

  /**
   * Runs `use` with a clean disposable per-task `git worktree` checked out at the latest fetched tip of `affinityBranch`,
   * guaranteeing worktree teardown and pruning when `use` exits on any path.
   */
  withCheckout<A, E, R>(
    input: { readonly taskId: string; readonly affinityBranch: AffinityBranch },
    use: (checkout: GitWorkspaceCheckout) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | GitWorkspaceError, R> {
    return Effect.scoped(Effect.flatMap(this.acquireCheckout(input), use));
  }
}

/** Creates a `GitMirrorWorkspace` backed by a persistent bare-mirror volume and disposable worktree scratch root. */
export const createGitMirrorWorkspace = (options: GitMirrorWorkspaceOptions): GitMirrorWorkspace => new GitMirrorWorkspace(options);
