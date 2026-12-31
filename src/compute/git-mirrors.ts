import { Array as Arr, Option, Record, Result } from "effect";
import type { AffinityBranch } from "../affinity-branch";
import type { BoundResource, GraphStep, WorkflowGraph } from "../graph";
import { allows, declaredResource, resourcesOf } from "../graph-reads";
import type { MachineSpec } from "./machine";

/** The resource a step's git mirrors are fetched from: a git-host repository its step may read. */
export const GIT_MIRROR_REPOSITORY = { provider: "git-host", type: "repository", permission: "read" } as const;

/** The mount of a step's machine that holds its bare git mirrors (`gitMirrors`): where it is and whether it is read-only. */
export interface GitMirrorMount {
  readonly filesystem: string;
  readonly path: string;
  readonly readOnly: boolean;
}

/** The mount a machine names in `gitMirrors`; none for a machine that names none, or names a filesystem it does not mount. Pure. */
export const gitMirrorMountOf = (machine: Pick<MachineSpec, "filesystems" | "gitMirrors">): Option.Option<GitMirrorMount> =>
  Option.flatMap(Option.fromUndefinedOr(machine.gitMirrors), (filesystem) =>
    Option.map(
      Arr.findFirst(machine.filesystems, (mount) => mount.filesystem === filesystem),
      (mount) => ({ filesystem, path: mount.path, readOnly: Option.getOrElse(Option.fromUndefinedOr(mount.readOnly), () => false) }),
    ),
  );

/** The git-host repository resources a step lists with `read`, by name. Pure. */
export const gitMirrorRepositoriesOf = (graph: Pick<WorkflowGraph, "resources">, step: GraphStep): ReadonlyArray<string> =>
  resourcesOf(step).filter((name) => Option.exists(declaredResource(graph, name), (declared) => allows(declared, GIT_MIRROR_REPOSITORY)));

/**
 * For a step whose machine keeps git mirrors: the repository resource of the step that the run's `affinityBranch` names,
 * or why the run may not fetch it. A run may fetch only a repository the organization bound to one of the repository
 * resources its step lists, whatever a task's `affinityBranch` names. git-host ids ignore case. The organization's server
 * checks this when it hands the task out, and the worker again before it fetches. Pure.
 */
export const findGitMirrorRepository = (input: {
  readonly graph: Pick<WorkflowGraph, "resources">;
  readonly step: GraphStep;
  readonly affinityBranch: AffinityBranch;
  readonly bindings: Readonly<Record<string, BoundResource>>;
}): Result.Result<string, string> => {
  const listed = gitMirrorRepositoriesOf(input.graph, input.step);
  const repo = input.affinityBranch.repo.toLowerCase();
  const maybeResource = Arr.findFirst(listed, (name) => Option.exists(Record.get(input.bindings, name), (binding) => binding.instance.toLowerCase() === repo));
  return Option.match(maybeResource, {
    onSome: Result.succeed,
    onNone: () =>
      Result.fail(
        listed.length === 0
          ? `step ${input.step.id} keeps git mirrors but lists no git-host repository resource with read permission, so it may fetch no repository`
          : `step ${input.step.id} may fetch only a repository bound to ${listed.join(", ")}; ${input.affinityBranch.repo} is bound to none of them`,
      ),
  });
};

/**
 * Why a run that was handed out may not fetch its repository, for a step whose machine keeps git mirrors and a run with
 * an `affinityBranch`; none otherwise. Pure.
 */
export const gitMirrorRefusalOf = (input: {
  readonly graph: Pick<WorkflowGraph, "resources">;
  readonly step: GraphStep;
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  readonly bindings: Readonly<Record<string, BoundResource>>;
}): Option.Option<string> => {
  const keepsMirrors = Option.exists(Option.fromUndefinedOr(input.step.machine), (machine) => Option.isSome(Option.fromUndefinedOr(machine.gitMirrors)));
  if (!keepsMirrors) return Option.none();
  return Option.flatMap(input.maybeAffinityBranch, (affinityBranch) =>
    Result.match(findGitMirrorRepository({ graph: input.graph, step: input.step, affinityBranch, bindings: input.bindings }), {
      onSuccess: () => Option.none(),
      onFailure: Option.some,
    }),
  );
};
