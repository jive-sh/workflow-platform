import { v, type Infer } from "convex/values";
import { Option, Schema } from "effect";

/** Maximum character length of a formatted workpool soft affinity key (`<repo>#<branch>`). */
export const MAX_AFFINITY_KEY_LEN = 128;

/** Maximum unique warm affinity keys a worker advertises to a workpool. */
export const MAX_WARM_KEYS = 32;

/** Allowed ASCII character set and length for soft affinity keys in `jive-resource-provider-workpool`. */
export const AFFINITY_KEY_PATTERN = /^[A-Za-z0-9._:/#-]{1,128}$/;

/** Safe path segment for a logical git repository identifier (e.g. `open-empires/aoe2-in-browser`). */
const REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Safe branch path segment (disallows leading `-`, `..`, `.lock`, whitespace, and git ref metacharacters). */
const BRANCH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Git repository and branch affinity declared on a workflow step or task.
 *
 * Mapped deterministically to a generic workpool soft `affinityKey` (`<repo>#<branch>`) so workers holding a warm
 * bare mirror volume for that repository and branch are preferred while keeping `workpool` git-agnostic.
 */
export interface AffinityBranch {
  /** Logical repository identifier (for example, `"open-empires/aoe2-in-browser"`). */
  readonly repo: string;
  /** Target branch name (for example, `"main"` or `"release/v2"`). */
  readonly branch: string;
}

export const affinityBranchValidator = v.object({
  repo: v.string(),
  branch: v.string(),
});

export const AffinityBranchSchema = Schema.Struct({
  repo: Schema.String,
  branch: Schema.String,
});

/** Validates an `AffinityBranch` for path safety, git ref safety, and workpool `affinityKey` length/charset limits. */
export const affinityBranchProblems = (affinityBranch: AffinityBranch): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const { repo, branch } = affinityBranch;

  if (repo.length === 0 || repo.trim() !== repo) {
    problems.push("repo must be a non-empty string without leading or trailing whitespace");
  } else if (repo.startsWith("-") || repo.includes("#") || repo.includes("\\") || repo.includes("..")) {
    problems.push(`repo "${repo}" contains disallowed characters or path traversal`);
  } else {
    const segments = repo.split("/");
    if (segments.some((segment) => !REPO_SEGMENT.test(segment) || segment === "." || segment === "..")) {
      problems.push(`repo "${repo}" must consist of slash-separated ASCII path segments without leading dots or dashes`);
    }
  }

  if (branch.length === 0 || branch.trim() !== branch) {
    problems.push("branch must be a non-empty string without leading or trailing whitespace");
  } else if (
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.includes("#") ||
    branch.includes("\\")
  ) {
    problems.push(`branch "${branch}" is not a safe git branch name`);
  } else {
    const segments = branch.split("/");
    if (segments.some((segment) => !BRANCH_SEGMENT.test(segment) || segment.startsWith(".") || segment.endsWith(".lock"))) {
      problems.push(`branch "${branch}" must consist of slash-separated git branch segments matching [A-Za-z0-9._-]+`);
    }
  }

  if (problems.length === 0) {
    const formatted = `${repo}#${branch}`;
    if (!AFFINITY_KEY_PATTERN.test(formatted)) {
      problems.push(`formatted affinityKey "${formatted}" must match [A-Za-z0-9._:/#-]{1,${MAX_AFFINITY_KEY_LEN}}`);
    }
  }

  return problems;
};

/** Whether an `AffinityBranch` passes every path, git ref, and affinityKey constraint. */
export const isValidAffinityBranch = (affinityBranch: AffinityBranch): boolean => affinityBranchProblems(affinityBranch).length === 0;

/**
 * Formats an `AffinityBranch` into the deterministic workpool soft `affinityKey` (`<repo>#<branch>`).
 * Fails closed with an Error if `repo` or `branch` violates validation constraints.
 */
export const formatAffinityKey = (affinityBranch: AffinityBranch): string => {
  const problems = affinityBranchProblems(affinityBranch);
  if (problems.length > 0) {
    throw new Error(`Invalid affinityBranch: ${problems.join("; ")}`);
  }
  return `${affinityBranch.repo}#${affinityBranch.branch}`;
};

/** Parses a `<repo>#<branch>` workpool `affinityKey` back into a validated `AffinityBranch`. */
export const parseAffinityKey = (affinityKey: string): Option.Option<AffinityBranch> => {
  const hashIndex = affinityKey.indexOf("#");
  if (hashIndex <= 0 || hashIndex !== affinityKey.lastIndexOf("#") || hashIndex >= affinityKey.length - 1) {
    return Option.none();
  }
  const candidate: AffinityBranch = {
    repo: affinityKey.slice(0, hashIndex),
    branch: affinityKey.slice(hashIndex + 1),
  };
  return isValidAffinityBranch(candidate) ? Option.some(candidate) : Option.none();
};

/** Effective `affinityBranch` for a step run: task-level override if present, otherwise the step's static declaration. */
export const resolveAffinityBranch = (input: {
  readonly maybeTaskAffinityBranch: Option.Option<AffinityBranch>;
  readonly maybeStepAffinityBranch: Option.Option<AffinityBranch>;
}): Option.Option<AffinityBranch> => Option.orElse(input.maybeTaskAffinityBranch, () => input.maybeStepAffinityBranch);

/** Convex wire validator for a workpool task dispatch spec compatible with `jive-resource-provider-workpool`'s `taskSpec`. */
export const workpoolTaskDispatchSpecValidator = v.object({
  pool: v.string(),
  taskId: v.string(),
  workflow: v.string(),
  step: v.string(),
  flowId: v.string(),
  payload: v.optional(v.string()),
  affinityKey: v.optional(v.string()),
  priority: v.optional(v.number()),
  maxAttempts: v.optional(v.number()),
  claimTimeoutMs: v.optional(v.number()),
  leaseMs: v.optional(v.number()),
});

/** A workpool task dispatch spec compatible with `jive-resource-provider-workpool`'s `taskSpec`. */
export type WorkpoolTaskDispatchSpec = Infer<typeof workpoolTaskDispatchSpecValidator>;

/** Default optional fields for `toWorkpoolTaskSpec`. */
export const WORKPOOL_TASK_SPEC_DEFAULTS = {
  maybePayload: Option.none<string>(),
  maybePriority: Option.none<number>(),
  maybeMaxAttempts: Option.none<number>(),
  maybeClaimTimeoutMs: Option.none<number>(),
  maybeLeaseMs: Option.none<number>(),
} as const;

/**
 * Builds a `workpool.task` enqueue spec for a workflow task/step, deterministically mapping `maybeAffinityBranch`
 * to `affinityKey: "<repo>#<branch>"` when present and omitting `affinityKey` when absent.
 */
export const toWorkpoolTaskSpec = (input: {
  readonly pool: string;
  readonly taskId: string;
  readonly workflow: string;
  readonly step: string;
  readonly flowId: string;
  readonly maybePayload: Option.Option<string>;
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  readonly maybePriority: Option.Option<number>;
  readonly maybeMaxAttempts: Option.Option<number>;
  readonly maybeClaimTimeoutMs: Option.Option<number>;
  readonly maybeLeaseMs: Option.Option<number>;
}): WorkpoolTaskDispatchSpec => {
  const maybeAffinityKey = Option.map(input.maybeAffinityBranch, formatAffinityKey);
  return {
    pool: input.pool,
    taskId: input.taskId,
    workflow: input.workflow,
    step: input.step,
    flowId: input.flowId,
    ...Option.match(input.maybePayload, { onNone: () => ({}), onSome: (payload) => ({ payload }) }),
    ...Option.match(maybeAffinityKey, { onNone: () => ({}), onSome: (affinityKey) => ({ affinityKey }) }),
    ...Option.match(input.maybePriority, { onNone: () => ({}), onSome: (priority) => ({ priority }) }),
    ...Option.match(input.maybeMaxAttempts, { onNone: () => ({}), onSome: (maxAttempts) => ({ maxAttempts }) }),
    ...Option.match(input.maybeClaimTimeoutMs, { onNone: () => ({}), onSome: (claimTimeoutMs) => ({ claimTimeoutMs }) }),
    ...Option.match(input.maybeLeaseMs, { onNone: () => ({}), onSome: (leaseMs) => ({ leaseMs }) }),
  };
};

/**
 * Updates a bounded most-recently-used list of warm affinity keys (capped at `maxKeys`, default `MAX_WARM_KEYS` = 32),
 * moving `key` to the front and evicting the least-recently-used tail if over capacity.
 */
export const touchWarmKey = (
  current: ReadonlyArray<string>,
  key: string,
  maxKeys: number = MAX_WARM_KEYS,
): { readonly keys: ReadonlyArray<string>; readonly evicted: ReadonlyArray<string>; readonly membershipChanged: boolean } => {
  const cap = Math.max(1, Math.min(MAX_WARM_KEYS, Math.floor(maxKeys)));
  const alreadyPresent = current.includes(key);
  const nextAll = [key, ...current.filter((existing) => existing !== key)];
  const keys = nextAll.slice(0, cap);
  const evicted = nextAll.slice(cap);
  const membershipChanged = !alreadyPresent || evicted.length > 0;
  return { keys, evicted, membershipChanged };
};

/** Removes any warm keys matching `predicate` (for example, after evicting or resetting a repository mirror). */
export const removeWarmKeys = (
  current: ReadonlyArray<string>,
  predicate: (key: string) => boolean,
): { readonly keys: ReadonlyArray<string>; readonly removed: ReadonlyArray<string>; readonly membershipChanged: boolean } => {
  const keys: Array<string> = [];
  const removed: Array<string> = [];
  for (const key of current) {
    if (predicate(key)) removed.push(key);
    else keys.push(key);
  }
  return { keys, removed, membershipChanged: removed.length > 0 };
};

export type AffinityBranchWire = Infer<typeof affinityBranchValidator>;
