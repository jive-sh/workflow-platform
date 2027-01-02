import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RUNNER_GROUP_DEFAULTS,
  bindRunnerGroup,
  bindWorkflowRunnerGroups,
  defineRunnerGroup,
  type CompatibleRunnerGroup,
  type IsExactLiteralImage,
  type RequiredImageOf,
} from "../../src/runner-groups";
import { compileErrorsOf } from "../compile";
import { nth } from "../present";

const RUNNER_GROUPS_SOURCE = join(import.meta.dir, "../../src/runner-groups.ts");

describe("RunnerGroup pure contract and compile-time literal image checking", () => {
  test("src/runner-groups.ts is completely pure and import-free so convex.config.ts never drags runtime step code", () => {
    const source = readFileSync(RUNNER_GROUPS_SOURCE, "utf8");
    const importLines = source.split("\n").filter((line) => /^\s*import\b/.test(line));
    expect(importLines).toEqual([]);
  });

  test("defineRunnerGroup, bindRunnerGroup, and bindWorkflowRunnerGroups preserve literal types and validate runtime invariants", () => {
    const gpuGroup = defineRunnerGroup({
      ...RUNNER_GROUP_DEFAULTS,
      name: "gpu-runners",
      compute: "digitalocean",
      image: "ghcr.io/jive-sh/gpu-worker:2.0" as const,
      resources: { cpus: 4, memoryGib: 16, maxConcurrency: 2 },
      mounts: [{ resource: "mirrors", path: "/mnt/mirrors", readOnly: false }],
      network: { kind: "internet" },
    });
    const cpuGroup = defineRunnerGroup({
      ...RUNNER_GROUP_DEFAULTS,
      name: "cpu-runners",
      compute: "local-docker",
      image: "ghcr.io/jive-sh/cpu-worker:1.0" as const,
    });

    const single = bindRunnerGroup({
      workflow: "review",
      step: "evaluate",
      stepImage: "ghcr.io/jive-sh/gpu-worker:2.0" as const,
      runnerGroup: gpuGroup,
    });
    expect(single).toEqual({
      workflow: "review",
      step: "evaluate",
      runnerGroup: "gpu-runners",
      compute: "digitalocean",
      image: "ghcr.io/jive-sh/gpu-worker:2.0",
    });

    const steps = {
      compile: { image: "ghcr.io/jive-sh/cpu-worker:1.0" as const },
      evaluate: { image: "ghcr.io/jive-sh/gpu-worker:2.0" as const },
    } as const;
    const bound = bindWorkflowRunnerGroups({
      workflow: "review",
      steps,
      bindings: {
        compile: cpuGroup,
        evaluate: gpuGroup,
      },
    });
    expect(bound).toEqual([
      {
        workflow: "review",
        step: "compile",
        runnerGroup: "cpu-runners",
        compute: "local-docker",
        image: "ghcr.io/jive-sh/cpu-worker:1.0",
      },
      {
        workflow: "review",
        step: "evaluate",
        runnerGroup: "gpu-runners",
        compute: "digitalocean",
        image: "ghcr.io/jive-sh/gpu-worker:2.0",
      },
    ]);

    // Compile-time type helper sanity checks.
    const exactMatch: IsExactLiteralImage<typeof gpuGroup.image, "ghcr.io/jive-sh/gpu-worker:2.0"> = true;
    const exactMismatch: IsExactLiteralImage<typeof cpuGroup.image, "ghcr.io/jive-sh/gpu-worker:2.0"> = false;
    const widenedRejected: IsExactLiteralImage<string, "ghcr.io/jive-sh/gpu-worker:2.0"> = false;
    const extracted: RequiredImageOf<typeof gpuGroup> = "ghcr.io/jive-sh/gpu-worker:2.0";
    const compatible: CompatibleRunnerGroup<"ghcr.io/jive-sh/gpu-worker:2.0", typeof gpuGroup> = gpuGroup;
    expect([exactMatch, exactMismatch, widenedRejected, extracted, compatible.name]).toEqual([
      true,
      false,
      false,
      "ghcr.io/jive-sh/gpu-worker:2.0",
      "gpu-runners",
    ]);

    expect(() =>
      defineRunnerGroup({
        ...RUNNER_GROUP_DEFAULTS,
        name: " ",
        compute: "do",
        image: "ghcr.io/jive-sh/a:1" as const,
      }),
    ).toThrow(TypeError);
    expect(() =>
      defineRunnerGroup({
        ...RUNNER_GROUP_DEFAULTS,
        name: "bad-concurrency",
        compute: "do",
        image: "ghcr.io/jive-sh/a:1" as const,
        resources: { cpus: 1, memoryGib: 1, maxConcurrency: 0 },
      }),
    ).toThrow(RangeError);
  });

  test("rejects mismatched literal images and widened string images at TypeScript compile time", () => {
    const preamble = `
import {
  RUNNER_GROUP_DEFAULTS,
  bindRunnerGroup,
  bindWorkflowRunnerGroups,
  defineRunnerGroup,
} from "./runner-groups";

const gpuGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "gpu-runners",
  compute: "digitalocean",
  image: "ghcr.io/jive-sh/gpu-worker:2.0" as const,
});
const cpuGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "cpu-runners",
  compute: "local-docker",
  image: "ghcr.io/jive-sh/cpu-worker:1.0" as const,
});
const widenedImage: string = "ghcr.io/jive-sh/gpu-worker:2.0";
const widenedGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "widened-runners",
  compute: "digitalocean",
  image: widenedImage,
});
const reviewSteps = {
  compile: { image: "ghcr.io/jive-sh/cpu-worker:1.0" as const },
  evaluate: { image: "ghcr.io/jive-sh/gpu-worker:2.0" as const },
} as const;
`;

    const result = compileErrorsOf({
      folder: "src",
      preamble,
      snippets: [
        // 0: valid exact literal image match (single)
        {
          code: [
            `return bindRunnerGroup({`,
            `  workflow: "review", step: "evaluate",`,
            `  stepImage: "ghcr.io/jive-sh/gpu-worker:2.0" as const, runnerGroup: gpuGroup,`,
            `});`,
          ].join("\n"),
        },
        // 1: valid exact literal image match (workflow map)
        {
          code: `return bindWorkflowRunnerGroups({ workflow: "review", steps: reviewSteps, bindings: { compile: cpuGroup, evaluate: gpuGroup } });`,
        },
        // 2: INVALID literal image mismatch on bindRunnerGroup
        {
          code: [
            `return bindRunnerGroup({`,
            `  workflow: "review", step: "evaluate",`,
            `  stepImage: "ghcr.io/jive-sh/gpu-worker:2.0" as const, runnerGroup: cpuGroup,`,
            `});`,
          ].join("\n"),
        },
        // 3: INVALID literal image mismatch on bindWorkflowRunnerGroups
        {
          code: `return bindWorkflowRunnerGroups({ workflow: "review", steps: reviewSteps, bindings: { compile: gpuGroup, evaluate: gpuGroup } });`,
        },
        // 4: INVALID widened non-literal string on runner group
        {
          code: [
            `return bindRunnerGroup({`,
            `  workflow: "review", step: "evaluate",`,
            `  stepImage: "ghcr.io/jive-sh/gpu-worker:2.0" as const, runnerGroup: widenedGroup,`,
            `});`,
          ].join("\n"),
        },
        // 5: INVALID widened non-literal string on stepImage
        {
          code: `return bindRunnerGroup({ workflow: "review", step: "evaluate", stepImage: widenedImage, runnerGroup: gpuGroup });`,
        },
      ],
    });

    expect(result.ofPreamble).toEqual([]);
    expect(nth(result.ofSnippets, 0)).toEqual([]);
    expect(nth(result.ofSnippets, 1)).toEqual([]);
    expect(nth(result.ofSnippets, 2).join("\n")).toContain("__runnerGroupImageMismatch");
    expect(nth(result.ofSnippets, 3).join("\n")).toContain("__runnerGroupImageMismatch");
    expect(nth(result.ofSnippets, 4).join("\n")).toContain("__runnerGroupImageMismatch");
    expect(nth(result.ofSnippets, 5).join("\n")).toContain("__runnerGroupImageMismatch");
  });
});
