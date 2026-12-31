import { describe, expect, test } from "bun:test";
import { Array as Arr, Option, Result, Schema } from "effect";
import { boundMachines, type Requirement } from "../../../src/compute/bindings";
import { findGitMirrorRepository, gitMirrorMountOf, gitMirrorRefusalOf } from "../../../src/compute/git-mirrors";
import type { MachineSpec } from "../../../src/compute/machine";
import { type GraphStep, problemsOf } from "../../../src/graph";
import * as TaskSchema from "../../../src/definition/task-schema";
import * as Workflow from "../../../src/definition/workflow";

const plainMachine: MachineSpec = {
  image: "registry.example.org/repo-tools:1",
  command: ["bun", "run-worker.ts"],
  module: "mirrors-check/workflows",
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [{ filesystem: "mirrors", path: "/mnt/mirrors" }],
};

/** A workflow with one step on a machine that mounts `mirrors`, listing the resources `listed`. */
const mirrorsCheck = (input: { readonly machine: MachineSpec; readonly listed: ReadonlyArray<string> }) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "mirrors-check",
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
        maybeMachine: Option.some(input.machine),
        access: { ...Workflow.NO_ACCESS, resources: [...input.listed] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "build" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "build", endState: "done" }, to: { end: "done" } },
    ],
  });

const ALL = ["machines", "mirrors", "source"];
const stepOf = (graph: { readonly steps: ReadonlyArray<GraphStep> }): GraphStep => Option.getOrThrow(Arr.head(graph.steps));
const bound = (instance: string) => ({ connection: "github:g1", provider: "git-host", type: "repository", instance });
const BRANCH = { repo: "acme/app", branch: "main" };

describe("gitMirrors on a step's machine", () => {
  test("is left out of the graph of a machine that doesn't set it, so existing workflows keep their graph and version", () => {
    const graph = mirrorsCheck({ machine: plainMachine, listed: ALL }).graph;
    expect(Object.keys(Option.getOrThrow(Option.fromUndefinedOr(stepOf(graph).machine)))).not.toContain("gitMirrors");
    expect(problemsOf(graph)).toEqual([]);
  });

  test("is written into the graph and accepted when it names a mount and the step reads a repository", () => {
    const graph = mirrorsCheck({ machine: { ...plainMachine, gitMirrors: "mirrors" }, listed: ALL }).graph;
    expect(Option.flatMap(Option.fromUndefinedOr(stepOf(graph).machine), (machine) => Option.fromUndefinedOr(machine.gitMirrors))).toEqual(
      Option.some("mirrors"),
    );
    expect(problemsOf(graph)).toEqual([]);
  });

  test("is refused when it names a filesystem the machine doesn't mount", () => {
    const graph = mirrorsCheck({ machine: { ...plainMachine, gitMirrors: "elsewhere" }, listed: ALL }).graph;
    expect(problemsOf(graph)).toContain("step build keeps its git mirrors on elsewhere, which its machine does not mount");
  });

  test("is refused on a step that lists no git-host repository it may read", () => {
    const graph = mirrorsCheck({ machine: { ...plainMachine, gitMirrors: "mirrors" }, listed: ["machines", "mirrors"] }).graph;
    expect(problemsOf(graph)).toContain("step build keeps git mirrors, so it needs read access to a git-host repository resource");
  });

  test.each([
    { name: "read-write, by default", readOnly: Option.none<boolean>(), expected: false },
    { name: "read-only", readOnly: Option.some(true), expected: true },
  ])("names its mount's path and whether it is $name", ({ readOnly, expected }) => {
    const filesystems = [{ filesystem: "mirrors", path: "/mnt/mirrors", ...(Option.isSome(readOnly) ? { readOnly: readOnly.value } : {}) }];
    expect(gitMirrorMountOf({ filesystems, gitMirrors: "mirrors" })).toEqual(Option.some({ filesystem: "mirrors", path: "/mnt/mirrors", readOnly: expected }));
    expect(gitMirrorMountOf({ filesystems })).toEqual(Option.none());
  });

  test("never reaches the connector: the launcher leaves it out of the machine it asks for", async () => {
    const definition = mirrorsCheck({ machine: { ...plainMachine, gitMirrors: "mirrors" }, listed: ALL });
    const requirements: ReadonlyArray<Requirement> = [
      { name: "machines", status: "bound", binding: { connection: "compute:c1", provider: "compute", type: "worker", instance: "pool" } },
      {
        name: "mirrors",
        status: "bound",
        binding: { connection: "compute:c1", provider: "compute", type: "filesystem", instance: "pool/mirrors", immutableId: "share-mirrors" },
      },
      { name: "source", status: "bound", binding: bound("acme/app") },
    ];
    const { byStep } = await boundMachines({
      definition,
      maybeRegistered: Option.some({ graph: definition.graph }),
      requirements,
      mount: "compute",
      maybeScopedPool: Option.none(),
      holdAgents: false,
      maybeModelAvailable: Option.none(),
      maybeModelChoiceAvailable: Option.none(),
    });
    const { machine, mounts } = Option.getOrThrow(Option.fromUndefinedOr(byStep.get("build")));
    expect(Object.keys(machine)).not.toContain("gitMirrors");
    expect(machine.filesystems).toEqual([{ filesystem: "pool/mirrors", path: "/mnt/mirrors" }]);
    expect(mounts).toEqual([{ filesystem: "pool/mirrors", path: "/mnt/mirrors", immutableId: "share-mirrors" }]);
  });
});

describe("the repository a run of a step that keeps git mirrors may fetch", () => {
  const graph = mirrorsCheck({ machine: { ...plainMachine, gitMirrors: "mirrors" }, listed: ALL }).graph;
  const step = stepOf(graph);

  test.each([
    { name: "named as bound", repo: "acme/app" },
    { name: "named in another case, as git-host ids ignore case", repo: "ACME/App" },
  ])("is the step's repository resource bound to it, $name", ({ repo }) => {
    expect(findGitMirrorRepository({ graph, step, affinityBranch: { repo, branch: "main" }, bindings: { source: bound("acme/app") } })).toEqual(
      Result.succeed("source"),
    );
  });

  test.each([
    { name: "another repository than the one bound", bindings: { source: bound("acme/app") } },
    { name: "a repository while its resource is unbound", bindings: {} },
  ])("is none for $name, with why", ({ bindings }) => {
    expect(findGitMirrorRepository({ graph, step, affinityBranch: { repo: "acme/other", branch: "main" }, bindings })).toEqual(
      Result.fail("step build may fetch only a repository bound to source; acme/other is bound to none of them"),
    );
  });

  test("is no question for a run with no branch, or a step whose machine keeps no mirrors", () => {
    expect(gitMirrorRefusalOf({ graph, step, maybeAffinityBranch: Option.none(), bindings: {} })).toEqual(Option.none());
    const plainStep = stepOf(mirrorsCheck({ machine: plainMachine, listed: ALL }).graph);
    expect(gitMirrorRefusalOf({ graph, step: plainStep, maybeAffinityBranch: Option.some({ ...BRANCH, repo: "acme/other" }), bindings: {} })).toEqual(
      Option.none(),
    );
  });
});
