import { expect, test } from "bun:test"
import { Schema } from "effect"
import { activityOfGraph } from "../activity-graph"
import { activityInputTitle } from "../activity"
import { inputPlacesOf, problemsOf } from "../graph"
import * as TaskSchema from "./task-schema"
import * as Workflow from "./workflow"

const task = TaskSchema.make({ fields: Schema.Struct({}) })
const step = Workflow.stepsOf(task)
const check = step.code({
  endStates: [{ id: "yes", label: "Tests passed" }, "skip", "retry", "failed"],
  retries: { limit: 2, delayMs: 100, giveUp: "failed" },
  run: function* () { return { endState: "yes" as const } },
})

const { graph } = Workflow.make({
  name: "checks", task, budgets: { agents: 0, cpu: 1 },
  events: {
    manual: { kind: "request", title: "Run checks" },
    push: { kind: "task", source: { resource: "git", eventTypes: ["push"] } },
    timer: { kind: "timer", everyMs: 300_000 },
  },
  endStates: ["published", "stopped"],
  steps: () => ({
    check: Workflow.withOutcomeLabels(check, { skip: "Already checked" }),
    publish: step.code({
      endStates: ["sent"],
      run: function* () { return { endState: "sent" as const } },
    }),
  }),
  lines: [
    { from: { event: "manual" }, to: { step: "check" } },
    { from: { event: "push" }, to: { step: "check" } },
    { from: { event: "timer" }, to: { step: "check" } },
    { from: { step: "check", endState: "yes" }, to: { step: "publish" } },
    { from: { step: "check", endState: "skip" }, to: { step: "publish" } },
    { from: { step: "check", endState: "retry" }, to: { step: "check" }, limit: { times: 2, giveUp: "failed" } },
    { from: { step: "check", endState: "failed" }, to: { end: "stopped" } },
    { from: { step: "publish", endState: "sent" }, to: { end: "published" } },
  ],
})

test("each outcome names its own queue, including converging paths, retries and terminal outcomes", () => {
  expect(problemsOf(graph)).toEqual([])
  expect(check.endStates).toEqual(["yes", "skip", "retry", "failed"])
  expect(check.outcomeLabels?.has("skip")).toBe(false)
  expect(inputPlacesOf(graph, "publish")).toEqual(["line:step.check.yes>step.publish", "line:step.check.skip>step.publish"])
  expect(activityOfGraph(graph).edges.map(edge => [edge.id, edge.guard])).toEqual([
    ["event.manual>step.check", "Run checks"],
    ["event.push>step.check", "On push"],
    ["event.timer>step.check", "Every 5 minutes"],
    ["step.check.yes>step.publish", "Tests passed"],
    ["step.check.skip>step.publish", "Already checked"],
    ["step.check.retry>step.check", "retry"],
    ["step.check.failed>end.stopped", "failed"],
    ["step.publish.sent>end.published", "sent"],
  ])
})

test("legacy activity inputs and stored guards keep their names without a second queue definition", () => {
  expect(activityInputTitle({ id: "a", name: "enqueue" })).toBe("Manual trigger")
  expect(activityInputTitle({ id: "b", name: "event", resource: "slack", eventTypes: ["Slack.message"] })).toBe("On Slack message")
  const legacy = { ...graph, lines: graph.lines.map(line => ({ ...line, guard: "Legacy name" })) }
  expect(activityOfGraph(legacy).edges.every(edge => edge.guard === "Legacy name")).toBe(true)
})

test("a second name or a label for a nonexistent outcome fails at the declaration", () => {
  expect(() => Workflow.withOutcomeLabels(check, { yes: "Again" })).toThrow("already has a label")
  expect(() => Workflow.withOutcomeLabels(check, { retry: " " })).toThrow("nonempty")
  // @ts-expect-error generated labels refer to actual outcomes, even on prebuilt steps
  expect(() => Workflow.withOutcomeLabels(check, { unknown: "Lost" })).toThrow("unknown outcome")
})

// Compile-only cases. A worker that bypasses these checks is also refused by the component at completion.
export const invalidOutcomes = () => {
  const run = function* () { return { endState: "wrong" as const } }
  // @ts-expect-error a step without outcomes has no route, even on failure
  step.code({ endStates: [], run })
  // @ts-expect-error the return value cannot widen the outcome ID
  step.code({ endStates: [{ id: "only", label: "Only outcome" }], run })
}

test("registration rejects malformed outcome sets and incomplete or duplicate routes", () => {
  const problems = (endStates: string[]) => problemsOf({ ...graph, steps: [{ ...graph.steps[0]!, endStates }, graph.steps[1]!] })
  expect(problems([])).toContain("step check has no outcomes")
  expect(problems(["yes", "yes"])).toContain("step check declares an outcome twice")
  expect(problems([" "])).toContain("step check has an empty outcome ID")
  expect(problemsOf({ ...graph, lines: graph.lines.slice(0, -1) })).toContain("end state sent of step publish has nowhere to go")
  expect(problemsOf({ ...graph, lines: [...graph.lines, graph.lines[3]!] })).toContain("two lines leave step.check.yes")
})

test("an incomplete handwritten definition fails before any registration", () => {
  expect(() => Workflow.make({
    name: "incomplete", task, budgets: { agents: 0, cpu: 1 },
    endStates: ["finished"], events: { manual: { kind: "task" } },
    steps: () => ({ check }),
    lines: [{ from: { event: "manual" }, to: { step: "check" } }],
  })).toThrow("end state yes of step check has nowhere to go")
})
