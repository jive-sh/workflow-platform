import { expect, test } from "bun:test"
import type { ActivityHistory } from "./activity"
import { activityModelGroups, activityOfGraph, firstAvailableModel, type ActivityModelBinding } from "./activity-graph"
import { activityRuntime } from "./activity-runtime"
import type { WorkflowGraph } from "./graph"
import type { ModelChoice } from "./model-groups"

const generation = { provider: "agentic", type: "generative-inference" }
const primary = { resource: "privatePrimary", model: "same-model" }
const spare = { resource: "privateSpare", model: "same-model" }
const writing = { kind: "agent", title: "Writing", choices: [primary, spare] } as const
const graph: WorkflowGraph = {
  name: "example", budgets: { agents: 1, cpu: 1 }, events: [], lines: [], endStates: [],
  resources: { privatePrimary: generation, privateSpare: generation, judge: { provider: "classifier", type: "classifier" } },
  modelGroups: {
    writing: { ...writing, choices: [...writing.choices] },
    revising: { kind: "agent", choices: [spare, { ...spare, model: "another-model" }] },
    checks: { kind: "decision", choices: [{ resource: "judge", model: "Jev" }] },
  },
  steps: [
    { id: "write", kind: "agent", modelGroup: "writing", endStates: [],
      access: { services: [], resources: ["privateSpare", "privatePrimary"] } },
    { id: "check", kind: "code", modelGroup: "checks", endStates: [],
      access: { services: [], resources: ["judge"] },
      activity: { kind: "decision", title: "Check", description: "" } },
  ],
}

const exhausted = {
  icon: "anthropic", connector: "Team A", available: false, credential: "secret",
  windows: [{ window: "5-hour", remainingPercent: 0, account: "/private/account" },
    { window: "weekly", remainingPercent: null }],
}
const ready = {
  icon: "anthropic", connector: "Team B", available: true,
  windows: [{ window: "weekly", remainingPercent: 12.5 }],
}
const bindings = new Map<string, ActivityModelBinding>([
  [primary.resource, exhausted], [spare.resource, ready],
  ["judge", { icon: "typesafe", connector: "Review", available: true, windows: [] }],
])
const resolve = ({ resource }: ModelChoice) => bindings.get(resource)

test("the definition keeps every preference and assignment without exposing bindings or balances", () => {
  const publicView = activityOfGraph(graph)
  expect(publicView.modelGroups?.["writing"]).toEqual({
    kind: "agent", title: "Writing", choices: [{ name: primary.model, icon: "" }, { name: spare.model, icon: "" }],
  })
  expect(publicView.steps[0]).toMatchObject({ modelGroup: "writing", models: publicView.modelGroups!["writing"]!.choices })
  expect(publicView.steps[1]).toMatchObject({ modelGroup: "checks", models: [{ kind: "classification", icon: "", name: "Jev" }] })
  expect(JSON.stringify(publicView)).not.toContain("private")
  const member = activityOfGraph(graph, {
    privatePrimary: { ...exhausted, name: "account default" }, privateSpare: { ...ready, name: "account default" },
  })
  expect(member.steps[0]?.models).toEqual([
    { name: primary.model, icon: "anthropic", connector: "Team A" },
    { name: spare.model, icon: "anthropic", connector: "Team B" },
  ])
  expect(JSON.stringify(member)).not.toMatch(/secret|private|windows|available/)
})

test("claim and snapshot agree on the first available connector, including recovery and no eligible choice", () => {
  const groups = activityModelGroups({ graph, resolve })
  expect(firstAvailableModel({ group: writing, resolve })).toEqual({ ...spare, connector: "Team B", index: 1 })
  expect(groups["writing"]?.active).toBe(1)
  expect(groups["checks"]?.active).toBe(0)
  expect(groups["writing"]?.choices[0]?.windows).toEqual([
    { window: "5-hour", remainingPercent: 0 }, { window: "weekly", remainingPercent: null },
  ])
  expect(groups["checks"]?.choices[0]?.windows).toEqual([])
  expect(groups["revising"]?.choices.map(choice => choice.windows)).toEqual([ready.windows, ready.windows])
  expect(JSON.stringify(groups)).not.toMatch(/secret|private|resource|available/)
  const recovered = () => ready
  expect(activityModelGroups({ graph, resolve: recovered })["writing"]?.active).toBe(0)
  const unavailable = () => undefined
  expect(firstAvailableModel({ group: writing, resolve: unavailable })).toBeNull()
  expect(activityModelGroups({ graph, resolve: unavailable })["writing"]).toEqual({
    active: null, choices: [{ name: primary.model, icon: "", windows: null }, { name: spare.model, icon: "", windows: null }],
  })
})

test("missing, invalid and unsupported readings remain distinct and private paths are omitted", () => {
  const windows = [NaN, Infinity, -1, 101].map((remainingPercent, index) => ({ window: String(index), remainingPercent }))
  const groups = activityModelGroups({ graph, resolve: ({ resource }) => resource === primary.resource
    ? { ...ready, windows }
    : { ...ready, connector: "/private/account" } })
  expect(groups["writing"]?.choices[0]?.windows?.map(entry => entry.remainingPercent)).toEqual([null, null, null, null])
  expect(groups["writing"]?.choices[1]).toEqual({ name: spare.model, icon: "", windows: null })
  expect(activityModelGroups({ graph, resolve: () => ({ icon: "a", connector: "Team", available: true }) })
    ["writing"]?.choices[0]?.windows).toBeNull()
})

test("plan names and reset times are published, with accounts numbered instead of named", () => {
  const resetsAt = 1_800_000_000_000
  const plan = { ...ready, plan: "Claude Max", windows: [{ window: "weekly", remainingPercent: 12.5, resetsAt }] }
  const shared = activityModelGroups({ graph, resolve: () => ({ ...plan, account: "private-account" }) })
  const reading = { icon: "anthropic", connector: "Team B", windows: plan.windows, subscription: { id: 0, plan: "Claude Max" } }
  expect(shared["writing"]?.choices).toEqual([{ ...reading, name: primary.model }, { ...reading, name: spare.model }])
  const separate = activityModelGroups({ graph, resolve: () => plan })
  expect(separate["writing"]?.choices.map(choice => choice.subscription?.id)).toEqual([0, 1])
  expect(separate["revising"]?.choices.map(choice => choice.subscription?.id)).toEqual([1, 1])
  const history: ActivityHistory = { workflow: activityOfGraph(graph), asOf: 10, queued: [], running: [], completions: [], attempts: [] }
  expect(activityRuntime({ ...history, modelGroups: shared }).modelGroups).toEqual(shared)
  expect(JSON.stringify([shared, separate])).not.toMatch(/private|account/)
})

test("an unsafe plan name, an invalid reset time and an unbound choice publish nothing extra", () => {
  const windows = [NaN, Infinity, -1, 0].map((resetsAt, index) => ({ window: String(index), remainingPercent: 50, resetsAt }))
  const groups = activityModelGroups({ graph, resolve: ({ resource }) => resource === primary.resource
    ? { ...ready, windows, plan: "person@example.org" } : undefined })
  expect(groups["writing"]?.choices).toEqual([
    { name: primary.model, icon: "anthropic", connector: "Team B", subscription: { id: 0 },
      windows: windows.map(({ window, remainingPercent }) => ({ window, remainingPercent })) },
    { name: spare.model, icon: "", windows: null },
  ])
  const { subscription: _, ...older } = groups["writing"]!.choices[0]!
  const history: ActivityHistory = { workflow: activityOfGraph(graph), asOf: 10, queued: [], running: [], completions: [], attempts: [] }
  const report = { writing: { active: 0, choices: [older, groups["writing"]!.choices[1]!] } }
  expect(activityRuntime({ ...history, modelGroups: report }).modelGroups).toEqual(report)
})

test("undeclared resources and inherited bindings cannot supply a connector or become active", () => {
  const incomplete = { ...graph, resources: { privateSpare: generation } }
  const groups = activityModelGroups({ graph: incomplete, resolve: () => ready })
  expect(groups["writing"]?.active).toBe(1)
  expect(groups["writing"]?.choices[0]).toEqual({ name: primary.model, icon: "", windows: null })
  const models = { privatePrimary: { ...ready, name: primary.model } }
  Object.setPrototypeOf(models, { privateSpare: { ...ready, name: spare.model } })
  expect(activityOfGraph(incomplete, models)
    .steps[0]?.models?.map(model => model.connector)).toEqual([undefined, undefined])
})

test("a legacy graph and report omit group data, including extra fields on classifier descriptions", () => {
  const legacy = structuredClone(graph)
  delete legacy.modelGroups
  for (const step of legacy.steps) delete step.modelGroup
  const classifier = { kind: "classification" as const, name: "Jev", icon: "typesafe", token: "secret" }
  legacy.steps[1]!.activity!.classifiers = [classifier]
  const workflow = activityOfGraph(legacy)
  expect(workflow).not.toHaveProperty("modelGroups")
  expect(workflow.steps[1]?.models).toEqual([{ kind: "classification", name: "Jev", icon: "typesafe" }])
  expect(activityRuntime({ workflow, asOf: 10, queued: [], running: [], attempts: [], completions: [] }))
    .not.toHaveProperty("modelGroups")
})

test("authorized snapshots carry the same display data in both metric modes, independent of historical attempts", () => {
  const history: ActivityHistory = {
    workflow: activityOfGraph(graph), asOf: 10, queued: [], running: [], completions: [],
    attempts: [{ step: "write", runId: "run", taskId: "task", startedAt: 1, endedAt: 2,
      usage: [{ provider: "previous", model: "old", unit: "usd", value: 1 }] }],
  }
  expect(activityRuntime(history)).not.toHaveProperty("modelGroups")
  const modelGroups = activityModelGroups({ graph, resolve })
  const extra = { ...modelGroups["writing"]!, token: "secret", choices: modelGroups["writing"]!.choices.map(
    choice => ({ ...choice, resource: "private" }),
  ) }
  const snapshot = activityRuntime({ ...history, modelGroups: { ...modelGroups, writing: extra } })
  expect(snapshot.modelGroups).toEqual(modelGroups)
  expect(activityRuntime({ ...history, modelGroups }, { metrics: "finished" }).modelGroups).toEqual(modelGroups)
  expect(snapshot.steps["write"]?.windows[1].usage?.[0]?.model).toBe("old")
  expect(JSON.stringify(snapshot.modelGroups)).not.toMatch(/secret|private|old/)
  const stale = { ...extra, choices: extra.choices.slice(1) }
  expect(activityRuntime({ ...history, modelGroups: {
    writing: stale, private: extra, revising: { ...modelGroups["revising"]!, active: 2 },
  } }).modelGroups).toEqual({})
})
