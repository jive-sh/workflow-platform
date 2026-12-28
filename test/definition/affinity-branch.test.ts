import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Schema } from "effect";
import { api } from "../../component/_generated/api";
import schema from "../../component/schema";
import {
  affinityBranchProblems,
  formatAffinityKey,
  isValidAffinityBranch,
  MAX_AFFINITY_KEY_LEN,
  MAX_WARM_KEYS,
  parseAffinityKey,
  problemsOf,
  removeWarmKeys,
  resolveAffinityBranch,
  TaskSchema,
  touchWarmKey,
  toWorkpoolTaskSpec,
  versionOf,
  Workflow,
  WORKPOOL_TASK_SPEC_DEFAULTS,
  type AffinityBranch,
} from "../../src/index";
import { modules as componentModules } from "../component/modules";

const makeComponentTest = () => convexTest(schema, componentModules);

const itemTask = TaskSchema.make({ fields: Schema.Struct({ item: Schema.String }) });

describe("AffinityBranch validation, formatting, and workpool mapping", () => {
  test.each<{ readonly name: string; readonly branch: AffinityBranch; readonly key: string }>([
    {
      name: "standard org/repo and main",
      branch: { repo: "open-empires/aoe2-in-browser", branch: "main" },
      key: "open-empires/aoe2-in-browser#main",
    },
    {
      name: "nested branch slash",
      branch: { repo: "jive-sh/workflow-platform", branch: "feat/affinity-branch" },
      key: "jive-sh/workflow-platform#feat/affinity-branch",
    },
    {
      name: "dotted repo and release tag-like branch",
      branch: { repo: "jive.sh/app", branch: "release/v2.1_rc-1" },
      key: "jive.sh/app#release/v2.1_rc-1",
    },
  ])("formats and round-trip parses $name", ({ branch, key }) => {
    expect(affinityBranchProblems(branch)).toEqual([]);
    expect(isValidAffinityBranch(branch)).toBe(true);
    expect(formatAffinityKey(branch)).toBe(key);
    expect(parseAffinityKey(key)).toEqual(Option.some(branch));
  });

  test.each<{ readonly name: string; readonly branch: AffinityBranch }>([
    { name: "empty repo", branch: { repo: "", branch: "main" } },
    { name: "empty branch", branch: { repo: "jive-sh/jive", branch: "" } },
    { name: "path traversal in repo", branch: { repo: "jive-sh/../etc", branch: "main" } },
    { name: "leading dash in repo (git option injection)", branch: { repo: "-u/repo", branch: "main" } },
    { name: "leading dash in branch (git option injection)", branch: { repo: "jive-sh/jive", branch: "--upload-pack=evil" } },
    { name: "hash in repo", branch: { repo: "jive-sh/ji#ve", branch: "main" } },
    { name: "hash in branch", branch: { repo: "jive-sh/jive", branch: "feat#1" } },
    { name: "dot-dot in branch", branch: { repo: "jive-sh/jive", branch: "a..b" } },
    { name: "lock suffix in branch", branch: { repo: "jive-sh/jive", branch: "main.lock" } },
    { name: "whitespace in branch", branch: { repo: "jive-sh/jive", branch: "main branch" } },
    { name: "exceeds MAX_AFFINITY_KEY_LEN", branch: { repo: "jive-sh/jive", branch: "a".repeat(MAX_AFFINITY_KEY_LEN) } },
  ])("refuses $name", ({ branch }) => {
    expect(affinityBranchProblems(branch).length).toBeGreaterThan(0);
    expect(isValidAffinityBranch(branch)).toBe(false);
    expect(() => formatAffinityKey(branch)).toThrow(/Invalid affinityBranch/);
  });

  test("parseAffinityKey returns none for malformed keys", () => {
    expect(parseAffinityKey("")).toEqual(Option.none());
    expect(parseAffinityKey("no-separator")).toEqual(Option.none());
    expect(parseAffinityKey("a#b#c")).toEqual(Option.none());
    expect(parseAffinityKey("#main")).toEqual(Option.none());
    expect(parseAffinityKey("org/repo#")).toEqual(Option.none());
    expect(parseAffinityKey("../escape#main")).toEqual(Option.none());
  });

  test("resolveAffinityBranch prefers task-level override over step default", () => {
    const stepBranch: AffinityBranch = { repo: "jive-sh/workflow-platform", branch: "main" };
    const taskBranch: AffinityBranch = { repo: "open-empires/aoe2-in-browser", branch: "decomp" };
    expect(resolveAffinityBranch({ maybeTaskAffinityBranch: Option.some(taskBranch), maybeStepAffinityBranch: Option.some(stepBranch) })).toEqual(
      Option.some(taskBranch),
    );
    expect(resolveAffinityBranch({ maybeTaskAffinityBranch: Option.none(), maybeStepAffinityBranch: Option.some(stepBranch) })).toEqual(
      Option.some(stepBranch),
    );
    expect(resolveAffinityBranch({ maybeTaskAffinityBranch: Option.none(), maybeStepAffinityBranch: Option.none() })).toEqual(Option.none());
  });

  test("toWorkpoolTaskSpec maps affinityBranch to plain string affinityKey and omits it when absent", () => {
    const withBranch = toWorkpoolTaskSpec({
      ...WORKPOOL_TASK_SPEC_DEFAULTS,
      pool: "aoe2",
      taskId: "task-1",
      workflow: "aoe2-decomp",
      step: "compile",
      flowId: "flow-1",
      maybeAffinityBranch: Option.some({ repo: "open-empires/aoe2-in-browser", branch: "main" }),
    });
    expect(Option.fromUndefinedOr(withBranch.affinityKey)).toEqual(Option.some("open-empires/aoe2-in-browser#main"));

    const withoutBranch = toWorkpoolTaskSpec({
      ...WORKPOOL_TASK_SPEC_DEFAULTS,
      pool: "aoe2",
      taskId: "task-2",
      workflow: "aoe2-decomp",
      step: "compile",
      flowId: "flow-2",
      maybeAffinityBranch: Option.none(),
    });
    expect("affinityKey" in withoutBranch).toBe(false);
  });

  test("touchWarmKey maintains bounded LRU order and reports membership changes accurately", () => {
    const first = touchWarmKey([], "org/a#main", 2);
    expect(first).toEqual({ keys: ["org/a#main"], evicted: [], membershipChanged: true });

    const repeat = touchWarmKey(first.keys, "org/a#main", 2);
    expect(repeat).toEqual({ keys: ["org/a#main"], evicted: [], membershipChanged: false });

    const second = touchWarmKey(repeat.keys, "org/b#main", 2);
    expect(second).toEqual({ keys: ["org/b#main", "org/a#main"], evicted: [], membershipChanged: true });

    // Touching an existing key promotes it without changing set membership.
    const promoted = touchWarmKey(second.keys, "org/a#main", 2);
    expect(promoted).toEqual({ keys: ["org/a#main", "org/b#main"], evicted: [], membershipChanged: false });

    // Adding a third key evicts the LRU tail ("org/b#main").
    const evicted = touchWarmKey(promoted.keys, "org/c#main", 2);
    expect(evicted).toEqual({ keys: ["org/c#main", "org/a#main"], evicted: ["org/b#main"], membershipChanged: true });

    // Cap never exceeds MAX_WARM_KEYS.
    let keys: ReadonlyArray<string> = [];
    for (let i = 0; i < MAX_WARM_KEYS + 5; i += 1) {
      keys = touchWarmKey(keys, `org/repo-${i}#main`).keys;
    }
    expect(keys.length).toBe(MAX_WARM_KEYS);

    const removed = removeWarmKeys(["org/a#main", "org/a#dev", "org/b#main"], (key) => key.startsWith("org/a#"));
    expect(removed).toEqual({ keys: ["org/b#main"], removed: ["org/a#main", "org/a#dev"], membershipChanged: true });
  });
});

describe("Workflow graph and Convex component affinityBranch contract", () => {
  const makeWorkflow = (maybeAffinityBranch: Option.Option<AffinityBranch>) =>
    Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "affinity-demo",
      task: itemTask,
      endStates: ["done"],
      budgets: { agents: 1, cpu: 2 },
      events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: (step) => ({
        work: step.code({
          ...Workflow.STEP_DEFAULTS,
          maybeAffinityBranch,
          endStates: ["done"],
          *run() {
            return Workflow.outcome("done");
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
      ],
    });

  test("omits affinityBranch from GraphStep when unset so existing workflow graph hashes stay unchanged", () => {
    const plain = makeWorkflow(Option.none());
    expect(problemsOf(plain.graph)).toEqual([]);
    const plainStep = Option.getOrThrow(Arr.head(plain.graph.steps));
    expect("affinityBranch" in plainStep).toBe(false);

    const withBranch = makeWorkflow(Option.some({ repo: "open-empires/aoe2-in-browser", branch: "main" }));
    expect(problemsOf(withBranch.graph)).toEqual([]);
    const branchStep = Option.getOrThrow(Arr.head(withBranch.graph.steps));
    expect(Option.fromUndefinedOr(branchStep.affinityBranch)).toEqual(Option.some({ repo: "open-empires/aoe2-in-browser", branch: "main" }));
    expect(versionOf(withBranch.graph)).not.toBe(versionOf(plain.graph));

    const invalid = makeWorkflow(Option.some({ repo: "../escape", branch: "main" }));
    expect(problemsOf(invalid.graph).some((problem) => problem.includes("affinityBranch"))).toBe(true);
  });

  test("component persists task affinityBranch, prefers task override over step default on take, and rejects invalid branches", async () => {
    const t = makeComponentTest();
    const stepBranch: AffinityBranch = { repo: "jive-sh/workflow-platform", branch: "main" };
    const taskBranch: AffinityBranch = { repo: "open-empires/aoe2-in-browser", branch: "decomp" };
    const definition = makeWorkflow(Option.some(stepBranch));

    await t.mutation(api.workflows.register, { graph: definition.graph });

    // Task 1 omits task-level affinityBranch -> inherits step's static affinityBranch on take.
    const t1 = await t.mutation(api.tasks.create, { workflow: definition.name, fields: { item: "inherit" } });
    const maybeGot1 = Option.fromNullOr(await t.query(api.tasks.get, { task: t1 }));
    expect(Option.flatMap(maybeGot1, (row) => Option.fromUndefinedOr(row.affinityBranch))).toEqual(Option.none());

    const maybeTaken1 = Option.fromNullOr(
      await t.mutation(api.worker.take, {
        worker: "worker-1",
        steps: [{ workflow: definition.name, step: "work" }],
        leaseMs: 60_000,
      }),
    );
    expect(Option.flatMap(maybeTaken1, (row) => Option.fromUndefinedOr(row.affinityBranch))).toEqual(Option.some(stepBranch));

    // Task 2 specifies task-level affinityBranch -> persisted on task and overrides step default on take.
    const t2 = await t.mutation(api.tasks.create, {
      workflow: definition.name,
      fields: { item: "override" },
      affinityBranch: taskBranch,
    });
    const maybeGot2 = Option.fromNullOr(await t.query(api.tasks.get, { task: t2 }));
    expect(Option.flatMap(maybeGot2, (row) => Option.fromUndefinedOr(row.affinityBranch))).toEqual(Option.some(taskBranch));

    const maybeTaken2 = Option.fromNullOr(
      await t.mutation(api.worker.take, {
        worker: "worker-2",
        steps: [{ workflow: definition.name, step: "work" }],
        leaseMs: 60_000,
      }),
    );
    expect(Option.flatMap(maybeTaken2, (row) => Option.fromUndefinedOr(row.affinityBranch))).toEqual(Option.some(taskBranch));

    // Invalid task affinityBranch fails closed at creation time.
    await expect(
      t.mutation(api.tasks.create, {
        workflow: definition.name,
        fields: { item: "bad" },
        affinityBranch: { repo: "jive-sh/jive", branch: "--upload-pack=evil" },
      }),
    ).rejects.toThrow(/InvalidAffinityBranch|invalid affinityBranch/);
  });
});
