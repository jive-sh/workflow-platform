import { expect, test } from "bun:test";
import { Option } from "effect";
import type { ActivityWorkflow } from "../../src/activity";
import { modelPanelsHtml } from "../../dashboard/activity-model-panels";
import { nulls } from "../nulls";

const model = { name: "exact-model-v2", icon: "anthropic" };
const classifier = { name: "Jev", icon: "typesafe" };
const declared: NonNullable<ActivityWorkflow["modelGroups"]> = {
  writing: { title: "Drafting", kind: "agent", choices: [model, model] },
  checks: { title: "Classification", kind: "decision", choices: [classifier] },
};
const workflow: ActivityWorkflow = {
  id: "example",
  title: "Example",
  inputs: [],
  edges: [],
  modelGroups: declared,
  steps: [
    { id: "privateStep", title: "Write", description: "", kind: "agent", modelGroup: "writing" },
    { id: "save", title: "Save", description: "", kind: "code" },
    { id: "judge", title: "Check", description: "", kind: "decision", modelGroup: "checks", models: [] },
  ],
};
const first = {
  ...model,
  connector: "Team A",
  windows: [
    { window: "5h", remainingPercent: 0 },
    { window: "7d", ...nulls("remainingPercent") },
  ],
};
const second = { ...model, connector: "Team B", windows: [{ window: "5h", remainingPercent: 65.5 }] };
const runtime = {
  modelGroups: {
    writing: { active: 1, choices: [first, second] },
    checks: { active: 0, choices: [{ ...classifier, connector: "Review", windows: [] }] },
  },
};

const visibleText = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

test("iconless choices keep a provider symbol per slot and on the active assignment", () => {
  const opus = { name: "claude-opus-5-5", icon: "" };
  const writing = { kind: "agent", choices: [opus, opus] } as const;
  const definition = { ...workflow, modelGroups: { writing } };
  const declared = modelPanelsHtml({ workflow: definition, maybeRuntime: Option.none() });
  expect(Option.getOrThrow(Option.fromNullOr(declared.match(/data-symbol="anthropic"/g)))).toHaveLength(2);
  expect(declared).not.toContain("aria-current");
  const choices = [
    { ...opus, connector: "Team A" },
    { ...opus, connector: "Team B" },
  ];
  const html = modelPanelsHtml({ workflow: definition, maybeRuntime: Option.some({ modelGroups: { writing: { choices, active: 1 } } }) });
  expect(Option.getOrThrow(Option.fromNullOr(html.match(/data-symbol="anthropic"/g)))).toHaveLength(3);
  expect(visibleText(html)).toContain("Write Agentic writing claude-opus-5-5 Team B");
});

test("preferences keep both connectors and the assigned steps show only the active choice", () => {
  const html = modelPanelsHtml({ workflow, maybeRuntime: Option.some(runtime) });
  const groups = html.slice(0, html.indexOf("Step assignments"));
  const steps = visibleText(html.slice(html.indexOf("Step assignments")));
  expect(visibleText(groups)).toContain(
    "Drafting 1 exact-model-v2 Team A 5h · 0% remaining 7d · Unavailable 2 exact-model-v2 Team B Active 5h · 65.5% remaining",
  );
  expect(groups).toContain('data-symbol="anthropic"');
  expect(groups).toContain('data-symbol="typesafe"');
  expect(groups).toContain("Subscription windows unsupported");
  expect(Option.getOrThrow(Option.fromNullOr(groups.match(/aria-current="true"/g)))).toHaveLength(2);
  expect(steps).toContain("Write Agentic Drafting exact-model-v2 Team B Check Decision Classification Jev Review");
  expect(steps).not.toMatch(/Team A|Save/);
  expect(html).not.toMatch(/privateStep|writing|checks/);
});

test("two groups sharing a connector show the same reading even with different priorities", () => {
  const revising = { kind: "agent", title: "Revising", choices: [model] } as const;
  const html = modelPanelsHtml({
    workflow: { ...workflow, modelGroups: { ...declared, revising } },
    maybeRuntime: Option.some({ modelGroups: { ...runtime.modelGroups, revising: { active: 0, choices: [second] } } }),
  });
  const groups = visibleText(html);
  expect(groups).toContain("2 exact-model-v2 Team B Active 5h · 65.5% remaining");
  expect(groups).toContain("Revising 1 exact-model-v2 Team B Active 5h · 65.5% remaining");
});

test("missing routing, no eligible choice and missing allowances have separate labels", () => {
  const html = modelPanelsHtml({
    workflow,
    maybeRuntime: Option.some({
      modelGroups: {
        writing: { ...nulls("active"), choices: [first, { ...second, ...nulls("windows") }] },
      },
    }),
  });
  expect(html).toContain("Subscription unavailable");
  expect(html).not.toContain("aria-current");
  expect(visibleText(html)).toContain("Write Agentic Drafting No eligible model Check Decision Classification Active model unknown");
  const definition = modelPanelsHtml({ workflow, maybeRuntime: Option.none() });
  expect(definition).not.toMatch(/Team A|Team B|aria-current|No eligible model/);
  expect(definition).toContain("Connector unavailable");
});

test("read-only regions expose headings and ordered choices without controls or private metadata", () => {
  const choice = { ...first, connector: "Team <A>", resource: "privateResource", account: "/private/account" };
  const html = modelPanelsHtml({
    workflow,
    maybeRuntime: Option.some({
      modelGroups: {
        writing: { active: 0, choices: [choice, second] },
      },
    }),
  });
  expect(Option.getOrThrow(Option.fromNullOr(html.match(/<section aria-labelledby=/g)))).toHaveLength(2);
  expect(Option.getOrThrow(Option.fromNullOr(html.match(/<h2 /g)))).toHaveLength(2);
  expect(Option.getOrThrow(Option.fromNullOr(html.match(/<ol /g)))).toHaveLength(2);
  expect(html).toContain("Team &lt;A&gt;");
  expect(html).not.toMatch(/private|<A>|<(input|button|select|textarea|a)\b|tabindex|contenteditable/i);
});

test("a step isn't assigned a group of the other kind", () => {
  const steps = workflow.steps.map((step) => (step.kind === "agent" ? { ...step, modelGroup: "checks" } : step));
  const html = modelPanelsHtml({ workflow: { ...workflow, steps }, maybeRuntime: Option.some(runtime) });
  expect(Option.getOrThrow(Option.fromNullOr(html.match(/<li class="step-assignment">/g)))).toHaveLength(1);
  expect(visibleText(html.slice(html.indexOf("Step assignments")))).not.toContain("Write");
});

test("older workflows have no empty panels or inferred groups", () => {
  expect(
    modelPanelsHtml({ workflow: { steps: [{ id: "legacy", title: "Legacy", description: "", kind: "agent", models: [model] }] }, maybeRuntime: Option.none() }),
  ).toBe("");
});
