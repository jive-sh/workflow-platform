import { Effect, Option, pipe, Result, type Scope, Schema } from "effect";
import type { AffinityBranch } from "../src/affinity-branch";
import { findGitMirrorRepository } from "../src/compute/git-mirrors";
import type { GitWorkspaceCheckout } from "../src/definition/step";
import type { GraphStep, WorkflowGraph } from "../src/graph";
import type { GitMirrorWorkspace } from "./git-workspace";
import { GitWorkspaceError } from "./git-workspace-error";
import type { IResourceCalls, TakenStep } from "./platform-client";

/** What a git-host connector's `repositories.get` answers, as far as a run's checkout needs it. */
const RepositoryAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    resource: Schema.Struct({ visibility: Schema.Literals(["public", "private"]), url: Schema.String }),
  }),
  Schema.Struct({ status: Schema.Literal("missing") }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);
const decodeRepositoryAnswer = Schema.decodeUnknownEffect(RepositoryAnswer);

/**
 * Where a run fetches the repository its step's resource `resource` is bound to: the address its git-host connector's
 * `repositories.get` answers, asked as the run, so the organization's server checks the run and its step again. 6.8.0
 * fetches only a public repository: a private one needs a credential, which a later release asks the connector for.
 */
const publicRemoteOf = (input: {
  readonly maybeResourceCalls: Option.Option<IResourceCalls>;
  readonly taken: TakenStep;
  readonly resource: string;
  readonly affinityBranch: AffinityBranch;
}): Effect.Effect<string, GitWorkspaceError> => {
  const { repo, branch } = input.affinityBranch;
  const refusal = (cause: string) => new GitWorkspaceError({ operation: "repository", repo, branch, cause });
  return Option.match(input.maybeResourceCalls, {
    onNone: () => Effect.fail(refusal("this worker cannot call its organization's resources, so it cannot learn where the repository is")),
    onSome: (calls) =>
      pipe(
        Effect.gen(() => calls.call({ run: input.taken.run, resource: input.resource, module: "repositories", function: "get", args: {} })),
        Effect.mapError((error) => refusal(`the organization did not answer where ${repo} is: ${error.message}`)),
        Effect.flatMap((answer) =>
          Effect.mapError(decodeRepositoryAnswer(answer), () => refusal(`the git-host connector answered something other than a repository for ${repo}`)),
        ),
        Effect.flatMap((answer) => {
          if (answer.status === "missing") return Effect.fail(refusal(`the git-host connector finds no repository ${repo}`));
          if (answer.status === "refused") return Effect.fail(refusal(`the git-host connector refused to read ${repo}: ${answer.reason}`));
          if (answer.resource.visibility === "private") {
            return Effect.fail(
              refusal(
                `${repo} is private, and this release of the platform fetches only public repositories into git mirrors; reading a private one needs a scoped credential, which comes later`,
              ),
            );
          }
          return Effect.succeed(answer.resource.url);
        }),
      ),
  });
};

/**
 * A run's checkout of `affinityBranch`. A step whose machine keeps git mirrors (`gitMirrors`) reaches only a repository
 * bound to one of the git-host repository resources it lists, whatever the task names, and fetches it from where that
 * resource's connector says it is. Any other step's checkout comes from the workspace's own `resolveRemoteUrl` (5.7.0).
 */
export const gitCheckoutOf = (input: {
  readonly workspace: GitMirrorWorkspace;
  readonly affinityBranch: AffinityBranch;
  readonly taken: TakenStep;
  readonly graph: Pick<WorkflowGraph, "resources">;
  readonly graphStep: GraphStep;
  readonly maybeResourceCalls: Option.Option<IResourceCalls>;
}): Effect.Effect<GitWorkspaceCheckout, GitWorkspaceError, Scope.Scope> => {
  const { workspace, affinityBranch, taken, graphStep } = input;
  const keepsMirrors = Option.exists(Option.fromUndefinedOr(graphStep.machine), (machine) => Option.isSome(Option.fromUndefinedOr(machine.gitMirrors)));
  if (!keepsMirrors) return workspace.acquireCheckout({ taskId: taken.task.id, affinityBranch });
  return Effect.gen(function* () {
    const found = findGitMirrorRepository({
      graph: input.graph,
      step: graphStep,
      affinityBranch,
      bindings: Option.getOrElse(taken.maybeResources, () => ({})),
    });
    if (Result.isFailure(found)) {
      return yield* Effect.fail(
        new GitWorkspaceError({ operation: "repository", repo: affinityBranch.repo, branch: affinityBranch.branch, cause: found.failure }),
      );
    }
    const remoteUrl = yield* publicRemoteOf({ maybeResourceCalls: input.maybeResourceCalls, taken, resource: found.success, affinityBranch });
    return yield* workspace.acquireCheckoutFrom({ taskId: taken.task.id, affinityBranch, remoteUrl });
  });
};
