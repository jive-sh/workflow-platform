import { describe, expect, test } from "bun:test"
import { computeResourcesOf, lineIdOf, problemsOf, type WorkflowGraph } from "./graph"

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
  const check = valid.steps[0]!
  const declaring = { ...valid, resources: { source: { provider: "git-host", type: "repository" } } }
  cases.push(
    {
      name: "a step using a resource of a workflow that declares none",
      graph: { ...valid, steps: [{ ...check, access: { services: [], resources: ["source"] } }] },
      problem: "step check uses the resource source, which the workflow does not declare",
    },
    {
      name: "a step using a resource the workflow does not declare, beside one it does",
      graph: { ...declaring, steps: [{ ...check, access: { services: [], resources: ["source", "board"] } }] },
      problem: "step check uses the resource board, which the workflow does not declare",
    },
    {
      name: "a step using a name every object has",
      graph: { ...declaring, steps: [{ ...check, access: { services: [], resources: ["toString"] } }] },
      problem: "step check uses the resource toString, which the workflow does not declare",
    },
    {
      name: "a resource Convex could not store",
      graph: { ...valid, resources: { $source: { provider: "git-host", type: "repository" } } },
      problem: "resource $source has a name that is not a letter followed by letters, digits and underscores",
    },
    {
      name: "a step on two compute worker resources",
      graph: {
        ...valid,
        resources: { small: { provider: "compute", type: "worker" }, large: { provider: "compute", type: "worker" } },
        steps: [{ ...check, access: { services: [], resources: ["small", "large"] } }],
      },
      problem: "step check uses more than one compute worker resource",
    },
    {
      name: "a resource of no type",
      graph: { ...valid, resources: { source: { provider: "git-host", type: "" } } },
      problem: "resource source names no provider or no type",
    },
  )
  test("a step using a declared resource has none", () => {
    expect(problemsOf({ ...declaring, steps: [{ ...check, access: { services: [], resources: ["source"] } }] })).toEqual([])
  })

  test.each(cases)("finds $name", ({ graph, problem }) => {
    expect(problemsOf(graph)).toContain(problem)
  })
})

describe("computeResourcesOf", () => {
  const check = valid.steps[0]!
  test("names each compute worker resource with the code and agent steps that use it, and no other resource", () => {
    const graph: WorkflowGraph = {
      ...valid,
      resources: { machines: { provider: "compute", type: "worker" }, source: { provider: "git-host", type: "repository" } },
      steps: [
        { ...check, access: { services: [], resources: ["machines", "source"] } },
        { id: "child", kind: "workflow", endStates: ["ok"], access: { services: [], resources: ["machines"] } },
        { id: "plain", kind: "code", endStates: ["ok"] },
      ],
    }
    expect(computeResourcesOf(graph)).toEqual([{ resource: "machines", steps: ["check"] }])
  })
  test("is empty for a workflow that declares none", () => {
    expect(computeResourcesOf(valid)).toEqual([])
  })
})
