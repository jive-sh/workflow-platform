/**
 * A process of its own that brings one mirror up to its branch several times, as a second machine on the same volume
 * does. It writes `enter <pid>` once it holds the mirror's lock and `leave <pid>` before it lets go, to a log both writers
 * share, so the lock test can see that no two writes overlapped.
 */
import { appendFileSync } from "node:fs";
import { Array as Arr, Effect, Option } from "effect";
import { createGitMirrorWorkspace, GIT_MIRROR_WORKSPACE_DEFAULTS } from "../../worker/git-workspace";
import { flockMirrorLocks, type IMirrorLocks } from "../../worker/mirror-lock";

const argument = (index: number) =>
  Option.getOrThrowWith(Arr.get(Bun.argv, index), () => new Error("usage: mirror-writer.fixture.ts <mirrors root> <upstream> <log> <checkouts root>"));
const [mirrorsRoot, upstream, log, checkoutsRoot] = [argument(2), argument(3), argument(4), argument(5)];

const loggedLocks: IMirrorLocks = {
  *hold(input) {
    yield* Effect.gen(() => flockMirrorLocks.hold(input));
    yield* Effect.acquireRelease(
      Effect.sync(() => appendFileSync(log, `enter ${process.pid}\n`)),
      () => Effect.sync(() => appendFileSync(log, `leave ${process.pid}\n`)),
    );
  },
};

const workspace = createGitMirrorWorkspace({
  ...GIT_MIRROR_WORKSPACE_DEFAULTS,
  mirrorsRoot,
  worktreesRoot: checkoutsRoot,
  resolveRemoteUrl: () => upstream,
  maybeLockTimeoutMs: Option.some(60_000),
  maybeMirrorLocks: Option.some(loggedLocks),
});

await Effect.runPromise(
  Effect.forEach(Arr.range(1, 5), () => Effect.gen(() => workspace.refreshBranch({ repo: "jive-sh/jive", branch: "main" })), { discard: true }),
);
