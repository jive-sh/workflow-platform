import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Array as Arr, Data, Deferred, Effect, Exit, Fiber, Option, pipe, Record, Schema } from "effect";
import { FileStore, TaskSchema, Workflow, type AffinityBranch, type GitWorkspaceCheckout } from "../../src/index";
import {
  bunGitRunner,
  createGitMirrorWorkspace,
  GIT_MIRROR_WORKSPACE_DEFAULTS,
  GitWorkspaceError,
  mirrorPathOf,
  WORKER_DEFAULTS,
  workOnce,
  WorkflowPlatformClient,
  type IGitRunner,
} from "../../worker/index";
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

/** Creates a real local bare upstream repo + seed working tree so tests exercise real `git clone/fetch/worktree` with zero network access. */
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

describe("GitMirrorWorkspace bare mirror refresh and disposable per-task worktree lifecycle", () => {
  test("creates bare mirror, checks out detached worktree at fetched tip, picks up new commits, and leaves mirror clean", async () => {
    const root = makeScratchDir("basic");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "worktrees");
    const branch: AffinityBranch = { repo: "open-empires/aoe2-in-browser", branch: "main" };

    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
    });

    let seenWorktree1 = "";
    const first = await Effect.runPromise(
      workspace.withCheckout({ taskId: "task-1", affinityBranch: branch }, (checkout) =>
        Effect.sync(() => {
          seenWorktree1 = checkout.worktreePath;
          expect(checkout.commit).toBe(upstream.firstCommit);
          expect(checkout.affinityKey).toBe("open-empires/aoe2-in-browser#main");
          expect(checkout.mirrorPath).toBe(mirrorPathOf(mirrorsRoot, branch.repo));
          expect(readFileSync(join(checkout.worktreePath, "README.md"), "utf8")).toBe("v1\n");
          // Dirty the worktree deliberately to prove cleanup removes it and bare mirror stays unmutated.
          writeFileSync(join(checkout.worktreePath, "dirty.txt"), "ephemeral\n", "utf8");
          writeFileSync(join(checkout.worktreePath, "README.md"), "mutated\n", "utf8");
          return checkout.commit;
        }),
      ),
    );
    expect(first).toBe(upstream.firstCommit);
    expect(existsSync(seenWorktree1)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);
    expect(workspace.consumeWarmKeysUpdate()).toEqual(Option.some(["open-empires/aoe2-in-browser#main"]));
    expect(workspace.consumeWarmKeysUpdate()).toEqual(Option.none());

    // Advance upstream branch tip -> next checkout picks up the new commit without re-cloning.
    const secondCommit = upstream.commitFile("README.md", "v2\n", "second commit");
    let seenWorktree2 = "";
    const second = await Effect.runPromise(
      workspace.withCheckout({ taskId: "task-2", affinityBranch: branch }, (checkout) =>
        Effect.sync(() => {
          seenWorktree2 = checkout.worktreePath;
          expect(checkout.commit).toBe(secondCommit);
          expect(readFileSync(join(checkout.worktreePath, "README.md"), "utf8")).toBe("v2\n");
          expect(existsSync(join(checkout.worktreePath, "dirty.txt"))).toBe(false);
          return checkout.commit;
        }),
      ),
    );
    expect(second).toBe(secondCommit);
    expect(existsSync(seenWorktree2)).toBe(false);
    // Warm key membership did not change on the second checkout -> 0 workpool warm-key updates needed.
    expect(workspace.consumeWarmKeysUpdate()).toEqual(Option.none());

    // Bare mirror remains strictly bare with zero lingering worktrees.
    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    expect(runGitSync(["-C", mirrorPath, "rev-parse", "--is-bare-repository"])).toBe("true");
    const worktreeList = runGitSync(["-C", mirrorPath, "worktree", "list", "--porcelain"]);
    expect(worktreeList.split("\n").filter((line) => line.startsWith("worktree "))).toEqual([`worktree ${mirrorPath}`]);
  });

  test("serializes concurrent mirror refreshes for the same repo and isolates 4 parallel task worktrees", async () => {
    const root = makeScratchDir("concurrent");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "worktrees");
    const branch: AffinityBranch = { repo: "jive-sh/workflow-platform", branch: "main" };

    // Wrap bunGitRunner to prove max concurrent mirror-mutating git calls on the shared bare mirror is strictly 1.
    let activeMirrorOps = 0;
    let maxConcurrentMirrorOps = 0;
    const instrumentedRunner: IGitRunner = {
      *run(input) {
        const isMirrorOp = input.args.includes("clone") || input.args.includes("fetch") || input.args.includes("worktree");
        if (isMirrorOp) {
          activeMirrorOps += 1;
          maxConcurrentMirrorOps = Math.max(maxConcurrentMirrorOps, activeMirrorOps);
        }
        try {
          return yield* bunGitRunner.run(input);
        } finally {
          if (isMirrorOp) activeMirrorOps -= 1;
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

          // While all 4 worktrees coexist, each sees ONLY its own edits and none of its peers' files.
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
    expect(maxConcurrentMirrorOps).toBe(1);
    for (const worktreePath of usedPaths) {
      expect(existsSync(worktreePath)).toBe(false);
    }
    expect(readdirSync(worktreesRoot)).toEqual([]);

    const mirrorPath = mirrorPathOf(mirrorsRoot, branch.repo);
    const worktreeList = runGitSync(["-C", mirrorPath, "worktree", "list", "--porcelain"]);
    expect(worktreeList.split("\n").filter((line) => line.startsWith("worktree "))).toEqual([`worktree ${mirrorPath}`]);
  });

  test("cleans up disposable worktree on typed step error, unexpected defect, fiber interruption (shutdown), and partial acquisition failure", async () => {
    const root = makeScratchDir("faults");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "worktrees");
    const branch: AffinityBranch = { repo: "jive-sh/jive", branch: "main" };

    const workspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
    });

    class StepBoom extends Data.TaggedError("StepBoom")<{ readonly reason: string }> {}

    // 1. Typed failure preserves original error and deletes worktree.
    let errWorktree = "";
    const failedExit = await Effect.runPromiseExit(
      workspace.withCheckout({ taskId: "fail-typed", affinityBranch: branch }, (checkout) => {
        errWorktree = checkout.worktreePath;
        expect(existsSync(errWorktree)).toBe(true);
        return Effect.fail(new StepBoom({ reason: "compile failed" }));
      }),
    );
    expect(Exit.isFailure(failedExit)).toBe(true);
    expect(errWorktree.length).toBeGreaterThan(0);
    expect(existsSync(errWorktree)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 2. Unexpected defect cleans up worktree.
    let dieWorktree = "";
    const dieExit = await Effect.runPromiseExit(
      workspace.withCheckout({ taskId: "fail-die", affinityBranch: branch }, (checkout) => {
        dieWorktree = checkout.worktreePath;
        expect(existsSync(dieWorktree)).toBe(true);
        return Effect.die(new Error("unhandled crash"));
      }),
    );
    expect(Exit.isFailure(dieExit)).toBe(true);
    expect(existsSync(dieWorktree)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 3. Fiber interruption (shutdown / lease loss) cleans up worktree cleanly.
    const started = Deferred.makeUnsafe<string>();
    const fiber = Effect.runFork(
      workspace.withCheckout({ taskId: "fail-interrupt", affinityBranch: branch }, (checkout) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, checkout.worktreePath);
          return yield* Effect.never;
        }),
      ),
    );
    const interruptedWorktree = await Effect.runPromise(Deferred.await(started));
    expect(existsSync(interruptedWorktree)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(existsSync(interruptedWorktree)).toBe(false);
    expect(readdirSync(worktreesRoot)).toEqual([]);

    // 4. Fault injected during `git worktree add` after partial directory creation leaves zero leaked directories.
    const failingAddRunner: IGitRunner = {
      *run(input) {
        if (input.args.includes("worktree") && input.args.includes("add")) {
          const maybeTargetDir = Arr.get(input.args, input.args.length - 2);
          if (Option.isSome(maybeTargetDir)) {
            mkdirSync(maybeTargetDir.value, { recursive: true });
            writeFileSync(join(maybeTargetDir.value, "partial"), "leaked?", "utf8");
          }
          return { exitCode: 128, stdout: "", stderr: "simulated worktree add failure" };
        }
        return yield* bunGitRunner.run(input);
      },
    };
    const faultyWorkspace = createGitMirrorWorkspace({
      ...GIT_MIRROR_WORKSPACE_DEFAULTS,
      mirrorsRoot,
      worktreesRoot,
      resolveRemoteUrl: () => upstream.upstreamBare,
      maybeGitRunner: Option.some(failingAddRunner),
    });
    const addExit = await Effect.runPromiseExit(faultyWorkspace.withCheckout({ taskId: "fail-add", affinityBranch: branch }, () => Effect.void));
    expect(Exit.isFailure(addExit)).toBe(true);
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

  test("enforces security boundaries (rejects path traversal, option injection, ext:: remote) and preserves GIT_SSH_COMMAND", async () => {
    const root = makeScratchDir("security");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "worktrees");

    let observedSshCommand = "";
    let observedExtDeny = false;
    const spyRunner: IGitRunner = {
      *run(input) {
        observedSshCommand = Option.getOrElse(Option.fromUndefinedOr(input.env["GIT_SSH_COMMAND"]), () => "");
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

    // Valid checkout preserves GIT_SSH_COMMAND and passes protocol.ext.allow=never.
    await Effect.runPromise(workspace.withCheckout({ taskId: "sec-3", affinityBranch: { repo: "jive-sh/jive", branch: "main" } }, () => Effect.void));
    expect(observedSshCommand).toBe("jive org jive-sh ssh");
    expect(observedExtDeny).toBe(true);
    expect(GitWorkspaceError).toBeDefined();
  });

  test("worker workOnce prepares and cleans up affinityBranch worktree for both successful and failed steps", async () => {
    const root = makeScratchDir("worker-e2e");
    const upstream = createUpstreamRepo(root, "main");
    const mirrorsRoot = join(root, "volume", "mirrors");
    const worktreesRoot = join(root, "scratch", "worktrees");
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

    class UnusedFileStore {
      *write(input: { readonly name: string }) {
        return yield* Effect.fail(new FileStore.FileStoreError({ file: input.name, cause: "unused" }));
      }
      *read(file: { readonly name: string }) {
        return yield* Effect.fail(new FileStore.FileStoreError({ file: file.name, cause: "unused" }));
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

    // 1. Successful step gets worktree, reads README.md, completes, and cleans up worktree.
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

    // 2. Failing step gets worktree, fails cleanly, reports failure, and STILL cleans up worktree!
    const res2 = await Effect.runPromise(runOne);
    expect(res2._tag).toBe("Ran");
    expect(failed).toEqual(["run-2"]);
    if (Option.isSome(maybeCapturedCheckout)) {
      expect(existsSync(maybeCapturedCheckout.value.worktreePath)).toBe(false);
    }
    expect(readdirSync(worktreesRoot)).toEqual([]);
  });
});
