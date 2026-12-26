import { expect, test } from "bun:test"
import { Effect, Option, pipe, Schema } from "effect"
import { activityOfGraph } from "../activity-graph"
import { activityInputTitle } from "../activity"
import { inputPlacesOf, problemsOf } from "../graph"
import * as TaskSchema from "./task-schema"
import * as Workflow from "./workflow"

const task = TaskSchema.make({ fields: Schema.Struct({}) })
const step = Workflow.stepsOf(task)
const check = step.code({
  ...Workflow.STEP_DEFAULTS,
  endStates: [{ id: "yes", label: "Tests passed" }, "skip", "retry", "failed"],
  maybeRetries: Option.some({ limit: 2, delayMs: 100, giveUp: "failed" } as const),
  run: function* () { return Workflow.outcome("yes") },
})

const { graph } = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "checks", task, budgets: { agents: 0, cpu: 1 },
  events: {
    manual: { ...Workflow.EVENT_DEFAULTS, kind: "request", maybeTitle: Option.some("Run checks") },
    push: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeSource: Option.some({ resource: "git", eventTypes: ["push"] }) },
    timer: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 300_000 },
  },
  endStates: ["published", "stopped"],
  steps: () => ({
    check: Workflow.withOutcomeLabels(check, { skip: "Already checked" }),
    publish: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["sent"],
      run: function* () { return Workflow.outcome("sent") },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "manual" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "push" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "timer" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "yes" }, to: { step: "publish" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "skip" }, to: { step: "publish" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "retry" }, to: { step: "check" }, maybeLimit: Option.some({ times: 2, giveUp: "failed" } as const) },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "failed" }, to: { end: "stopped" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "publish", endState: "sent" }, to: { end: "published" } },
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
  const run = function* () { return Workflow.outcome("wrong") }
  // @ts-expect-error a step without outcomes has no route, even on failure
  step.code({ ...Workflow.STEP_DEFAULTS, endStates: [], run })
  // @ts-expect-error the return value cannot widen the outcome ID
  step.code({ ...Workflow.STEP_DEFAULTS, endStates: [{ id: "only", label: "Only outcome" }], run })
}

const Report = TaskSchema.make({ fields: Schema.Struct({
  machine: Schema.String,
  state: Schema.Literals(["open", "done"]),
  names: Schema.Array(Schema.String),
  tries: Schema.optionalKey(Schema.Number),
  size: Schema.Struct({ files: Schema.Number, note: Schema.NullOr(Schema.String) }),
}) })
const reporting = Workflow.stepsOf(Report)
const checking = { ...Workflow.STEP_DEFAULTS, endStates: ["checked", "failed"] } as const

test("what a step returns holds what it changed, and everything else is as it was", () => {
  expect(Workflow.outcome("checked")).toMatchObject({
    endState: "checked", maybeFields: Option.none(), files: [], used: Workflow.NOTHING_USED, maybeNote: Option.none(),
    maybeFingerprint: Option.none(), maybeListed: Option.none(), others: [],
  })
  const file = (name: string) => ({ name, bytes: new Uint8Array() })
  const write = pipe(
    Workflow.writeTo({ taskId: "t", note: "sent back" }), Workflow.inWorkflow("other"), Workflow.settingFields({ x: 1 }),
    Workflow.addingFiles([file("a")]), Workflow.addingFiles([file("b")]), Workflow.requeuedBy("again"),
  )
  expect(write).toEqual({
    taskId: "t", note: "sent back", maybeWorkflow: Option.some("other"), maybeFields: Option.some({ x: 1 }), files: [file("a"), file("b")],
    maybeRequeue: Option.some({ event: "again" }),
  })
  expect(pipe(
    Workflow.outcome("checked"), Workflow.withFields({ machine: "a", tries: 1 }), Workflow.withFields({ machine: "b" }),
    Workflow.withFiles([file("a")]), Workflow.withFiles([file("b")]), Workflow.withNote("ok"), Workflow.withFingerprint("f"),
    Workflow.withUsed({ ...Workflow.NOTHING_USED, compiles: 2 }), Workflow.withOthers([write]), Workflow.withListed([{ machine: "c" }]),
  )).toMatchObject({
    endState: "checked", maybeFields: Option.some({ machine: "b", tries: 1 }), files: [file("a"), file("b")], maybeNote: Option.some("ok"),
    maybeFingerprint: Option.some("f"), used: { childCpuSeconds: 0, compiles: 2, usage: [] }, others: [write], maybeListed: Option.some([{ machine: "c" }]),
  })
})

// Compile-only cases: what a step changes has to be its own task's fields, each of the type it has there.
export const changes = () => {
  reporting.code({ ...checking, run: function* ({ fields }) {
    if (fields.machine === "a") return Workflow.outcome("failed")
    if (fields.machine === "b") return pipe(Workflow.outcome("checked"), Workflow.withFields({ state: "done", tries: 1 }))
    if (fields.machine === "c") return pipe(Workflow.outcome("checked"), Workflow.withFields({ ...fields, size: { files: 1, note: null } }))
    return pipe(Workflow.outcome(fields.state === "open" ? "failed" : "checked"), Workflow.withNote("ok"), Workflow.withFields({ names: [...fields.names, "d"] }))
  } })
  const helper = function* (): Effect.fn.Return<Workflow.StepOutcome<"checked", typeof Report.fields.Type>> { return Workflow.outcome("checked") }
  reporting.code({ ...checking, run: function* () { return pipe(yield* Effect.gen(helper), Workflow.withFields({ machine: "a" })) } })
  // @ts-expect-error the step has no such end state
  reporting.code({ ...checking, run: function* () { return Workflow.outcome("chekced") } })
  // @ts-expect-error the task has no such field
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ machin: "a" })) } })
  // @ts-expect-error the task has only one of these fields
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ machine: "a", other: 1 })) } })
  // @ts-expect-error the field holds a text
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ machine: 1 })) } })
  // @ts-expect-error the field has no such value
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ state: "gone" })) } })
  // @ts-expect-error part of a field is missing
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ size: { files: 1 } })) } })
  // @ts-expect-error a field set to nothing is no way to leave it as it was
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ machine: undefined })) } })
  // @ts-expect-error a wrong field stays wrong when a right one follows it
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withFields({ machine: 1 }), Workflow.withFields({ names: [] })) } })
  // @ts-expect-error fields nobody named can't be checked
  reporting.code({ ...checking, run: function* () { const some: Record<string, unknown> = {}; return pipe(Workflow.outcome("checked"), Workflow.withFields(some)) } })
  // @ts-expect-error nor can fields that may be missing
  reporting.code({ ...checking, run: function* () { const some: Partial<typeof Report.fields.Type> = {}; return pipe(Workflow.outcome("checked"), Workflow.withFields(some)) } })
  // @ts-expect-error an item of the list lacks fields its task needs
  reporting.code({ ...checking, run: function* () { return pipe(Workflow.outcome("checked"), Workflow.withListed([{ machine: "a" }])) } })
  const timed = { ...Workflow.WORKFLOW_DEFAULTS, name: "timed", task: Report, budgets: { agents: 0, cpu: 1 }, endStates: ["done"], steps: () => ({}), lines: [] } as const
  Workflow.make({ ...timed, events: { tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1, turnFields: Workflow.turnWith({ machine: "a", tries: 1 }) } } })
  // @ts-expect-error a timer's turn names a field the task hasn't
  Workflow.make({ ...timed, events: { tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1, turnFields: Workflow.turnWith({ machin: "a" }) } } })
  // @ts-expect-error a timer's turn gives a field another type
  Workflow.make({ ...timed, events: { tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 1, turnFields: Workflow.turnWith({ machine: 1 }) } } })
  // @ts-expect-error the step has no such outcome to label
  Workflow.withOutcomeLabels(check, { gone: "Gone" })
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
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "incomplete", task, budgets: { agents: 0, cpu: 1 },
    endStates: ["finished"], events: { manual: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: () => ({ check }),
    lines: [{ ...Workflow.LINE_DEFAULTS, from: { event: "manual" }, to: { step: "check" } }],
  })).toThrow("end state yes of step check has nowhere to go")
})
