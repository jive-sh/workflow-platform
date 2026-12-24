import { expect, test } from "bun:test"
import { activityGraph } from "./activity-graph"
import { routesAt, routesToHighlight, traceRoutes } from "./activity-lines"

test("neighboring outcomes with the same text and destination trace only their own queue", () => {
  const { routes } = activityGraph({
    id: "review", title: "Review", inputs: [],
    steps: [{ id: "check", title: "Check", description: "", kind: "code" }],
    ends: [{ id: "done", title: "Done" }],
    edges: [
      { id: "a>b", from: "check", to: "done", guard: "Complete" },
      { id: "a:b", from: "check", to: "done", guard: "Complete" },
      { id: "again", from: "check", to: "check", guard: "Retry" },
    ],
  })
  const index = traceRoutes(routes)
  const source = "node:check"
  const first = index.outcome({ source, edge: "a>b" })
  const second = index.outcome({ source, edge: "a:b" })
  expect(first).toEqual([routes[0]!])
  expect(second).toEqual([routes[1]!])
  expect(first).toBe(index.at("line:a>b"))
  expect(second).toBe(index.at("line:a:b"))
  expect(index.at(source)).toEqual(routes)
  expect(index.outcome({ source, edge: "again" })).toEqual([routes[2]!])
  const shared = index.at("merge:done")
  expect(shared).toEqual([...first, ...second])
  expect(index.at("node:done")).toEqual(shared)
  expect(routesToHighlight(shared, first)).toEqual(first)
  expect(routesToHighlight(second, first)).toEqual(second)

  const wires = [first, second].map(([route], i) => ({
    link: route![0]!, points: [{ x: i * 20, y: 0 }, { x: i * 20, y: 50 }],
  }))
  for (const scale of [0.2, 1, 4]) {
    expect(routesAt(wires, routes, { x: 0, y: 12 }, scale, shared)).toEqual(first)
    expect(routesAt(wires, routes, { x: 20, y: 12 }, scale, first)).toEqual(second)
  }
})

test("each implicit Finished outcome selects its own exit even when two leaves share the last wire", () => {
  const { routes } = activityGraph({
    id: "legacy", title: "Legacy", inputs: [{ id: "start", name: "enqueue" }],
    steps: ["one", "two"].map(id => ({ id, title: id, description: "", kind: "code" as const })),
    edges: [{ id: "entry", from: "start", to: "one" }],
  })
  const index = traceRoutes(routes)
  const one = index.outcome({ source: "node:one", edge: undefined })
  const two = index.outcome({ source: "node:two", edge: undefined })
  expect(one).toHaveLength(1)
  expect(two).toHaveLength(1)
  expect(one[0]![0]!.from).toBe("node:one")
  expect(two[0]![0]!.from).toBe("node:two")
  expect(index.at("node:one")).toEqual([...index.at("line:entry"), ...one])
  expect(index.at("finished")).toEqual([...one, ...two])
  expect(routesToHighlight(index.at("stop"), one)).toEqual(one)
})
