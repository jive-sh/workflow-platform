import { Data } from "effect";

// Its own module, importing no node: builtin: worker.ts reaches it through git-mirror-run.ts, and packages put worker.ts in
// their Convex bundle, which has no node:fs (test/src/convex-bundle.test.ts).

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
