import { expect, test } from "bun:test"
import { activityGraph } from "./activity-graph"
import { routesAt } from "./activity-lines"

test("eight failure paths meet at one merge and keep separate labels and hover routes", () => {
  const steps = ["calibrate", "classify", "draft", "choose", "retire", "ab", "judge", "install"]
  const failures = steps.map(from => ({ id: from + "Fails", from, to: "failed", guard: "failed" }))
  const { nodes, connections, routes } = activityGraph({
    id: "refinement", title: "Skill refinement", inputs: [],
    steps: steps.map(id => ({ id, title: id, description: "", kind: "code" as const })),
    ends: [{ id: "failed", title: "Failed" }],
    edges: failures,
  })

  expect([...nodes.values()].filter(node => node.kind === "merge")).toEqual([{ kind: "merge", inputs: 8 }])
  const stem = connections.filter(link => link.from === "merge:failed" || link.to === "node:failed")
  expect(stem).toEqual([{ from: "merge:failed", to: "node:failed", arrow: true }])
  const arrivals = connections.filter(link => link.to === "merge:failed")
  expect(arrivals).toHaveLength(failures.length)
  const lines = arrivals.map((link, index) => ({
    link, points: [{ x: index * 20, y: 0 }, { x: index * 20, y: 40 }],
  }))
  const shared = { link: stem[0]!, points: [{ x: 70, y: 60 }, { x: 70, y: 100 }] }
  expect(routesAt([shared], routes, { x: 70, y: 80 }, 1, [])).toEqual(routes)
  for (const edge of failures) {
    const label = "line:" + edge.id
    expect(nodes.get(label)).toMatchObject({ kind: "line", edge, terminal: true, unique: false })
    const line = lines.find(({ link }) => link.from === label)!
    const hovered = routesAt(lines, routes, line.points[0]!, 1, [])
    expect(hovered).toHaveLength(1)
    expect(hovered[0]!.map(link => link.from)).toEqual(["node:" + edge.from, label, "merge:failed"])
    expect(hovered[0]!.at(-1)).toBe(stem[0])
  }
})

test("merge by end ID even when one decision has multiple exits and end titles match", () => {
  const { nodes, connections, routes } = activityGraph({
    id: "review", title: "Review", inputs: [],
    steps: [{ id: "check", title: "Check", description: "", kind: "code" }],
    ends: [{ id: "rejected", title: "Closed" }, { id: "cancelled", title: "Closed" }],
    edges: [
      { id: "expired", from: "check", to: "rejected", guard: "Expired" },
      { id: "invalid", from: "check", to: "rejected", guard: "Invalid" },
      { id: "cancel", from: "check", to: "cancelled", guard: "Expired" },
    ],
  })

  expect(nodes.get("merge:rejected")).toEqual({ kind: "merge", inputs: 2 })
  expect(nodes.has("merge:cancelled")).toBe(false)
  expect(nodes.get("line:cancel")).toMatchObject({ terminal: true, unique: true })
  expect(connections).toContainEqual({ from: "line:cancel", to: "node:cancelled", arrow: true })
  for (const id of ["expired", "invalid"]) {
    const route = routes.find(path => path.some(link => link.to === "line:" + id))!
    expect(route.map(link => link.to)).toEqual(["decision:check", "line:" + id, "merge:rejected", "node:rejected"])
  }
})
