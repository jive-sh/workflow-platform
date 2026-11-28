import { describe, expect, test } from "bun:test"
import { lineIdOf, problemsOf, type WorkflowGraph } from "./graph"

const line = (from: WorkflowGraph["lines"][number]["from"], to: WorkflowGraph["lines"][number]["to"]) => ({ id: lineIdOf({ from, to }), from, to })

const valid: WorkflowGraph = {
  name: "review",
  endStates: ["approved", "rejected"],
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok", "bad"] }],
  lines: [
    line({ event: "arrive" }, { step: "check" }),
    line({ step: "check", endState: "ok" }, { end: "approved" }),
    line({ step: "check", endState: "bad" }, { end: "rejected" }),
  ],
  budgets: { agents: 0, cpu: 1 },
}

describe("problemsOf", () => {
  test("a complete graph has none", () => {
    expect(problemsOf(valid)).toEqual([])
  })

  const cases: Array<{ readonly name: string; readonly graph: WorkflowGraph; readonly problem: string }> = [
    {
      name: "an end state with nowhere to go",
      graph: { ...valid, lines: valid.lines.slice(0, 2) },
      problem: "end state bad of step check has nowhere to go",
    },
    {
      name: "a line into an unknown end state",
      graph: { ...valid, lines: [...valid.lines.slice(0, 2), line({ step: "check", endState: "bad" }, { end: "lost" })] },
      problem: "line step.check.bad>end.lost enters unknown workflow end state lost",
    },
    {
      name: "a step no line enters",
      graph: { ...valid, lines: valid.lines.slice(1) },
      problem: "step check has no line into it",
    },
    {
      name: "a list whose tasks that leave it end nowhere",
      graph: { ...valid, events: [...valid.events, { id: "listed", kind: "list", key: "item", leftAs: "gone" }], lines: [...valid.lines, line({ event: "listed" }, { end: "approved" })] },
      problem: "event listed ends a task that left its list in gone, which is not an end state of the workflow",
    },
    {
      name: "a list no step syncs",
      graph: { ...valid, events: [...valid.events, { id: "listed", kind: "list", key: "item", leftAs: "rejected" }], lines: [...valid.lines, line({ event: "listed" }, { end: "approved" })] },
      problem: "list event listed has no step that syncs it",
    },
    {
      name: "a step syncing an event that is no list",
      graph: { ...valid, steps: [{ id: "check", kind: "code", endStates: ["ok", "bad"], syncs: "arrive" }] },
      problem: "step check syncs arrive, which is not a list event of the workflow",
    },
  ]
  test.each(cases)("finds $name", ({ graph, problem }) => {
    expect(problemsOf(graph)).toContain(problem)
  })
})
