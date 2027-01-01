/**
 * Runs inside a container as its image's own user, as a compute machine whose step keeps git mirrors on the mount it is
 * given. It prints, as one line of JSON, what the worker's start check finds (`machineProblem`), and with `checkout`, the
 * checkouts two tasks get of a repository whose branch moves between them, or why they failed and how long that took.
 *
 * Usage: non-root-mirror.fixture.ts <mirrors root> check|checkout
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Cause, Effect, Exit, Option, Record } from "effect";
import { optionalField } from "../../src/optional-field";
import { COMPUTE_CHECKOUTS_ROOT } from "../../worker/compute-worker";
import { createGitMirrorWorkspace, GIT_MIRROR_WORKSPACE_DEFAULTS } from "../../worker/git-workspace";

const argument = (index: number) =>
  Option.getOrThrowWith(Arr.get(Bun.argv, index), () => new Error("usage: non-root-mirror.fixture.ts <mirrors root> check|checkout"));
const [mirrorsRoot, mode] = [argument(2), argument(3)];

const IDENTITY = { GIT_AUTHOR_NAME: "Test Bot", GIT_AUTHOR_EMAIL: "test@jive.sh", GIT_COMMITTER_NAME: "Test Bot", GIT_COMMITTER_EMAIL: "test@jive.sh" };

const git = (args: ReadonlyArray<string>, cwd: string): void => {
  const env = { ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)), ...IDENTITY, GIT_CONFIG_NOSYSTEM: "1" };
  const proc = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
};

const upstream = join(tmpdir(), "upstream.git");
const seed = join(tmpdir(), "seed");
/** Commits `text` as README.md on the upstream's main branch. */
const publish = (text: string): void => {
  writeFileSync(join(seed, "README.md"), text);
  git(["add", "README.md"], seed);
  git(["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", text.trim()], seed);
  git(["push", "--quiet", "origin", "main"], seed);
};

const workspace = createGitMirrorWorkspace({
  ...GIT_MIRROR_WORKSPACE_DEFAULTS,
  mirrorsRoot,
  worktreesRoot: COMPUTE_CHECKOUTS_ROOT,
  resolveRemoteUrl: () => upstream,
  maybeLockTimeoutMs: Option.some(60_000),
});
const problem = optionalField("problem", await Effect.runPromise(Effect.gen(() => workspace.machineProblem())));

const say = (answer: object): void => {
  process.stdout.write(`${JSON.stringify(answer)}\n`);
};

if (mode === "check") {
  say(problem);
} else {
  git(["init", "--quiet", "--bare", upstream], tmpdir());
  mkdirSync(seed);
  git(["init", "--quiet", "-b", "main"], seed);
  git(["remote", "add", "origin", upstream], seed);
  publish("v1\n");
  const affinityBranch = { repo: "jive-sh/example", branch: "main" };
  const readme = (checkoutPath: string) => readFileSync(join(checkoutPath, "README.md"), "utf8");
  const checkout = (taskId: string) => workspace.withCheckout({ taskId, affinityBranch }, (made) => Effect.sync(() => readme(made.worktreePath)));
  const started = Date.now();
  const exit = await Effect.runPromiseExit(Effect.all([checkout("first"), Effect.sync(() => publish("v2\n")), checkout("second")]));
  const seconds = (Date.now() - started) / 1000;
  say(Exit.isSuccess(exit) ? { ...problem, readmes: [exit.value[0], exit.value[2]], seconds } : { ...problem, failure: Cause.pretty(exit.cause), seconds });
}
