import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { jev, type ActivityStep } from "../../src/activity";
import { badgeLabel } from "../../dashboard/activity-details";
import { allowanceText, findModelGroup, modelProvider, stepModelReadouts } from "../../dashboard/activity-models";
import { nulls } from "../nulls";
import { nth } from "../present";

const opus = { icon: "", name: "claude-opus-4-6" };
const choices = [
  { ...opus, connector: "Personal", windows: [{ window: "5h", remainingPercent: 0 }] },
  {
    ...opus,
    connector: "Studio",
    windows: [
      { window: "5h", remainingPercent: 7.5 },
      { window: "7d", ...nulls("remainingPercent") },
    ],
  },
  { icon: "", name: "gpt-6.2-sol", connector: "Team", ...nulls("windows") },
];
const workflow = {
  modelGroups: {
    writing: { kind: "agent", title: "Drafting", choices: [opus, opus, nth(choices, 2)] },
    review: { kind: "decision", choices: [jev] },
  },
} as const;
const step = { id: "draft", title: "Draft", description: "", kind: "agent", modelGroup: "writing" } as const;
const now = Date.UTC(2026, 11, 25);

test.each([
  { name: "claude-opus-5-5", icon: "", symbol: "anthropic", provider: "Anthropic" },
  { name: "gpt-6.2-sol", icon: "", symbol: "openai", provider: "OpenAI" },
  { name: "jev-latest", icon: "", symbol: "typesafe", provider: "TypeSafe" },
  { name: "Jev", icon: "", symbol: "typesafe", provider: "TypeSafe" },
  { name: "claude-opus-5-5", icon: "openai", symbol: "openai", provider: "OpenAI" },
  { name: "gpt-6.2-sol", icon: "custom", symbol: "model", provider: "custom" },
  { name: "other-claude-opus", icon: "", symbol: "model", provider: "" },
  { name: "gptish-6", icon: "", symbol: "model", provider: "" },
  { name: "jev-latest (Team)", icon: "", symbol: "model", provider: "" },
])("provider for $name with icon '$icon'", ({ name, icon, symbol, provider }) => {
  expect(modelProvider({ name, icon })).toEqual({ symbol, provider });
});

test("each declared slot has its own connector, position and eligibility for new tasks", () => {
  const runtime = { modelGroups: { writing: { active: 1, choices } } };
  const badges = stepModelReadouts({ step, workflow, maybeRuntime: Option.some(runtime) });
  expect(badges.map((badge) => badge.group)).toEqual(["Drafting", "Drafting", "Drafting"]);
  expect(badges.map(({ symbol, active }) => ({ symbol, active }))).toEqual([
    { symbol: "anthropic", active: false },
    { symbol: "anthropic", active: true },
    { symbol: "openai", active: false },
  ]);
  expect(nth(badges, 0).detail).toEqual({
    title: opus.name,
    description: "Personal\nDrafting · 1 of 3\nNot selected for new tasks",
  });
  expect(nth(badges, 1).detail).toEqual({
    title: opus.name,
    description: "Studio\nDrafting · 2 of 3\nActive for new tasks",
  });
  expect(nth(badges, 2).detail.description).toContain("Team\nDrafting · 3 of 3");
  expect(nth(badges, 2).detail.description).toContain("Usage unavailable");
});

test("a decision group uses its declaration, including the first position and unsupported subscriptions", () => {
  const decision: ActivityStep = { ...step, kind: "decision", modelGroup: "review", models: [jev] };
  const runtime = { modelGroups: { review: { active: 0, choices: [{ ...jev, connector: "Judge", windows: [] }] } } };
  const badges = stepModelReadouts({ step: decision, workflow, maybeRuntime: Option.some(runtime) });
  expect(badges).toHaveLength(1);
  expect(nth(badges, 0)).toMatchObject({
    group: "review",
    active: true,
    symbol: "typesafe",
    detail: { title: "Jev", description: "Judge\nreview · 1 of 1\nActive for new tasks\nNo usage windows" },
  });
});

test("only the reported slot in a four-model stack is active, including repeated models", () => {
  const models = [...choices, { ...opus, connector: "Fourth account" }];
  const definition = { modelGroups: { writing: { ...workflow.modelGroups.writing, choices: models } } };
  for (const active of [0, 1, 2, 3]) {
    const maybeRuntime = Option.some({ modelGroups: { writing: { choices: models, active } } });
    const readouts = stepModelReadouts({ step, workflow: definition, maybeRuntime });
    expect(readouts.filter((readout) => readout.active).map((readout) => readout.model.connector)).toEqual([nth(models, active).connector]);
  }
  expect(stepModelReadouts({ step, workflow: definition, maybeRuntime: Option.none() }).some((readout) => readout.active)).toBe(false);
});

test("missing routing and an explicit lack of eligible choices are different", () => {
  const unknown = stepModelReadouts({ step, workflow, maybeRuntime: Option.none() });
  expect(unknown.map((badge) => badge.symbol)).toEqual(["anthropic", "anthropic", "openai"]);
  expect(nth(unknown, 0).detail.description).toContain("Connector unavailable\nDrafting · 1 of 3\nActive choice unknown");
  expect(unknown.some((badge) => badge.active)).toBe(false);
  const runtime = { modelGroups: { writing: { choices, ...nulls("active") } } };
  const none = stepModelReadouts({ step, workflow, maybeRuntime: Option.some(runtime) });
  expect(none.every((badge) => !badge.active && badge.detail.description.includes("No eligible model for new tasks"))).toBe(true);
  expect(allowanceText(opus)).toBe("Subscription unavailable");
});

test("a different or stale group cannot supply a slot's account or eligibility", () => {
  const runtime = { modelGroups: { writing: { choices: choices.slice().reverse(), active: 0 } } };
  const maybeRuntime = Option.some(runtime);
  expect(findModelGroup({ workflow, maybeRuntime, id: "writing" })).toEqual(
    Option.some({
      kind: "agent",
      title: "Drafting",
      choices: workflow.modelGroups.writing.choices,
      active: { _tag: "Unknown" },
    }),
  );
  expect(findModelGroup({ workflow, maybeRuntime, id: "constructor" })).toEqual(Option.none());
  expect(stepModelReadouts({ workflow, maybeRuntime, step: { ...step, modelGroup: "review" } })).toEqual([]);
});

test("a reading of another length, a choice outside the group and a group that is gone say nothing about who is active", () => {
  const active = (reported: { choices: typeof choices; active: number }) =>
    stepModelReadouts({ step, workflow, maybeRuntime: Option.some({ modelGroups: { writing: reported } }) }).map((badge) => badge.detail.description);
  for (const reported of [
    { choices: choices.slice(0, 2), active: 0 },
    { choices, active: 3 },
    { choices, active: -1 },
    { choices, active: 0.5 },
  ]) {
    const said = active(reported);
    expect(said).toHaveLength(3);
    expect(said.every((description) => description.includes("Active choice unknown"))).toBe(true);
  }
  expect(nth(active({ choices, active: 2 }), 2)).toContain("Active for new tasks");
  const gone = stepModelReadouts({ step: { ...step, modelGroup: "gone", models: [opus] }, workflow, maybeRuntime: Option.none() });
  expect(gone.map((badge) => badge.detail.description)).toEqual(["Connector unavailable\ngone · 1 of 1\nActive choice unknown\nSubscription unavailable"]);
  const old = stepModelReadouts({ step: { ...step, modelGroup: "", models: [opus] }, workflow, maybeRuntime: Option.none() });
  expect(old.map((badge) => badge.detail.description)).toEqual(["Anthropic · First choice"]);
});

test("a model without a connector shows no account's plan", () => {
  const unbound = { ...opus, subscription: { id: 0, plan: "Claude Max" } };
  const writing = { choices: [unbound, ...choices.slice(1)], active: 1 };
  const readouts = stepModelReadouts({ step, workflow, maybeRuntime: Option.some({ modelGroups: { writing } }) });
  expect(nth(readouts, 0).detail.description).not.toContain("Claude Max");
});

test("accessible labels identify the exact choice without using private metadata as a fallback", () => {
  const unbound = { ...opus, resource: "privateKey", account: "/private/account" };
  const runtime = { modelGroups: { writing: { choices: [unbound, ...choices.slice(1)], active: 1 } } };
  const labels = stepModelReadouts({ workflow, maybeRuntime: Option.some(runtime), step }).map((badge) => badgeLabel(badge.detail));
  expect(Arr.get(labels, 0)).toEqual(
    Option.some("claude-opus-4-6. Connector unavailable. Drafting · 1 of 3. Not selected for new tasks. Subscription unavailable"),
  );
  expect(Arr.get(labels, 1)).toEqual(Option.some("claude-opus-4-6. Studio. Drafting · 2 of 3. Active for new tasks"));
});

test("the button identifies the plan without caching a usage reading that can expire before focus", () => {
  const hour = 3_600_000;
  const windows = [
    { window: "5-hour", remainingPercent: 28, resetsAt: now + 1.5 * hour },
    { window: "weekly Fable", remainingPercent: 12, resetsAt: now },
  ];
  const live = [{ ...nth(choices, 0), subscription: { id: 0, plan: "Claude Max" }, windows }, ...choices.slice(1)];
  const runtime = { modelGroups: { writing: { choices: live, active: 0 } } };
  const labels = stepModelReadouts({ workflow, maybeRuntime: Option.some(runtime), step }).map((badge) => badgeLabel(badge.detail));
  expect(nth(labels, 0)).toBe("claude-opus-4-6. Personal. Drafting · 1 of 3. Active for new tasks. Claude Max");
});

test("a reordered pair of the same model cannot inherit the other connector's reading", () => {
  const writing = { ...workflow.modelGroups.writing, choices: choices.map(({ name, icon, connector }) => ({ name, icon, connector })) };
  const runtime = { modelGroups: { writing: { choices: [nth(choices, 1), nth(choices, 0), nth(choices, 2)], active: 1 } } };
  const badges = stepModelReadouts({ workflow: { modelGroups: { writing } }, maybeRuntime: Option.some(runtime), step });
  expect(badges.map((badge) => badge.model)).toMatchObject([{ connector: "Personal" }, { connector: "Studio" }, { connector: "Team" }]);
  expect(badges.some((badge) => badge.active || badge.detail.description.includes("% used"))).toBe(false);
});
