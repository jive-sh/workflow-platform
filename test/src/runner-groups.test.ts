import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { machineSpec } from "../../src/compute/machine";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import {
  RUNNER_GROUP_DEFAULTS,
  bindRunnerGroup,
  bindWorkflowRunnerGroups,
  defineRunnerGroup,
  type CompatibleRunnerGroup,
  type IsExactLiteralImage,
  type RequiredImageOf,
  type WorkflowStepImagesOf,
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

  test("Workflow.make preserves literal machine image types and derives WorkflowStepImages for bindWorkflowRunnerGroups", () => {
    const task = TaskSchema.make({ fields: Schema.Struct({ id: Schema.String, digest: Schema.String }) });
    const modelGroups = {
      coding: { kind: "agent", choices: [{ resource: "llm", model: "claude" }] },
      triage: { kind: "decision", choices: [{ resource: "clf", model: "jev" }] },
    } as const;
    const baseMachine = {
      command: ["bun", "run", "worker"],
      cpus: 2,
      memoryGib: 4,
      timeoutSeconds: 300,
      network: { kind: "none" },
      filesystems: [],
    } as const;

    const pipeline = Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "pipeline",
      task,
      endStates: ["done", "skipped"],
      budgets: { agents: 1, cpu: 2 },
      resources: {
        llm: { provider: "agentic", type: "generative-inference" },
        clf: { provider: "classifier", type: "classifier" },
      },
      modelGroups,
      events: {
        arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
        items: { ...Workflow.EVENT_DEFAULTS, kind: "list", key: "id", leftAs: "skipped" },
      },
      steps: (step) => ({
        noMachine: step.code({
          ...Workflow.STEP_DEFAULTS,
          endStates: ["next"],
          run: function* () {
            return Workflow.outcome("next");
          },
        }),
        gate: step.inputsChanged({
          ...Workflow.STEP_DEFAULTS,
          maybeMachine: Workflow.machine({ ...baseMachine, image: "ghcr.io/jive-sh/gate:1.0" }),
          settledBy: ["done"],
          read: function* ({ fields }) {
            return fields.digest;
          },
        }),
        compile: step.code({
          ...Workflow.STEP_DEFAULTS,
          endStates: ["ok"],
          maybeMachine: Option.some({ ...baseMachine, image: "ghcr.io/jive-sh/cpu-worker:1.0" as const }),
          run: function* () {
            return Workflow.outcome("ok");
          },
        }),
        judge: step.decision({
          ...Workflow.STEP_DEFAULTS,
          modelGroup: "triage",
          activity: { ...Workflow.ACTIVITY_DEFAULTS, title: "Judge", description: "Judges", classifiers: [] },
          endStates: ["pass"],
          maybeMachine: Option.some(machineSpec({ ...baseMachine, image: "ghcr.io/jive-sh/eval-worker:1.0" })),
          run: function* () {
            return Workflow.outcome("pass");
          },
        }),
        evaluate: step.agent({
          ...Workflow.STEP_DEFAULTS,
          modelGroup: "coding",
          endStates: ["done"],
          maybeMachine: Workflow.machine({ ...baseMachine, image: "ghcr.io/jive-sh/gpu-worker:2.0" }),
          run: function* () {
            return Workflow.outcome("done");
          },
        }),
        sync: step.syncList({
          ...Workflow.STEP_DEFAULTS,
          list: "items",
          maybeMachine: Workflow.machine({ ...baseMachine, image: "ghcr.io/jive-sh/sync:1.0" }),
          read: function* () {
            return [];
          },
        }),
      }),
      lines: [
        { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "noMachine" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "noMachine", endState: "next" }, to: { step: "gate" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "gate", endState: "unchanged" }, to: { end: "skipped" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "gate", endState: "changed" }, to: { step: "compile" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "ok" }, to: { step: "judge" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "judge", endState: "pass" }, to: { step: "evaluate" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "evaluate", endState: "done" }, to: { step: "sync" } },
        { ...Workflow.LINE_DEFAULTS, from: { step: "sync", endState: "synced" }, to: { end: "done" } },
        { ...Workflow.LINE_DEFAULTS, from: { event: "items" }, to: { step: "noMachine" } },
      ],
    });

    const extracted = Workflow.stepImagesOf(pipeline);
    const typedExtracted: WorkflowStepImagesOf<typeof pipeline> = extracted;
    expect(typedExtracted).toEqual({
      gate: { image: "ghcr.io/jive-sh/gate:1.0" },
      compile: { image: "ghcr.io/jive-sh/cpu-worker:1.0" },
      judge: { image: "ghcr.io/jive-sh/eval-worker:1.0" },
      evaluate: { image: "ghcr.io/jive-sh/gpu-worker:2.0" },
      sync: { image: "ghcr.io/jive-sh/sync:1.0" },
    });
    expect("noMachine" in extracted).toBe(false);

    const bound = bindWorkflowRunnerGroups({
      workflow: pipeline.name,
      steps: extracted,
      bindings: {
        gate: defineRunnerGroup({ ...RUNNER_GROUP_DEFAULTS, name: "gate-pool", compute: "local", image: "ghcr.io/jive-sh/gate:1.0" as const }),
        compile: defineRunnerGroup({ ...RUNNER_GROUP_DEFAULTS, name: "cpu-pool", compute: "local", image: "ghcr.io/jive-sh/cpu-worker:1.0" as const }),
        judge: defineRunnerGroup({ ...RUNNER_GROUP_DEFAULTS, name: "eval-pool", compute: "do", image: "ghcr.io/jive-sh/eval-worker:1.0" as const }),
        evaluate: defineRunnerGroup({ ...RUNNER_GROUP_DEFAULTS, name: "gpu-pool", compute: "do", image: "ghcr.io/jive-sh/gpu-worker:2.0" as const }),
        sync: defineRunnerGroup({ ...RUNNER_GROUP_DEFAULTS, name: "sync-pool", compute: "local", image: "ghcr.io/jive-sh/sync:1.0" as const }),
      },
    });
    expect(bound.map(({ step, runnerGroup, image }) => ({ step, runnerGroup, image }))).toEqual([
      { step: "gate", runnerGroup: "gate-pool", image: "ghcr.io/jive-sh/gate:1.0" },
      { step: "compile", runnerGroup: "cpu-pool", image: "ghcr.io/jive-sh/cpu-worker:1.0" },
      { step: "judge", runnerGroup: "eval-pool", image: "ghcr.io/jive-sh/eval-worker:1.0" },
      { step: "evaluate", runnerGroup: "gpu-pool", image: "ghcr.io/jive-sh/gpu-worker:2.0" },
      { step: "sync", runnerGroup: "sync-pool", image: "ghcr.io/jive-sh/sync:1.0" },
    ]);
  });

  test("rejects mismatched literal images, missing step bindings, and widened step images from Workflow.make at compile time", () => {
    const preamble = `
import { Option, Schema } from "effect";
import { machineSpec, type MachineSpec } from "./compute/machine";
import * as TaskSchema from "./definition/task-schema";
import * as Workflow from "./definition/workflow";
import {
  RUNNER_GROUP_DEFAULTS,
  bindWorkflowRunnerGroups,
  defineRunnerGroup,
  type BoundRunnerGroup,
  type WorkflowStepImagesOf,
} from "./runner-groups";

const base = {
  command: ["bun", "run", "worker"],
  cpus: 2,
  memoryGib: 4,
  timeoutSeconds: 300,
  network: { kind: "none" },
  filesystems: [],
} as const;

const task = TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) });
const modelGroups = { coding: { kind: "agent", choices: [{ resource: "llm", model: "claude" }] } } as const;

const reviewWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review",
  task,
  endStates: ["done"],
  budgets: { agents: 1, cpu: 1 },
  resources: { llm: { provider: "agentic", type: "generative-inference" } },
  modelGroups,
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    prepare: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["ready"],
      run: function* () { return Workflow.outcome("ready"); },
    }),
    compile: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["built"],
      maybeMachine: Option.some(machineSpec({ ...base, image: "ghcr.io/jive-sh/cpu-worker:1.0" })),
      run: function* () { return Workflow.outcome("built"); },
    }),
    evaluate: step.agent({
      ...Workflow.STEP_DEFAULTS,
      modelGroup: "coding",
      endStates: ["done"],
      maybeMachine: Workflow.machine({ ...base, image: "ghcr.io/jive-sh/gpu-worker:2.0" }),
      run: function* () { return Workflow.outcome("done"); },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "prepare" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "prepare", endState: "ready" }, to: { step: "compile" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "built" }, to: { step: "evaluate" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "evaluate", endState: "done" }, to: { end: "done" } },
  ],
});

const widenedMachine: MachineSpec = {
  image: "ghcr.io/jive-sh/cpu-worker:1.0",
  command: ["bun", "run", "worker"],
  cpus: 2,
  memoryGib: 4,
  timeoutSeconds: 300,
  network: { kind: "none" },
  filesystems: [],
};

const widenedWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "widened",
  task,
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    compile: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      maybeMachine: Option.some(widenedMachine),
      run: function* () { return Workflow.outcome("done"); },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "compile" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "done" }, to: { end: "done" } },
  ],
});

const cpuGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "cpu-runners",
  compute: "local-docker",
  image: "ghcr.io/jive-sh/cpu-worker:1.0" as const,
});
const gpuGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "gpu-runners",
  compute: "digitalocean",
  image: "ghcr.io/jive-sh/gpu-worker:2.0" as const,
});
const wrongGroup = defineRunnerGroup({
  ...RUNNER_GROUP_DEFAULTS,
  name: "wrong-runners",
  compute: "digitalocean",
  image: "ghcr.io/jive-sh/other:9.9" as const,
});
`;

    const result = compileErrorsOf({
      folder: "src",
      preamble,
      snippets: [
        // 0: valid Workflow.make binding with matching literal images (non-machine `prepare` excluded)
        {
          code: `return bindWorkflowRunnerGroups({ workflow: reviewWorkflow.name, steps: Workflow.stepImagesOf(reviewWorkflow), bindings: { compile: cpuGroup, evaluate: gpuGroup } });`,
        },
        // 1: valid pure type-level WorkflowStepImagesOf<typeof reviewWorkflow> extraction
        {
          code: [
            `const contract: WorkflowStepImagesOf<typeof reviewWorkflow> = {`,
            `  compile: { image: "ghcr.io/jive-sh/cpu-worker:1.0" },`,
            `  evaluate: { image: "ghcr.io/jive-sh/gpu-worker:2.0" },`,
            `};`,
            `return bindWorkflowRunnerGroups({ workflow: "review", steps: contract, bindings: { compile: cpuGroup, evaluate: gpuGroup } });`,
          ].join("\n"),
        },
        // 2: INVALID mismatched literal image on code step from Workflow.make
        {
          code: `return bindWorkflowRunnerGroups({ workflow: reviewWorkflow.name, steps: Workflow.stepImagesOf(reviewWorkflow), bindings: { compile: gpuGroup, evaluate: gpuGroup } });`,
        },
        // 3: INVALID mismatched literal image on agent step from Workflow.make
        {
          code: `return bindWorkflowRunnerGroups({ workflow: reviewWorkflow.name, steps: Workflow.stepImagesOf(reviewWorkflow), bindings: { compile: cpuGroup, evaluate: wrongGroup } });`,
        },
        // 4: INVALID missing machine step binding
        {
          code: `return bindWorkflowRunnerGroups({ workflow: reviewWorkflow.name, steps: Workflow.stepImagesOf(reviewWorkflow), bindings: { compile: cpuGroup } });`,
        },
        // 5: INVALID widened string machine image on Workflow.make step
        {
          code: `return bindWorkflowRunnerGroups({ workflow: widenedWorkflow.name, steps: Workflow.stepImagesOf(widenedWorkflow), bindings: { compile: cpuGroup } });`,
        },
        // 6: valid narrowed runnerGroup union accepted by org ValidatedRunnerGroupBinding
        {
          code: [
            `const bound: ReadonlyArray<BoundRunnerGroup<string, string, "cpu-runners" | "gpu-runners">> = bindWorkflowRunnerGroups({`,
            `  workflow: reviewWorkflow.name,`,
            `  steps: Workflow.stepImagesOf(reviewWorkflow),`,
            `  bindings: { compile: cpuGroup, evaluate: gpuGroup },`,
            `});`,
            `return bound;`,
          ].join("\n"),
        },
        // 7: INVALID undeclared runner group rejected at compile time because bindWorkflowRunnerGroups preserves literal runnerGroup names
        {
          code: [
            `const bound: ReadonlyArray<BoundRunnerGroup<string, string, "cpu-runners">> = bindWorkflowRunnerGroups({`,
            `  workflow: reviewWorkflow.name,`,
            `  steps: Workflow.stepImagesOf(reviewWorkflow),`,
            `  bindings: { compile: cpuGroup, evaluate: gpuGroup },`,
            `});`,
            `return bound;`,
          ].join("\n"),
        },
      ],
    });

    expect(result.ofPreamble).toEqual([]);
    expect(nth(result.ofSnippets, 0)).toEqual([]);
    expect(nth(result.ofSnippets, 1)).toEqual([]);
    expect(nth(result.ofSnippets, 2).join("\n")).toContain("__runnerGroupImageMismatch");
    expect(nth(result.ofSnippets, 3).join("\n")).toContain("__runnerGroupImageMismatch");
    expect(nth(result.ofSnippets, 4).length).toBeGreaterThan(0);
    expect(nth(result.ofSnippets, 5).join("\n")).toContain("__runnerGroupImageMismatch");
    expect(nth(result.ofSnippets, 6)).toEqual([]);
    expect(nth(result.ofSnippets, 7).join("\n")).toContain('"gpu-runners"');
  });
});
