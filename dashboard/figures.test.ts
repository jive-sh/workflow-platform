import { describe, expect, test } from "bun:test"
import type { WorkflowGraph } from "../src/graph"
import { figuresOf, type FiguresInput, type StepStatsResult, waitsOf } from "./figures"

/** A workflow shaped like Match a function: a sub-workflow step with an agent inside, an agent step and a code step. */
const graph: WorkflowGraph = {
  name: "matchAFunction",
  endStates: ["behaves", "no progress"],
  budgets: { agents: 4, cpu: 8 },
  events: [{ id: "task", kind: "task" }],
  steps: [
    { id: "decompile", kind: "workflow", endStates: ["matched", "no progress"], workflow: { name: "decompile" } },
    { id: "learnFromBlocked", kind: "agent", endStates: ["found something new", "nothing new"], access: { services: ["AgentRunner"] } },
    { id: "build", kind: "workflow", endStates: ["built"], workflow: { name: "build" } },
  ],
  lines: [
    { id: "event.task>step.decompile", from: { event: "task" }, to: { step: "decompile" } },
    { id: "learn>decompile", from: { step: "learnFromBlocked", endState: "found something new" }, to: { step: "decompile" } },
    { id: "decompile>learn", from: { step: "decompile", endState: "no progress" }, to: { step: "learnFromBlocked" } },
    { id: "decompile>build", from: { step: "decompile", endState: "matched" }, to: { step: "build" } },
    { id: "build>end", from: { step: "build", endState: "built" }, to: { end: "behaves" } },
    { id: "learn>end", from: { step: "learnFromBlocked", endState: "nothing new" }, to: { end: "no progress" } },
  ],
}
const innerGraph = (name: string, kind: "agent" | "code"): WorkflowGraph => ({
  name,
  endStates: ["done"],
  budgets: { agents: 1, cpu: 1 },
  events: [{ id: "task", kind: "task" }],
  steps: [{ id: name, kind, endStates: ["done"] }],
  lines: [],
})
const innerGraphs = new Map([
  ["decompile", innerGraph("decompile", "agent")],
  ["build", innerGraph("build", "code")],
])
const names: Readonly<Record<string, string>> = { decompile: "Decompile", learnFromBlocked: "Learn from blocked", build: "Build" }

const stats = (input: { readonly tokens: number; readonly costUsd: number; readonly wallSeconds: number; readonly median: number; readonly calls?: number; readonly running?: number }): StepStatsResult => ({
  calls: input.calls ?? 10,
  running: input.running ?? 0,
  endStates: [],
  spend: { fresh: input.tokens - 100, cacheWrite: 0, cacheRead: 0, output: 100, costUsd: input.costUsd },
  wallSeconds: input.wallSeconds,
  perTask: { wallSeconds: { median: input.median, p90: input.median * 2 } },
})

const base: FiguresInput = {
  metric: "tasks",
  graph,
  innerGraphs,
  counts: {
    lines: [
      { line: "event.task>step.decompile", tasks: 5 },
      { line: "learn>decompile", tasks: 2 },
      { line: "decompile>learn", tasks: 1 },
    ],
    steps: [
      { step: "decompile", tasks: 40 },
      { step: "build", tasks: 3 },
    ],
    ends: [{ end: "behaves", tasks: 12 }],
  },
  stats: new Map([
    ["decompile", stats({ tokens: 1_600_000, costUsd: 2.5, wallSeconds: 3600, median: 120 })],
    ["learnFromBlocked", stats({ tokens: 300_000, costUsd: 0.4, wallSeconds: 60, median: 8 })],
    ["build", stats({ tokens: 0, costUsd: 0, wallSeconds: 300, median: 20 })],
  ]),
  waits: new Map([["decompile", { median: 7_000, longest: 34_000 }]]),
  stepName: (step) => names[step] ?? step,
  dark: true,
}

describe("the figures of each metric", () => {
  test("tasks: each step's tasks, each queue's tasks over all the lines into it, and each end state's", () => {
    const { badges, pie } = figuresOf(base)
    expect(badges.steps).toEqual({ decompile: "40 running", learnFromBlocked: "0 running", build: "3 running" })
    // Decompile's queue is both lines into it: 5 arriving and 2 sent back.
    expect(badges.queues).toEqual({ decompile: "7 queued", learnFromBlocked: "1 queued", build: "0 queued" })
    expect(badges.ends).toEqual({ behaves: "12" })
    expect(pie).toContain("Tasks in each step now")
    expect(pie).toContain("Decompile")
  })

  test("a step waiting for model capacity shows Blocked on each metric until it can run again", () => {
    const counts = { ...base.counts, steps: [{ step: "learnFromBlocked", tasks: 0, blockedReason: "All models are busy." }] }
    for (const metric of ["tasks", "time", "tokens", "cost"] as const) {
      expect(figuresOf({ ...base, counts, metric }).badges.steps["learnFromBlocked"]).toStartWith("Blocked")
      expect(figuresOf({ ...base, metric }).badges.steps["learnFromBlocked"]).not.toContain("Blocked")
    }
  })

  test("a manual entry counts once alongside the step's declared inputs, even after an input is removed", () => {
    const counts = { ...base.counts, lines: [...base.counts.lines, { line: "manual>step.decompile", tasks: 3 }] }
    expect(figuresOf({ ...base, counts }).badges.queues["decompile"]).toBe("10 queued")
    const single = { ...graph, lines: graph.lines.filter((line) => line.id !== "learn>decompile") }
    expect(figuresOf({ ...base, graph: single, counts }).badges.queues["decompile"]).toBe("8 queued")
  })

  test("time: the median per task on each step that finished a run, and how long its queue has waited", () => {
    const { badges, pie } = figuresOf({ ...base, metric: "time" })
    expect(badges.steps["decompile"]).toBe("median 2 min")
    expect(badges.steps["learnFromBlocked"]).toBe("median 8 s")
    expect(badges.queues).toEqual({ decompile: "waited median 7 s, longest 34 s" })
    expect(pie).toContain("Time spent in each step")
  })

  test("time: a step whose every run is still going has no median yet", () => {
    const running = new Map(base.stats)
    running.set("build", stats({ tokens: 0, costUsd: 0, wallSeconds: 0, median: 0, calls: 2, running: 2 }))
    expect(figuresOf({ ...base, metric: "time", stats: running }).badges.steps["build"]).toBeUndefined()
  })

  test("tokens and cost: only agent steps and sub-workflows with agents inside, and never a queue", () => {
    const tokens = figuresOf({ ...base, metric: "tokens" })
    expect(tokens.badges.steps).toEqual({ decompile: "1.6 M tokens", learnFromBlocked: "300 k tokens" })
    expect(tokens.badges.queues).toEqual({})
    expect(tokens.pie).toContain("Tokens by step")
    const cost = figuresOf({ ...base, metric: "cost" })
    expect(cost.badges.steps).toEqual({ decompile: "$2.50", learnFromBlocked: "$0.40" })
    expect(cost.pie).toContain("Cost by step")
  })

  test("the pie says so when nothing has been spent yet", () => {
    const idle = new Map([...base.stats].map(([step]) => [step, stats({ tokens: 0, costUsd: 0, wallSeconds: 0, median: 0 })]))
    expect(figuresOf({ ...base, metric: "tokens", stats: idle }).pie).toContain("No agent step has spent tokens yet.")
  })
})

describe("how long a queue has waited", () => {
  test("the median and the longest wait, or nothing for an empty queue", () => {
    expect(waitsOf([1_000, 4_000, 9_000], 10_000)).toEqual({ median: 6_000, longest: 9_000 })
    expect(waitsOf([], 10_000)).toBeUndefined()
  })
})
