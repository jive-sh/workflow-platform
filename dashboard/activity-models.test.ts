import { expect, test } from "bun:test"
import { jev, type ActivityStep } from "../src/activity"
import { badgeLabel } from "./activity-details"
import { allowanceText, modelProvider, resolveModelGroup, stepModelReadouts } from "./activity-models"

const opus = { icon: "", name: "claude-opus-4-6" }
const choices = [
  { ...opus, connector: "Personal", windows: [{ window: "5h", remainingPercent: 0 }] },
  { ...opus, connector: "Studio", windows: [{ window: "5h", remainingPercent: 7.5 }, { window: "7d", remainingPercent: null }] },
  { icon: "", name: "gpt-6.2-sol", connector: "Team", windows: null },
]
const workflow = { modelGroups: {
  writing: { kind: "agent", title: "Drafting", choices: [opus, opus, choices[2]!] },
  review: { kind: "decision", choices: [jev] },
} } as const
const step = { id: "draft", title: "Draft", description: "", kind: "agent", modelGroup: "writing" } as const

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
  expect(modelProvider({ name, icon })).toEqual({ symbol, provider })
})

test("each declared slot has its own connector, position and allowance for new tasks", () => {
  const runtime = { modelGroups: { writing: { active: 1, choices } } }
  const badges = stepModelReadouts({ step, workflow, runtime })
  expect(badges.map(badge => badge.group)).toEqual(["Drafting", "Drafting", "Drafting"])
  expect(badges.map(({ symbol, active }) => ({ symbol, active }))).toEqual([
    { symbol: "anthropic", active: false }, { symbol: "anthropic", active: true }, { symbol: "openai", active: false },
  ])
  expect(badges[0]!.detail).toEqual({
    title: opus.name, description: "Personal\nDrafting · 1 of 3\nNot selected for new tasks\n5h · 0% remaining",
  })
  expect(badges[1]!.detail).toEqual({
    title: opus.name, description: "Studio\nDrafting · 2 of 3\nActive for new tasks\n5h · 7.5% remaining\n7d · Unavailable",
  })
  expect(badges[2]!.detail.description).toContain("Team\nDrafting · 3 of 3")
  expect(badges[2]!.detail.description).toContain("Subscription unavailable")
})

test("a decision group uses its declaration, including the first position and unsupported subscriptions", () => {
  const decision: ActivityStep = { ...step, kind: "decision", modelGroup: "review", models: [jev] }
  const runtime = { modelGroups: { review: { active: 0, choices: [{ ...jev, connector: "Judge", windows: [] }] } } }
  const badges = stepModelReadouts({ step: decision, workflow, runtime })
  expect(badges).toHaveLength(1)
  expect(badges[0]).toMatchObject({
    group: "review", active: true, symbol: "typesafe", detail: { title: "Jev", description: "Judge\nreview · 1 of 1\nActive for new tasks\nSubscription windows unsupported" },
  })
})

test("missing routing and an explicit lack of eligible choices are different", () => {
  const unknown = stepModelReadouts({ step, workflow, runtime: undefined })
  expect(unknown.map(badge => badge.symbol)).toEqual(["anthropic", "anthropic", "openai"])
  expect(unknown[0]!.detail.description).toContain("Connector unavailable\nDrafting · 1 of 3\nActive choice unknown")
  expect(unknown.some(badge => badge.active)).toBe(false)
  const runtime = { modelGroups: { writing: { choices, active: null } } }
  const none = stepModelReadouts({ step, workflow, runtime })
  expect(none.every(badge => !badge.active && badge.detail.description.includes("No eligible model for new tasks"))).toBe(true)
  expect(allowanceText(opus)).toBe("Subscription unavailable")
})

test("a different or stale group cannot supply a slot's account or eligibility", () => {
  const runtime = { modelGroups: { writing: { choices: choices.slice().reverse(), active: 0 } } }
  expect(resolveModelGroup({ workflow, runtime, id: "writing" })).toMatchObject({ choices: workflow.modelGroups.writing.choices })
  expect(resolveModelGroup({ workflow, runtime, id: "writing" })!.active).toBeUndefined()
  expect(resolveModelGroup({ workflow, runtime, id: "constructor" })).toBeUndefined()
  expect(stepModelReadouts({ workflow, runtime, step: { ...step, modelGroup: "review" } })).toEqual([])
})

test("accessible labels identify the exact choice without using private metadata as a fallback", () => {
  const unbound = { ...opus, resource: "privateKey", account: "/private/account" }
  const runtime = { modelGroups: { writing: { choices: [unbound, ...choices.slice(1)], active: 1 } } }
  const labels = stepModelReadouts({ workflow, runtime, step }).map(badge => badgeLabel(badge.detail))
  expect(labels[0]).toBe("claude-opus-4-6. Connector unavailable. Drafting · 1 of 3. Not selected for new tasks. Subscription unavailable")
  expect(labels[1]).toBe("claude-opus-4-6. Studio. Drafting · 2 of 3. Active for new tasks. 5h · 7.5% remaining. 7d · Unavailable")
})

test("a reordered pair of the same model cannot inherit the other connector's reading", () => {
  const writing = { ...workflow.modelGroups.writing, choices: choices.map(({ name, icon, connector }) => ({ name, icon, connector })) }
  const runtime = { modelGroups: { writing: { choices: [choices[1]!, choices[0]!, choices[2]!], active: 1 } } }
  const badges = stepModelReadouts({ workflow: { modelGroups: { writing } }, runtime, step })
  expect(badges.map(badge => badge.model.connector)).toEqual(["Personal", "Studio", "Team"])
  expect(badges.some(badge => badge.active || badge.detail.description.includes("% remaining"))).toBe(false)
})
