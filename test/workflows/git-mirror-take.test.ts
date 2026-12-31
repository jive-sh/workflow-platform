import { describe, expect, test } from "bun:test";
import type { WorkflowGraph } from "../../src";
import { NULL, SERVER, start, type Server } from "./workflow-server";

/**
 * The organization's server hands out a task of a step whose machine keeps git mirrors only when the task's repository is
 * bound to one of the step's git-host repository resources. The worker checks it again, but a changed worker would not, so
 * a refused run fails here, in the same transaction, with why. `review`'s `write` step lists `code`, bound to `acme/app`.
 */
const WRITE = { workflow: "review", step: "write" };

const MIRRORING_MACHINE = {
  image: "registry.example.org/repo-tools:1",
  command: ["bun", "/work/node_modules/@jive-sh/workflow-platform/worker/compute-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" as const },
  filesystems: [{ filesystem: "data", path: "/mnt/mirrors" }],
  gitMirrors: "data",
};

/** `review`'s graph with its `write` step on a machine that keeps git mirrors on `data`, or on one that keeps none. */
const withMachine = (graph: WorkflowGraph, keepsMirrors: boolean): WorkflowGraph => ({
  ...graph,
  steps: graph.steps.map((one) => {
    if (one.id !== "write") return one;
    const { gitMirrors, ...plain } = MIRRORING_MACHINE;
    return { ...one, machine: keepsMirrors ? { ...plain, gitMirrors } : plain };
  }),
});

const serverWith = (input: { readonly keepsMirrors: boolean; readonly repo: string }): Server => ({
  ...SERVER,
  define: (usual) => ({ ...usual, graph: withMachine(usual.graph, input.keepsMirrors) }),
  registered: (usual, graph) => ({ ...usual, graph: withMachine(graph, input.keepsMirrors) }),
  gives: (asked) => ({ ...asked, affinityBranch: { repo: input.repo, branch: "main" } }),
});

const take = async (server: Server) => {
  const started = await start(server);
  const answer = await started.change("take", { worker: "laptop", leaseMs: 1000, steps: [WRITE], modelPriority: true, modelGroups: true, managed: true });
  return { ...started, answer };
};

describe("a task of a step whose machine keeps git mirrors", () => {
  test("is handed out when its repository is bound to one of the step's repository resources, whatever its case", async () => {
    const { answer, asked } = await take(serverWith({ keepsMirrors: true, repo: "ACME/App" }));
    expect(answer).toEqual(expect.objectContaining({ workflow: "review", affinityBranch: { repo: "ACME/App", branch: "main" } }));
    expect(asked("fail")).toEqual([]);
  });

  test("is not handed out when it names a repository no resource of its step is bound to, and its run fails with why", async () => {
    const { answer, asked } = await take(serverWith({ keepsMirrors: true, repo: "acme/other" }));
    expect(answer).toEqual(NULL);
    expect(asked("fail")).toEqual([{ run: "new", error: "step write may fetch only a repository bound to code; acme/other is bound to none of them" }]);
  });
});

describe("a task of a step whose machine keeps no git mirrors", () => {
  test("is handed out as before 6.8.0, whatever repository it names", async () => {
    const { answer, asked } = await take(serverWith({ keepsMirrors: false, repo: "acme/other" }));
    expect(answer).toEqual(expect.objectContaining({ workflow: "review" }));
    expect(asked("fail")).toEqual([]);
  });
});
