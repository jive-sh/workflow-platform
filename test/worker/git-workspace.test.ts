import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Cause, Data, Deferred, Effect, Exit, Fiber, Option, pipe, Record, Schema } from "effect";
import { FileStore, TaskSchema, Workflow, type AffinityBranch, type GitWorkspaceCheckout, type MachineSpec } from "../../src/index";
import {
  bunGitRunner,
  createGitMirrorWorkspace,
  flockMirrorLocks,
  GIT_MIRROR_WORKSPACE_DEFAULTS,
  GitWorkspaceError,
  type IMirrorLocks,
  type IResourceCalls,
  mirrorPathOf,
  WORKER_DEFAULTS,
  workOnce,
  WorkflowPlatformClient,
  type IGitRunner,
} from "../../worker/index";
import { processUserId } from "../../worker/git-workspace";
import { QuietOrganization, takenFrom } from "./fakes";

const SCRATCH_PARENT = join(import.meta.dir, "..", "..", ".git-workspace-test-runs");
const createdRoots: Array<string> = [];

const makeScratchDir = (prefix: string): string => {
  mkdirSync(SCRATCH_PARENT, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH_PARENT, `${prefix}-`));
  createdRoots.push(dir);
  return dir;
};

afterEach(() => {
  while (createdRoots.length > 0) {
    const maybeDir = Option.fromUndefinedOr(createdRoots.pop());
    if (Option.isSome(maybeDir)) rmSync(maybeDir.value, { recursive: true, force: true });
  }
  if (existsSync(SCRATCH_PARENT) && readdirSync(SCRATCH_PARENT).length === 0) {
    rmSync(SCRATCH_PARENT, { recursive: true, force: true });
  }
});

const runGitSync = (args: ReadonlyArray<string>, maybeCwd: Option.Option<string> = Option.none()): string => {
  const proc = Bun.spawnSync(["git", ...args], {
    ...(Option.isSome(maybeCwd) ? { cwd: maybeCwd.value } : {}),
    env: {
      ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)),
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@jive.sh",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@jive.sh",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
};

/** Creates a real local bare upstream repo + seed working tree so tests exercise real `git clone/fetch` with zero network access. */
const createUpstreamRepo = (root: string, branch = "main") => {
  const upstreamBare = join(root, "upstream.git");
  const seed = join(root, "seed");
  const maybeSeed = Option.some(seed);
  runGitSync(["init", "--bare", upstreamBare]);
  runGitSync(["init", "-b", branch, seed]);
  runGitSync(["config", "user.name", "Test Bot"], maybeSeed);
  runGitSync(["config", "user.email", "test@jive.sh"], maybeSeed);
  runGitSync(["config", "commit.gpgsign", "false"], maybeSeed);
  runGitSync(["remote", "add", "origin", upstreamBare], maybeSeed);

  const commitFile = (relativePath: string, content: string, message: string): string => {
    const full = join(seed, relativePath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
    runGitSync(["add", relativePath], maybeSeed);
    runGitSync(["commit", "-m", message], maybeSeed);
    runGitSync(["push", "origin", branch], maybeSeed);
    return runGitSync(["rev-parse", "HEAD"], maybeSeed);
  };

  const firstCommit = commitFile("README.md", "v1\n", "initial commit");
  return { upstreamBare, seed, firstCommit, commitFile };
};

/** A hash of every path and file under `root`, to show a read-only run changed nothing on the volume. */
const treeHash = (root: string): string => {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    const full = join(root, name);
    hasher.update(name);
    if (statSync(full).isFile()) hasher.update(readFileSync(full));
  }
  return hasher.digest("hex");
};

/** Whether a git call writes to a mirror: makes one, fetches into it, or changes its config. */
const writesMirror = (args: ReadonlyArray<string>): boolean => args.includes("fetch") || args.includes("--bare") || args.includes("config");

/** Mirror locks that refuse to be taken, for a workspace that must never write. */
const noLocks: IMirrorLocks = {
  *hold(input) {
    return yield* Effect.die(new Error(`a read-only workspace asked for the lock ${input.lockPath}`));
  },
};

describe("GitMirrorWorkspace bare mirror refresh and disposable per-task checkouts", () => {
  test("creates bare mirror, checks out the fetched tip on its own disk, picks up new commits, and leaves mirror clean", async () => {
    const root = makeScratchDir("basic");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const branch: AffinityBranch = { repo: "open-empires/aoe2-in-browser", branch: "main" };

    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
    });

    let seenCheckout1 = "";
    const first = await Effect.runPromise(
      workspace.withCheckout({ taskId: "task-1", affinityBranch: branch }, (checkout) =>
        Effect.sync(() => {
          seenCheckout1 = checkout.worktreePath;
          expect(checkout.commit).toBe(upstream.firstCommit);
          expect(checkout.affinityKey).toBe("open-empires/aoe2-in-browser#main");
          expect(checkout.mirrorPath).toBe(mirrorPathOf(mirrorsRoot, branch.repo));
          expect(readFileSync(join(checkout.worktreePath, "README.md"), "utf8")).toBe("v1\n");
          // The checkout borrows the mirror's objects, and its origin is the repository, never the mirror.
          expect(readFileSync(join(checkout.worktreePath, ".git", "objects", "info", "alternates"), "utf8")).toContain(checkout.mirrorPath);
          expect(runGitSync(["-C", checkout.worktreePath, "remote", "get-url", "origin"])).toBe(upstream.upstreamBare);
          writeFileSync(join(checkout.worktreePath, "dirty.txt"), "ephemeral\n", "utf8");
          writeFileSync(join(checkout.worktreePath, "README.md"), "mutated\n", "utf8");
          return checkout.commit;
        }),
      ),
    );
    expect(first).toBe(upstream.firstCommit);
    expect(existsSync(seenCheckout1)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);
    expect(workspace.consumeWarmKeysUpdate()).toEqual(Option.some(["open-empires/aoe2-in-browser#main"]));
    expect(workspace.consumeWarmKeysUpdate()).toEqual(Option.none());

    const secondCommit = upstream.commitFile("README.md", "v2\n", "second commit");
    let seenCheckout2 = "";
    const second = await Effect.runPromise(
      workspace.withCheckout({ taskId: "task-2", affinityBranch: branch }, (checkout) =>
        Effect.sync(() => {
          seenCheckout2 = checkout.worktreePath;
          expect(checkout.commit).toBe(secondCommit);
          expect(readFileSync(join(checkout.worktreePath, "README.md"), "utf8")).toBe("v2\n");
          expect(existsSync(join(checkout.worktreePath, "dirty.txt"))).toBe(false);
          return checkout.commit;
        }),
      ),
    );
    expect(second).toBe(secondCommit);
    expect(existsSync(seenCheckout2)).toBe(false);
    expect(workspace.consumeWarmKeysUpdate()).toEqual(Option.none());

    // The mirror stays bare, holds no record of any checkout, and never collects garbage.
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    expect(runGitSync(["-C", mirrorPath, "rev-parse", "--is-bare-repository"])).toBe("true");
    expect(existsSync(join(mirrorPath, "worktrees"))).toBe(false);
    expect(runGitSync(["-C", mirrorPath, "config", "gc.auto"])).toBe("0");
    expect(runGitSync(["-C", mirrorPath, "config", "maintenance.auto"])).toBe("false");
  });

  test("serializes concurrent mirror writes for the same repo and isolates 4 parallel task checkouts", async () => {
    const root = makeScratchDir("concurrent");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const branch: AffinityBranch = { repo: "jive-sh/workflow-platform", branch: "main" };

    let activeWrites = 0;
    let mostConcurrentWrites = 0;
    const instrumentedRunner: IGitRunner = {
      *run(input) {
        const isWrite = writesMirror(input.args);
        if (isWrite) {
          activeWrites += 1;
          mostConcurrentWrites = Math.max(mostConcurrentWrites, activeWrites);
        }
        try {
          return yield* bunGitRunner.run(input);
        } finally {
          if (isWrite) activeWrites -= 1;
        }
      },
    };

    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
      maybeGitRunner: Option.some(instrumentedRunner),
    });

    const gate = Deferred.makeUnsafe<boolean>();
    let entered = 0;
    const parallelTasks = [0, 1, 2, 3].map((index) =>
      workspace.withCheckout({ taskId: `parallel-${index}`, affinityBranch: branch }, (checkout) =>
        Effect.gen(function* () {
          writeFileSync(join(checkout.worktreePath, `task-${index}.txt`), `content-${index}`, "utf8");
          writeFileSync(join(checkout.worktreePath, "README.md"), `edited-by-${index}`, "utf8");
          entered += 1;
          if (entered === 4) {
            yield* Deferred.succeed(gate, true);
          }
          yield* Deferred.await(gate);

          // While all 4 checkouts coexist, each sees ONLY its own edits and none of its peers' files.
          expect(readFileSync(join(checkout.worktreePath, "README.md"), "utf8")).toBe(`edited-by-${index}`);
          for (let peer = 0; peer < 4; peer += 1) {
            expect(existsSync(join(checkout.worktreePath, `task-${peer}.txt`))).toBe(peer === index);
          }
          return checkout.worktreePath;
        }),
      ),
    );

    const usedPaths = await Effect.runPromise(Effect.all(parallelTasks, { concurrency: "unbounded" }));
    expect(new Set(usedPaths).size).toBe(4);
    expect(mostConcurrentWrites).toBe(1);
    for (const checkoutPath of usedPaths) {
      expect(existsSync(checkoutPath)).toBe(false);
    }
    expect(readdirSync(worktreesRoot)).toEqual([]);
    expect(existsSync(join(mirrorPathOf(mirrorsRoot, branch.repo), "worktrees"))).toBe(false);
  });

  test("deletes the checkout on typed step error, unexpected defect, fiber interruption (shutdown), and a failed checkout", async () => {
    const root = makeScratchDir("faults");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const branch: AffinityBranch = { repo: "jive-sh/jive", branch: "main" };

    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
    });

    class StepBoom extends Data.TaggedError("StepBoom")<{ readonly reason: string }> {}

    // 1. Typed failure preserves original error and deletes the checkout.
    let errCheckout = "";
    const failedExit = await Effect.runPromiseExit(
      workspace.withCheckout({ taskId: "fail-typed", affinityBranch: branch }, (checkout) => {
        errCheckout = checkout.worktreePath;
        expect(existsSync(errCheckout)).toBe(true);
        return Effect.fail(new StepBoom({ reason: "compile failed" }));
      }),
    );
    expect(Exit.isFailure(failedExit)).toBe(true);
    expect(errCheckout.length).toBeGreaterThan(0);
    expect(existsSync(errCheckout)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 2. Unexpected defect deletes the checkout.
    let dieCheckout = "";
    const dieExit = await Effect.runPromiseExit(
      workspace.withCheckout({ taskId: "fail-die", affinityBranch: branch }, (checkout) => {
        dieCheckout = checkout.worktreePath;
        expect(existsSync(dieCheckout)).toBe(true);
        return Effect.die(new Error("unhandled crash"));
      }),
    );
    expect(Exit.isFailure(dieExit)).toBe(true);
    expect(existsSync(dieCheckout)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 3. Fiber interruption (shutdown / lease loss) deletes the checkout.
    const started = Deferred.makeUnsafe<string>();
    const fiber = Effect.runFork(
      workspace.withCheckout({ taskId: "fail-interrupt", affinityBranch: branch }, (checkout) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, checkout.worktreePath);
          return yield* Effect.never;
        }),
      ),
    );
    const interruptedCheckout = await Effect.runPromise(Deferred.await(started));
    expect(existsSync(interruptedCheckout)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(existsSync(interruptedCheckout)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 4. A checkout that fails after its clone made the directory leaves nothing behind.
    const failingCheckoutRunner: IGitRunner = {
      *run(input) {
        if (input.args.includes("--detach")) return { exitCode: 128, stdout: "", stderr: "simulated checkout failure" };
        return yield* bunGitRunner.run(input);
      },
    };
    const faultyWorkspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
      maybeGitRunner: Option.some(failingCheckoutRunner),
    });
    const checkoutExit = await Effect.runPromiseExit(faultyWorkspace.withCheckout({ taskId: "fail-checkout", affinityBranch: branch }, () => Effect.void));
    expect(Exit.isFailure(checkoutExit)).toBe(true);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 5. Corrupted bare mirror is automatically recovered by re-cloning once cleanly.
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    writeFileSync(join(mirrorPath, "HEAD"), "not-a-valid-head", "utf8");
    const recoveredCommit = await Effect.runPromise(
      workspace.withCheckout({ taskId: "recover-corrupt", affinityBranch: branch }, (checkout) => Effect.succeed(checkout.commit)),
    );
    expect(recoveredCommit).toBe(upstream.firstCommit);
    expect(readdirSync(worktreesRoot)).toEqual([]);
  });

  test("removes git's own lock files a writer that died left in the mirror, while holding the mirror's lock", async () => {
    const root = makeScratchDir("left-locks");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const branch: AffinityBranch = { repo: "jive-sh/jive", branch: "main" };
    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot: join(root, "scratch", "checkouts"),
      resolveRemoteUrl: () => upstream.upstreamBare,
    });
    await Effect.runPromise(workspace.withCheckout({ taskId: "first", affinityBranch: branch }, () => Effect.void));
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    const left = [join(mirrorPath, "packed-refs.lock"), join(mirrorPath, "refs", "remotes", "origin", "main.lock")];
    for (const path of left) writeFileSync(path, "", "utf8");

    const newer = upstream.commitFile("README.md", "v2\n", "second commit");
    const commit = await Effect.runPromise(
      workspace.withCheckout({ taskId: "after-crash", affinityBranch: branch }, (checkout) => Effect.succeed(checkout.commit)),
    );
    expect(commit).toBe(newer);
    for (const path of left) expect(existsSync(path)).toBe(false);
  });

  test("fails a write that waits for the mirror's lock longer than its limit, with why", async () => {
    const root = makeScratchDir("lock-wait");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const branch: AffinityBranch = { repo: "jive-sh/jive", branch: "main" };
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    mkdirSync(join(mirrorPath, ".."), { recursive: true });
    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot: join(root, "scratch", "checkouts"),
      resolveRemoteUrl: () => upstream.upstreamBare,
      maybeLockTimeoutMs: Option.some(700),
    });

    // Another writer holds the mirror's lock, as a stuck machine would.
    const held = Deferred.makeUnsafe<boolean>();
    const holder = Effect.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.gen(() => flockMirrorLocks.hold({ lockPath: `${mirrorPath}.lock`, timeoutMs: 5_000 }));
          yield* Deferred.succeed(held, true);
          return yield* Effect.never;
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(held));
    const waited = await Effect.runPromiseExit(workspace.withCheckout({ taskId: "waits", affinityBranch: branch }, () => Effect.void));
    await Effect.runPromise(Fiber.interrupt(holder));

    expect(Exit.isFailure(waited)).toBe(true);
    if (Exit.isFailure(waited)) {
      const error = Option.getOrThrow(Cause.findErrorOption(waited.cause));
      expect(error).toBeInstanceOf(GitWorkspaceError);
      expect(error).toMatchObject({ operation: "lock" });
      expect(String(error.message)).toContain("another writer held it for more than 1 s");
    }
    // Once the other writer is gone, the next write gets the lock.
    const commit = await Effect.runPromise(workspace.withCheckout({ taskId: "after", affinityBranch: branch }, (checkout) => Effect.succeed(checkout.commit)));
    expect(commit).toBe(upstream.firstCommit);
  });

  test("on a read-only mount writes nothing, and says whether the mirror is missing or older than its branch", async () => {
    const root = makeScratchDir("read-only");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const branch: AffinityBranch = { repo: "jive-sh/jive", branch: "main" };

    // A machine that mounts the volume read-write makes the mirror.
    const writer = createGitMirrorWorkspace({ ...GIT_MIRROR_WORKSPACE_DEFAULTS, mirrorsRoot, worktreesRoot, resolveRemoteUrl: () => upstream.upstreamBare });
    await Effect.runPromise(writer.withCheckout({ taskId: "writer", affinityBranch: branch }, () => Effect.void));
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    const before = treeHash(mirrorPath);

    const calls: Array<ReadonlyArray<string>> = [];
    const spy: IGitRunner = {
      *run(input) {
        calls.push(input.args);
        return yield* bunGitRunner.run(input);
      },
    };
    const reader = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
      maybeReadOnly: Option.some(true),
      maybeGitRunner: Option.some(spy),
      maybeMirrorLocks: Option.some(noLocks),
    });

    const readme = await Effect.runPromise(
      reader.withCheckout({ taskId: "reader", affinityBranch: branch }, (checkout) =>
        Effect.sync(() => {
          expect(checkout.commit).toBe(upstream.firstCommit);
          return readFileSync(join(checkout.worktreePath, "README.md"), "utf8");
        }),
      ),
    );
    expect(readme).toBe("v1\n");
    expect(calls.filter(writesMirror)).toEqual([]);
    expect(treeHash(mirrorPath)).toBe(before);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // The branch moved, and no read-write machine has fetched it yet: the run fails, saying the mirror is older.
    const newer = upstream.commitFile("README.md", "v2\n", "second commit");
    const older = await Effect.runPromiseExit(reader.withCheckout({ taskId: "older", affinityBranch: branch }, () => Effect.void));
    expect(Exit.isFailure(older)).toBe(true);
    if (Exit.isFailure(older)) {
      const message = Option.getOrThrow(Cause.findErrorOption(older.cause)).message;
      expect(message).toContain(`the mirror is older than main: it holds main at ${upstream.firstCommit}, and main is at ${newer}`);
      expect(message).toContain("A step whose machine mounts the volume read-write fetches the branch when its task starts");
    }

    // A repository with no mirror on the volume at all.
    const missing = await Effect.runPromiseExit(
      reader.withCheckout({ taskId: "missing", affinityBranch: { repo: "jive-sh/other", branch: "main" } }, () => Effect.void),
    );
    expect(Exit.isFailure(missing)).toBe(true);
    if (Exit.isFailure(missing)) {
      expect(Option.getOrThrow(Cause.findErrorOption(missing.cause)).message).toContain("the volume holds no mirror of jive-sh/other");
    }
    expect(calls.filter(writesMirror)).toEqual([]);
    expect(treeHash(mirrorPath)).toBe(before);
    expect(readdirSync(worktreesRoot)).toEqual([]);
  });

  test("enforces security boundaries, keeps GIT_SSH_COMMAND, and never gives git the platform's own variables", async () => {
    const root = makeScratchDir("security");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const SECRET = "session-token-that-must-not-leak";
    const maybePrevious = Option.fromUndefinedOr(process.env["JIVE_ORG_SESSION_TOKEN"]);
    process.env["JIVE_ORG_SESSION_TOKEN"] = SECRET;
    try {
      const environments: Array<Readonly<Record<string, string>>> = [];
      let observedExtDeny = false;
      const spyRunner: IGitRunner = {
        *run(input) {
          environments.push(input.env);
          if (input.args.includes("protocol.ext.allow=never")) observedExtDeny = true;
          return yield* bunGitRunner.run(input);
        },
      };

      const upstream = createUpstreamRepo(root, "main");
      const workspace = createGitMirrorWorkspace({
        ...GIT_MIRROR_WORKSPACE_DEFAULTS,
        mirrorsRoot,
        worktreesRoot,
        resolveRemoteUrl: () => upstream.upstreamBare,
        maybeEnv: Option.some({ GIT_SSH_COMMAND: "jive org jive-sh ssh" }),
        maybeGitRunner: Option.some(spyRunner),
      });

      // Rejects invalid affinityBranch before touching disk or spawning git.
      const badExit = await Effect.runPromiseExit(
        workspace.withCheckout({ taskId: "sec-1", affinityBranch: { repo: "../escape", branch: "main" } }, () => Effect.void),
      );
      expect(Exit.isFailure(badExit)).toBe(true);
      expect(existsSync(mirrorsRoot)).toBe(false);

      // Rejects ext:: remote URL.
      const extWorkspace = createGitMirrorWorkspace({
        ...GIT_MIRROR_WORKSPACE_DEFAULTS,
        mirrorsRoot,
        worktreesRoot,
        resolveRemoteUrl: () => "ext::sh -c evil",
      });
      const extExit = await Effect.runPromiseExit(
        extWorkspace.withCheckout({ taskId: "sec-2", affinityBranch: { repo: "jive-sh/jive", branch: "main" } }, () => Effect.void),
      );
      expect(Exit.isFailure(extExit)).toBe(true);

      // A valid checkout keeps GIT_SSH_COMMAND, refuses ext::, and gives git no JIVE_ variable.
      let checkoutConfig = "";
      await Effect.runPromise(
        workspace.withCheckout({ taskId: "sec-3", affinityBranch: { repo: "jive-sh/jive", branch: "main" } }, (checkout) =>
          Effect.sync(() => {
            checkoutConfig = readFileSync(join(checkout.worktreePath, ".git", "config"), "utf8");
          }),
        ),
      );
      expect(environments.length).toBeGreaterThan(0);
      for (const env of environments) {
        expect(Option.fromUndefinedOr(env["GIT_SSH_COMMAND"])).toEqual(Option.some("jive org jive-sh ssh"));
        expect(Object.keys(env).filter((name) => name.startsWith("JIVE_"))).toEqual([]);
        expect(Object.values(env)).not.toContain(SECRET);
      }
      expect(observedExtDeny).toBe(true);
      // Nothing secret is written to the volume or the checkout.
      expect(readFileSync(join(mirrorPathOf(mirrorsRoot, "jive-sh/jive"), "config"), "utf8")).not.toContain(SECRET);
      expect(checkoutConfig).not.toContain(SECRET);
    } finally {
      if (Option.isSome(maybePrevious)) process.env["JIVE_ORG_SESSION_TOKEN"] = maybePrevious.value;
      else delete process.env["JIVE_ORG_SESSION_TOKEN"];
    }
  });

  test("worker workOnce prepares and deletes the affinityBranch checkout for both successful and failed steps", async () => {
    const root = makeScratchDir("worker-e2e");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const branch: AffinityBranch = { repo: "jive-sh/workflow-platform", branch: "main" };

    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
    });

    const schema = TaskSchema.make({ fields: Schema.Struct({ shouldFail: Schema.Boolean }) });
    let maybeCapturedCheckout = Option.none<GitWorkspaceCheckout>();
    let capturedReadme = "";

    const wf = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "repo-worker",
      task: schema,
      endStates: ["done"],
      budgets: { agents: 0, cpu: 2 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        build: step.code({
          ...Workflow.STEP_DEFAULTS,
          maybeAffinityBranch: Option.some(branch),
          endStates: ["done"],
          *run(input) {
            maybeCapturedCheckout = input.maybeGitCheckout;
            const checkout = Option.getOrThrow(input.maybeGitCheckout);
            expect(input.maybeAffinityBranch).toEqual(Option.some(branch));
            capturedReadme = readFileSync(join(checkout.worktreePath, "README.md"), "utf8");
            if (input.fields.shouldFail) {
              return yield* Effect.fail("intentional build error");
            }
            return Workflow.outcome("done");
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "build" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "build", endState: "done" }, to: { end: "done" } },
      ],
    });

    const completed: Array<string> = [];
    const failed: Array<string> = [];
    const queue = [
      takenFrom({
        run: "run-1",
        workflow: "repo-worker",
        step: "build",
        task: { id: "task-ok", fields: { shouldFail: false }, files: [], notes: [] },
        affinityBranch: branch,
      }),
      takenFrom({
        run: "run-2",
        workflow: "repo-worker",
        step: "build",
        task: { id: "task-fail", fields: { shouldFail: true }, files: [], notes: [] },
        affinityBranch: branch,
      }),
    ];

    class FakeOrg extends QuietOrganization {
      override *takeNext() {
        return Option.fromUndefinedOr(queue.shift());
      }
      override *complete(input: { readonly run: string }) {
        completed.push(input.run);
        return Option.none();
      }
      override *fail(input: { readonly run: string }) {
        failed.push(input.run);
      }
    }

    const runOne = pipe(
      Effect.gen(() =>
        workOnce({
          ...WORKER_DEFAULTS,
          worker: "warm-vm-1",
          workflows: [wf],
          leaseMs: 60_000,
          maybeGitWorkspace: Option.some(workspace),
        }),
      ),
      Effect.provideService(WorkflowPlatformClient, new FakeOrg()),
      Effect.provideService(FileStore.FileStore, new UnusedFileStore()),
    );

    const res1 = await Effect.runPromise(runOne);
    expect(res1._tag).toBe("Ran");
    expect(completed).toEqual(["run-1"]);
    expect(capturedReadme).toBe("v1\n");
    expect(Option.isSome(maybeCapturedCheckout)).toBe(true);
    if (Option.isSome(maybeCapturedCheckout)) {
      expect(existsSync(maybeCapturedCheckout.value.worktreePath)).toBe(false);
    }
    expect(readdirSync(worktreesRoot)).toEqual([]);
    expect(workspace.warmKeys()).toEqual(["jive-sh/workflow-platform#main"]);

    const res2 = await Effect.runPromise(runOne);
    expect(res2._tag).toBe("Ran");
    expect(failed).toEqual(["run-2"]);
    if (Option.isSome(maybeCapturedCheckout)) {
      expect(existsSync(maybeCapturedCheckout.value.worktreePath)).toBe(false);
    }
    expect(readdirSync(worktreesRoot)).toEqual([]);
  });
});

class UnusedFileStore {
  *write(input: { readonly name: string }) {
    return yield* Effect.fail(new FileStore.FileStoreError({ file: input.name, cause: "unused" }));
  }
  *read(file: { readonly name: string }) {
    return yield* Effect.fail(new FileStore.FileStoreError({ file: file.name, cause: "unused" }));
  }
}

describe("a run of a step whose machine keeps git mirrors", () => {
  const mirroringMachine: MachineSpec = {
    image: "registry.example.org/repo-tools:1",
    command: ["bun", "run-worker.ts"],
    cpus: 1,
    memoryGib: 1,
    timeoutSeconds: 600,
    network: { kind: "internet" },
    filesystems: [{ filesystem: "mirrors", path: "/mnt/mirrors" }],
    gitMirrors: "mirrors",
  };
  const RESOURCES = {
    machines: { connection: "compute:c1", provider: "compute", type: "worker", instance: "pool" },
    mirrors: { connection: "compute:c1", provider: "compute", type: "filesystem", instance: "pool/mirrors" },
    source: { connection: "github:g1", provider: "git-host", type: "repository", instance: "acme/app" },
  };

  /** Runs one task naming `repo`, with a git-host connector that answers `answer` for the bound repository. */
  const runWith = async (input: { readonly repo: string; readonly answer: (remote: string) => unknown }) => {
    const root = makeScratchDir("mirrored-run");
    const upstream = createUpstreamRepo(root, "main");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot: join(root, "volume", "mirrors"),
      worktreesRoot,
      resolveRemoteUrl: (repo) => {
        throw new Error(`fetched ${repo} by name`);
      },
    });
    let maybeOrigin = Option.none<string>();
    const wf = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "mirrored",
      task: TaskSchema.make({ fields: Schema.Struct({}) }),
      endStates: ["done"],
      budgets: { agents: 0, cpu: 1 },
      resources: {
        machines: { provider: "compute", type: "worker", permissions: ["run"] },
        mirrors: { provider: "compute", type: "filesystem", permissions: ["mount"] },
        source: { provider: "git-host", type: "repository", permissions: ["read"] },
      },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        build: step.code({
          ...Workflow.STEP_DEFAULTS,
          maybeMachine: Option.some(mirroringMachine),
          access: { ...Workflow.NO_ACCESS, resources: ["machines", "mirrors", "source"] },
          endStates: ["done"],
          *run(stepInput) {
            const checkout = Option.getOrThrow(stepInput.maybeGitCheckout);
            maybeOrigin = Option.some(runGitSync(["-C", checkout.worktreePath, "remote", "get-url", "origin"]));
            return Workflow.outcome("done");
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "build" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "build", endState: "done" }, to: { end: "done" } },
      ],
    });
    const asked: Array<object> = [];
    const errors: Array<string> = [];
    const completed: Array<string> = [];
    const queue = [
      takenFrom({
        run: "run-1",
        workflow: "mirrored",
        step: "build",
        task: { id: "task-1", fields: {}, files: [], notes: [] },
        affinityBranch: { repo: input.repo, branch: "main" },
        resources: RESOURCES,
      }),
    ];
    const calls: IResourceCalls = {
      *call(call) {
        asked.push(call);
        return input.answer(upstream.upstreamBare);
      },
    };
    class FakeOrg extends QuietOrganization {
      override *takeNext() {
        return Option.fromUndefinedOr(queue.shift());
      }
      override *complete(done: { readonly run: string }) {
        completed.push(done.run);
        return Option.none();
      }
      override *fail(failure: { readonly error: string }) {
        errors.push(failure.error);
      }
      override resourceCalls() {
        return Option.some(calls);
      }
    }
    await Effect.runPromise(
      pipe(
        Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "machine-1", workflows: [wf], leaseMs: 60_000, maybeGitWorkspace: Option.some(workspace) })),
        Effect.provideService(WorkflowPlatformClient, new FakeOrg()),
        Effect.provideService(FileStore.FileStore, new UnusedFileStore()),
      ),
    );
    return { asked, errors, completed, maybeOrigin, upstream, checkouts: existsSync(worktreesRoot) ? readdirSync(worktreesRoot) : [] };
  };
  const found = (visibility: "public" | "private") => (remote: string) => ({ status: "found", resource: { id: "acme/app", visibility, url: remote } });

  test("fetches its bound repository from where the connector says it is, as the run", async () => {
    const { asked, errors, completed, maybeOrigin, upstream, checkouts } = await runWith({ repo: "acme/app", answer: found("public") });
    expect(errors).toEqual([]);
    expect(completed).toEqual(["run-1"]);
    expect(asked).toEqual([{ run: "run-1", resource: "source", module: "repositories", function: "get", args: {} }]);
    expect(maybeOrigin).toEqual(Option.some(upstream.upstreamBare));
    expect(checkouts).toEqual([]);
  });

  test("fails, fetching nothing, when its task names a repository not bound to the step", async () => {
    const { asked, errors, completed } = await runWith({ repo: "acme/other", answer: found("public") });
    expect(completed).toEqual([]);
    expect(asked).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("step build may fetch only a repository bound to source; acme/other is bound to none of them")]);
  });

  test("fails with why when the repository is private, which this release doesn't fetch", async () => {
    const { errors, completed } = await runWith({ repo: "acme/app", answer: found("private") });
    expect(completed).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("acme/app is private, and this release of the platform fetches only public repositories")]);
  });

  test("fails with the connector's reason when it refuses to read the repository", async () => {
    const { errors } = await runWith({ repo: "acme/app", answer: () => ({ status: "refused", reason: "no read grant" }) });
    expect(errors).toEqual([expect.stringContaining("the git-host connector refused to read acme/app: no read grant")]);
  });
});

describe("a mirror a writer finds in doubt", () => {
  const branch: AffinityBranch = { repo: "jive-sh/jive", branch: "main" };

  /** A mirror made by one checkout, and what a later run must leave as it is: its objects, refs and HEAD. */
  const madeMirror = async (prefix: string) => {
    const root = makeScratchDir(prefix);
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "checkouts");
    const writer = createGitMirrorWorkspace({ ...GIT_MIRROR_WORKSPACE_DEFAULTS, mirrorsRoot, worktreesRoot, resolveRemoteUrl: () => upstream.upstreamBare });
    await Effect.runPromise(writer.withCheckout({ taskId: "first", affinityBranch: branch }, () => Effect.void));
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    const contents = () => [treeHash(join(mirrorPath, "objects")), treeHash(join(mirrorPath, "refs")), readFileSync(join(mirrorPath, "HEAD"), "utf8")];
    const calls: Array<ReadonlyArray<string>> = [];
    /** A workspace on the same mirror whose git answers `verify` for the mirror check, and runs everything else. */
    const workspaceWith = (
      verify: (input: Parameters<IGitRunner["run"]>[0]) => Effect.Effect<{ exitCode: number; stdout: string; stderr: string }, GitWorkspaceError>,
    ) =>
      createGitMirrorWorkspace({
        ...GIT_MIRROR_WORKSPACE_DEFAULTS,
        mirrorsRoot,
        worktreesRoot,
        resolveRemoteUrl: () => upstream.upstreamBare,
        maybeGitRunner: Option.some({
          *run(input) {
            calls.push(input.args);
            if (input.args.includes("--is-bare-repository")) return yield* verify(input);
            return yield* bunGitRunner.run(input);
          },
        }),
      });
    const real = (input: Parameters<IGitRunner["run"]>[0]) => Effect.gen(() => bunGitRunner.run(input));
    return { root, upstream, mirrorPath, contents, calls, workspaceWith, real };
  };
  const messageOf = (exit: Exit.Exit<unknown, GitWorkspaceError>): string =>
    Exit.isFailure(exit) ? Option.match(Cause.findErrorOption(exit.cause), { onNone: () => Cause.pretty(exit.cause), onSome: (error) => error.message }) : "";

  test.each([
    { name: "git answers with an error, as on a short NFS outage", fails: false },
    { name: "git fails to start", fails: true },
  ])("is kept, and the run fails, when $name", async ({ fails }) => {
    const { mirrorPath, contents, calls, workspaceWith } = await madeMirror("could-not-tell");
    const before = contents();
    const workspace = workspaceWith(() =>
      fails
        ? Effect.fail(new GitWorkspaceError({ operation: "git rev-parse", repo: "", branch: "", cause: "spawn failed" }))
        : Effect.succeed({ exitCode: 128, stdout: "", stderr: "fatal: unable to read HEAD: Input/output error" }),
    );
    const exit = await Effect.runPromiseExit(workspace.withCheckout({ taskId: "doubt", affinityBranch: branch }, () => Effect.void));
    expect(messageOf(exit)).toContain(`could not tell whether ${mirrorPath} holds a mirror`);
    expect(messageOf(exit)).toContain("so it is kept as it is");
    expect(contents()).toEqual(before);
    expect(calls.filter((args) => args.includes("--bare") || args.includes("fetch"))).toEqual([]);
  });

  test("is replaced when its files prove it damaged", async () => {
    const { upstream, mirrorPath, workspaceWith, real } = await madeMirror("damaged");
    rmSync(join(mirrorPath, "objects"), { recursive: true, force: true });
    const commit = await Effect.runPromise(
      workspaceWith(real).withCheckout({ taskId: "repair", affinityBranch: branch }, (checkout) => Effect.succeed(checkout.commit)),
    );
    expect(commit).toBe(upstream.firstCommit);
    expect(existsSync(join(mirrorPath, "objects"))).toBe(true);
  });

  test("is not checked, and kept, when the fetch fails because the branch is gone", async () => {
    const { contents, calls, workspaceWith, real } = await madeMirror("branch-gone");
    const before = contents();
    const exit = await Effect.runPromiseExit(
      workspaceWith(real).withCheckout({ taskId: "gone", affinityBranch: { ...branch, branch: "gone" } }, () => Effect.void),
    );
    expect(messageOf(exit)).toContain("jive-sh/jive has no branch gone");
    expect(calls.filter((args) => args.includes("fsck"))).toEqual([]);
    expect(contents()).toEqual(before);
  });

  test("is not checked, and kept, when the fetch fails because the remote doesn't answer", async () => {
    const { root, upstream, contents, calls, workspaceWith, real } = await madeMirror("unreachable");
    const before = contents();
    renameSync(upstream.upstreamBare, join(root, "moved.git"));
    const exit = await Effect.runPromiseExit(workspaceWith(real).withCheckout({ taskId: "offline", affinityBranch: branch }, () => Effect.void));
    expect(messageOf(exit)).toContain(`${upstream.upstreamBare} did not answer either`);
    expect(calls.filter((args) => args.includes("fsck"))).toEqual([]);
    expect(contents()).toEqual(before);
  });
});

describe("what a machine needs to keep git mirrors", () => {
  /** Whether this process runs as root, which may write any directory, so no mode keeps it out. */
  const isRoot = Option.contains(processUserId(), 0);
  /** A git runner as on an image without git: every call fails as the default runner's does there. */
  const noGit: IGitRunner = {
    *run() {
      return yield* Effect.fail(new GitWorkspaceError({ operation: "git", repo: "", branch: "", cause: "git is not on this machine's image" }));
    },
  };
  const problemOf = (input: { readonly mirrorsRoot: string; readonly readOnly: boolean; readonly maybeGitRunner: Option.Option<IGitRunner> }) =>
    Effect.runPromise(
      Effect.gen(() =>
        createGitMirrorWorkspace({
          ...GIT_MIRROR_WORKSPACE_DEFAULTS,
          mirrorsRoot: input.mirrorsRoot,
          worktreesRoot: join(input.mirrorsRoot, "..", "checkouts"),
          resolveRemoteUrl: () => "unused",
          maybeReadOnly: Option.some(input.readOnly),
          maybeGitRunner: input.maybeGitRunner,
        }).machineProblem(),
      ),
    );

  test("is met by an image with git, whose user may write the mirrors root", async () => {
    const mirrorsRoot = join(makeScratchDir("machine-ok"), "mirrors");
    mkdirSync(mirrorsRoot);
    expect(await problemOf({ mirrorsRoot, readOnly: false, maybeGitRunner: Option.none() })).toEqual(Option.none());
  });

  test("names git when the image has none", async () => {
    const mirrorsRoot = join(makeScratchDir("machine-no-git"), "mirrors");
    mkdirSync(mirrorsRoot);
    expect(await problemOf({ mirrorsRoot, readOnly: false, maybeGitRunner: Option.some(noGit) })).toEqual(Option.some("git is not on this machine's image"));
  });

  test.skipIf(isRoot)("names the mirrors root and the user when that user may not write it, and asks nothing of a read-only mount", async () => {
    const mirrorsRoot = join(makeScratchDir("machine-not-writable"), "mirrors");
    mkdirSync(mirrorsRoot);
    chmodSync(mirrorsRoot, 0o555);
    try {
      const problem = Option.getOrThrow(await problemOf({ mirrorsRoot, readOnly: false, maybeGitRunner: Option.none() }));
      expect(problem).toBe(
        `user ${Option.getOrThrow(processUserId())} may not write ${mirrorsRoot}, where the mirrors are kept (EACCES): give that user write access to the share, or mount it read-only`,
      );
      expect(await problemOf({ mirrorsRoot, readOnly: true, maybeGitRunner: Option.none() })).toEqual(Option.none());
    } finally {
      chmodSync(mirrorsRoot, 0o755);
    }
  });
});
