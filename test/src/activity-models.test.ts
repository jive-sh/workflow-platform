import { expect, test } from "bun:test";
import { Option } from "effect";
import type { ActivityHistory } from "../../src/activity";
import { activityModelGroups, activityOfGraph, MODEL_BINDING_DEFAULTS, selectModel, type ActivityModelBinding } from "../../src/activity-graph";
import { activityRuntime, finishedActivityRuntime } from "../../src/activity-runtime";
import type { WorkflowGraph } from "../../src/graph";
import type { ModelChoice } from "../../src/model-groups";
import { nulls } from "../nulls";
import { itemOf, nth } from "../present";

const generation = { provider: "agentic", type: "generative-inference" };
const primary = { resource: "privatePrimary", model: "same-model" };
const spare = { resource: "privateSpare", model: "same-model" };
const writing = { kind: "agent", title: "Writing", choices: [primary, spare] } as const;
const graph: WorkflowGraph = {
  name: "example",
  budgets: { agents: 1, cpu: 1 },
  events: [],
  lines: [],
  endStates: [],
  resources: { privatePrimary: generation, privateSpare: generation, judge: { provider: "classifier", type: "classifier" } },
  modelGroups: {
    writing: { ...writing, choices: [...writing.choices] },
    revising: { kind: "agent", choices: [spare, { ...spare, model: "another-model" }] },
    checks: { kind: "decision", choices: [{ resource: "judge", model: "Jev" }] },
  },
  steps: [
    { id: "write", kind: "agent", modelGroup: "writing", endStates: [], access: { services: [], resources: ["privateSpare", "privatePrimary"] } },
    {
      id: "check",
      kind: "code",
      modelGroup: "checks",
      endStates: [],
      access: { services: [], resources: ["judge"] },
      activity: { kind: "decision", title: "Check", description: "" },
    },
  ],
};

const exhausted = {
  ...MODEL_BINDING_DEFAULTS,
  icon: "anthropic",
  connector: "Team A",
  available: false,
  credential: "secret",
  maybeWindows: Option.some([
    { window: "5-hour", remainingPercent: 0, account: "/private/account" },
    { window: "weekly", ...nulls("remainingPercent") },
  ]),
};
const weekly = { window: "weekly", remainingPercent: 12.5 };
const ready = { ...MODEL_BINDING_DEFAULTS, icon: "anthropic", connector: "Team B", available: true, maybeWindows: Option.some([weekly]) };
const bindings = new Map<string, ActivityModelBinding>([
  [primary.resource, exhausted],
  [spare.resource, ready],
  ["judge", { ...MODEL_BINDING_DEFAULTS, icon: "typesafe", connector: "Review", available: true, maybeWindows: Option.some([]) }],
]);
const resolve = ({ resource }: ModelChoice) => Option.fromUndefinedOr(bindings.get(resource));

test("the definition keeps every preference and assignment without exposing bindings or balances", () => {
  const publicView = activityOfGraph(graph);
  expect(itemOf(Option.getOrThrow(Option.fromUndefinedOr(publicView.modelGroups)), "writing")).toEqual({
    kind: "agent",
    title: "Writing",
    choices: [
      { name: primary.model, icon: "" },
      { name: spare.model, icon: "" },
    ],
  });
  expect(nth(publicView.steps, 0)).toMatchObject({
    modelGroup: "writing",
    models: itemOf(Option.getOrThrow(Option.fromUndefinedOr(publicView.modelGroups)), "writing").choices,
  });
  expect(nth(publicView.steps, 1)).toMatchObject({ modelGroup: "checks", models: [{ kind: "classification", icon: "", name: "Jev" }] });
  expect(JSON.stringify(publicView)).not.toContain("private");
  const accounts = {
    privatePrimary: { icon: "anthropic", connector: "Team A", credential: "secret", available: false, windows: [], name: "account default" },
    privateSpare: { icon: "anthropic", connector: "Team B", available: true, windows: [weekly], name: "account default" },
  };
  const member = activityOfGraph(graph, accounts);
  expect(Option.fromUndefinedOr(nth(member.steps, 0).models)).toEqual(
    Option.some([
      { name: primary.model, icon: "anthropic", connector: "Team A" },
      { name: spare.model, icon: "anthropic", connector: "Team B" },
    ]),
  );
  expect(JSON.stringify(member)).not.toMatch(/secret|private|windows|available/);
});

test("claim and snapshot agree on the first available connector, including recovery and no eligible choice", () => {
  const groups = activityModelGroups({ graph, resolve });
  expect(selectModel({ group: writing, resolve })).toEqual(Option.some({ ...spare, connector: "Team B", index: 1 }));
  expect(Option.fromNullOr(itemOf(groups, "writing").active)).toEqual(Option.some(1));
  expect(Option.fromNullOr(itemOf(groups, "checks").active)).toEqual(Option.some(0));
  expect(Option.fromNullishOr(nth(itemOf(groups, "writing").choices, 0).windows)).toEqual(
    Option.some([
      { window: "5-hour", remainingPercent: 0 },
      { window: "weekly", ...nulls("remainingPercent") },
    ]),
  );
  expect(Option.fromNullishOr(nth(itemOf(groups, "checks").choices, 0).windows)).toEqual(Option.some([]));
  expect(itemOf(groups, "revising").choices).toMatchObject([{ windows: [weekly] }, { windows: [weekly] }]);
  expect(JSON.stringify(groups)).not.toMatch(/secret|private|resource|available/);
  const recovered = () => Option.some(ready);
  expect(Option.fromNullOr(itemOf(activityModelGroups({ graph, resolve: recovered }), "writing").active)).toEqual(Option.some(0));
  // A connector's name goes to the page, so one that holds a path is no name, and its choice isn't taken.
  for (const connector of ["/private/account", "C:\\private", "someone@private", "two\nlines", " "]) {
    expect(selectModel({ group: writing, resolve: () => Option.some({ ...ready, connector }) })).toEqual(Option.none());
  }
  const unavailable = () => Option.none();
  expect(selectModel({ group: writing, resolve: unavailable })).toEqual(Option.none());
  expect(Option.fromUndefinedOr(activityModelGroups({ graph, resolve: unavailable })["writing"])).toEqual(
    Option.some({
      ...nulls("active"),
      choices: [
        { name: primary.model, icon: "", ...nulls("windows") },
        { name: spare.model, icon: "", ...nulls("windows") },
      ],
    }),
  );
});

test("missing, invalid and unsupported readings remain distinct and private paths are omitted", () => {
  const windows = [NaN, Infinity, -1, 101].map((remainingPercent, index) => ({ window: String(index), remainingPercent }));
  const groups = activityModelGroups({
    graph,
    resolve: ({ resource }) =>
      Option.some(resource === primary.resource ? { ...ready, maybeWindows: Option.some(windows) } : { ...ready, connector: "/private/account" }),
  });
  expect(itemOf(groups, "writing").choices).toEqual([
    {
      name: primary.model,
      icon: "anthropic",
      connector: "Team B",
      subscription: { id: 0 },
      windows: windows.map(({ window }) => ({ window, ...nulls("remainingPercent") })),
    },
    { name: spare.model, icon: "", ...nulls("windows") },
  ]);
  const unread = activityModelGroups({ graph, resolve: () => Option.some({ ...MODEL_BINDING_DEFAULTS, icon: "a", connector: "Team", available: true }) });
  expect(itemOf(unread, "writing").choices).toMatchObject([nulls("windows"), nulls("windows")]);
});

test("plan names and reset times are published, with accounts numbered instead of named", () => {
  const resetsAt = 1_800_000_000_000;
  const windows = [{ ...weekly, resetsAt }];
  const plan = { ...ready, maybePlan: Option.some("Claude Max"), maybeWindows: Option.some(windows) };
  const shared = activityModelGroups({ graph, resolve: () => Option.some({ ...plan, maybeAccount: Option.some("private-account") }) });
  const reading = { icon: "anthropic", connector: "Team B", windows, subscription: { id: 0, plan: "Claude Max" } };
  expect(itemOf(shared, "writing").choices).toEqual([
    { ...reading, name: primary.model },
    { ...reading, name: spare.model },
  ]);
  const separate = activityModelGroups({ graph, resolve: () => Option.some(plan) });
  expect(itemOf(separate, "writing").choices).toMatchObject([{ subscription: { id: 0 } }, { subscription: { id: 1 } }]);
  expect(itemOf(separate, "revising").choices).toMatchObject([{ subscription: { id: 1 } }, { subscription: { id: 1 } }]);
  const history: ActivityHistory = { workflow: activityOfGraph(graph), asOf: 10, queued: [], running: [], completions: [], attempts: [] };
  expect(Option.fromUndefinedOr(activityRuntime({ ...history, modelGroups: shared }).modelGroups)).toEqual(Option.some(shared));
  expect(JSON.stringify([shared, separate])).not.toMatch(/private|account/);
});

test("an unsafe plan name, an invalid reset time and an unbound choice publish nothing extra", () => {
  const windows = [NaN, Infinity, -1, 0].map((resetsAt, index) => ({ window: String(index), remainingPercent: 50, resetsAt }));
  const groups = activityModelGroups({
    graph,
    resolve: ({ resource }) =>
      resource === primary.resource
        ? Option.some({ ...ready, maybeWindows: Option.some(windows), maybePlan: Option.some("person@example.org") })
        : Option.none(),
  });
  expect(itemOf(groups, "writing").choices).toEqual([
    {
      name: primary.model,
      icon: "anthropic",
      connector: "Team B",
      subscription: { id: 0 },
      windows: windows.map(({ window, remainingPercent }) => ({ window, remainingPercent })),
    },
    { name: spare.model, icon: "", ...nulls("windows") },
  ]);
  const { subscription: _, ...older } = nth(itemOf(groups, "writing").choices, 0);
  const history: ActivityHistory = { workflow: activityOfGraph(graph), asOf: 10, queued: [], running: [], completions: [], attempts: [] };
  const report = { writing: { active: 0, choices: [older, nth(itemOf(groups, "writing").choices, 1)] } };
  expect(Option.fromUndefinedOr(activityRuntime({ ...history, modelGroups: report }).modelGroups)).toEqual(Option.some(report));
});

test("undeclared resources and inherited bindings cannot supply a connector or become active", () => {
  const incomplete = { ...graph, resources: { privateSpare: generation } };
  const groups = activityModelGroups({ graph: incomplete, resolve: () => Option.some(ready) });
  expect(Option.fromNullOr(itemOf(groups, "writing").active)).toEqual(Option.some(1));
  expect(nth(itemOf(groups, "writing").choices, 0)).toEqual({ name: primary.model, icon: "", ...nulls("windows") });
  const models = { privatePrimary: { icon: "anthropic", connector: "Team B", name: primary.model } };
  Object.setPrototypeOf(models, { privateSpare: { icon: "anthropic", connector: "Team B", name: spare.model } });
  const shown = Option.getOrThrow(Option.fromUndefinedOr(nth(activityOfGraph(incomplete, models).steps, 0).models));
  expect(shown).toHaveLength(2);
  for (const model of shown) expect(model).not.toHaveProperty("connector");
});

test("a legacy graph and report omit group data, including extra fields on classifier descriptions", () => {
  const legacy = structuredClone(graph);
  delete legacy.modelGroups;
  for (const step of legacy.steps) delete step.modelGroup;
  const classifier = { kind: "classification" as const, name: "Jev", icon: "typesafe", token: "secret" };
  Option.getOrThrow(Option.fromUndefinedOr(nth(legacy.steps, 1).activity)).classifiers = [classifier];
  const workflow = activityOfGraph(legacy);
  expect(workflow).not.toHaveProperty("modelGroups");
  expect(Option.fromUndefinedOr(nth(workflow.steps, 1).models)).toEqual(Option.some([{ kind: "classification", name: "Jev", icon: "typesafe" }]));
  expect(activityRuntime({ workflow, asOf: 10, queued: [], running: [], attempts: [], completions: [] })).not.toHaveProperty("modelGroups");
});

test("authorized snapshots carry the same display data in both metric modes, independent of historical attempts", () => {
  const history: ActivityHistory = {
    workflow: activityOfGraph(graph),
    asOf: 10,
    queued: [],
    running: [],
    completions: [],
    attempts: [
      { step: "write", runId: "run", taskId: "task", startedAt: 1, endedAt: 2, usage: [{ provider: "previous", model: "old", unit: "usd", value: 1 }] },
    ],
  };
  expect(activityRuntime(history)).not.toHaveProperty("modelGroups");
  const modelGroups = activityModelGroups({ graph, resolve });
  const extra = {
    ...itemOf(modelGroups, "writing"),
    token: "secret",
    choices: itemOf(modelGroups, "writing").choices.map((choice) => ({ ...choice, resource: "private" })),
  };
  const snapshot = activityRuntime({ ...history, modelGroups: { ...modelGroups, writing: extra } });
  expect(Option.fromUndefinedOr(snapshot.modelGroups)).toEqual(Option.some(modelGroups));
  expect(Option.fromUndefinedOr(finishedActivityRuntime({ ...history, modelGroups }, { localCounts: "available" }).modelGroups)).toEqual(
    Option.some(modelGroups),
  );
  expect(nth(Option.getOrThrow(Option.fromNullOr(itemOf(snapshot.steps, "write").windows[1].usage)), 0).model).toBe("old");
  expect(JSON.stringify(Option.getOrThrow(Option.fromUndefinedOr(snapshot.modelGroups)))).not.toMatch(/secret|private|old/);
  const stale = { ...extra, choices: extra.choices.slice(1) };
  expect(
    Option.fromUndefinedOr(
      activityRuntime({
        ...history,
        modelGroups: {
          writing: stale,
          private: extra,
          revising: { ...itemOf(modelGroups, "revising"), active: 2 },
        },
      }).modelGroups,
    ),
  ).toEqual(Option.some({}));
});
