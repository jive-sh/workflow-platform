import { expect, test } from "bun:test"
import { activityGraph, decisionGeometry, decisionWidth, layoutActivity, mergeGeometry } from "./activity-graph"
import { routesAt } from "./activity-lines"

test.each([
  { outputs: 2, width: 216, height: 300, tips: [54, 162] },
  { outputs: 3, width: 324, height: 248, tips: [54, 162, 270] },
  { outputs: 6, width: 648, height: 248, tips: [54, 162, 270, 378, 486, 594] },
])("the $outputs-answer outline matches the measured shoulders, sides and tips", ({ outputs, width, height, tips }) => {
  const { points } = decisionGeometry(outputs, { width, height })
  expect(points.slice(0, -5)).toEqual([
    { x: 0, y: height - 54 },
    ...tips.flatMap(x => [{ x, y: height }, { x: x + 54, y: height - 54 }]),
  ])
  expect(points.slice(-5)).toEqual([
    { x: width, y: 54 },
    { x: width / 2 + 54, y: 54 },
    { x: width / 2, y: 0 },
    { x: width / 2 - 54, y: 54 },
    { x: 0, y: 54 },
  ])
  const merge = mergeGeometry(outputs)
  expect(decisionGeometry(outputs, merge).points).toEqual(merge.points.map(({ x, y }) => ({ x, y: merge.height - y })))
})

test("a longer question widens the body, then adds wrapped lines without moving the shoulders", () => {
  const widthFor = (questionWidth: number) => decisionWidth({ outputs: 2, cardWidth: 308, questionWidth })
  expect(widthFor(48)).toBe(84)
  expect(widthFor(432)).toBe(160)
  expect(widthFor(1200)).toBe(308)
  const width = decisionWidth({ outputs: 2, cardWidth: 138, questionWidth: 1200 })
  expect(width).toBe(136)
  const short = decisionGeometry(2, { width, height: 138 })
  const wrapped = decisionGeometry(2, { width, height: 228 })
  expect(wrapped.points.slice(-5)).toEqual(short.points.slice(-5))
  expect(wrapped.points.slice(0, -5)).toEqual(short.points.slice(0, -5).map(({ x, y }) => ({ x, y: y + 90 })))
  expect(decisionWidth({ outputs: 6, cardWidth: 138, questionWidth: 48 })).toBe(252)
})

for (const outputs of [2, 3, 4, 5, 6, 8, 16]) {
  test(`each of ${outputs} answers leaves its own tip and enters its measured label before a shared end`, async () => {
    const question = "Which team should review this change first, and which required checks are still outstanding?"
    const guards = Array.from({ length: outputs }, (_, index) => index === 0
      ? "Failed because a required check did not finish before the review deadline"
      : "Team " + index)
    const edges = guards.map((guard, index) => ({ id: "answer" + index, from: "review", to: "closed", guard }))
    const { nodes, connections, routes } = activityGraph({
      id: "release", title: "Release", inputs: [],
      steps: [{ id: "review", title: "Review", description: "", kind: "human", question }],
      ends: [{ id: "closed", title: "Closed" }], edges,
    })
    expect(nodes.get("decision:review")).toMatchObject({ kind: "decision", outputs, step: { question } })
    const width = decisionWidth({ outputs, questionWidth: 528, cardWidth: 308 })
    const height = width / outputs + 88
    const { points } = decisionGeometry(outputs, { width, height })
    const boxes = Array.from(nodes.keys(), id => {
      if (id === "decision:review") return { id, width, height }
      if (id === "merge:closed") return { id, width: 16 * outputs, height: 24 }
      if (id === "line:answer0") return { id, width: 132, height: 84 }
      return { id, width: 78, height: 24 }
    })
    const layout = await layoutActivity({ boxes, connections })
    const decision = layout.children!.find(box => box.id === "decision:review")!
    const entry = layout.edges!.find(edge => edge.targets.includes("in:decision:review"))!.sections![0]!
    expect(entry.endPoint.x).toBeCloseTo(decision.x! + width / 2)
    expect(entry.endPoint.y).toBeCloseTo(decision.y!)
    const approach = entry.bendPoints?.at(-1) ?? entry.startPoint
    expect(approach.x).toBeCloseTo(entry.endPoint.x)
    expect(approach.y).toBeLessThan(entry.endPoint.y)
    const exits = layout.edges!.filter(edge => edge.sources[0]!.startsWith("decision-out:"))
    expect(exits).toHaveLength(outputs)
    const wires = exits.map(edge => {
      const link = connections[Number(edge.id.slice("path:".length))]!
      const section = edge.sections![0]!
      return { link, points: [section.startPoint, ...section.bendPoints ?? [], section.endPoint] }
    })
    for (const [index, edge] of edges.entries()) {
      const id = "line:" + edge.id
      expect(nodes.get(id)).toMatchObject({ label: edge.guard, terminal: true, unique: false })
      const label = layout.children!.find(box => box.id === id)!
      const wire = wires.find(line => line.link.to === id)!
      expect(wire.link.arrow).toBe(true)
      const tip = points[index * 2 + 1]!
      const start = wire.points[0]!
      expect(start.x).toBeCloseTo(decision.x! + tip.x)
      expect(start.y).toBeCloseTo(decision.y! + tip.y)
      expect(wire.points[1]!.x).toBeCloseTo(start.x)
      expect(wire.points[1]!.y).toBeGreaterThan(start.y)
      expect(wire.points.at(-1)!.x).toBeCloseTo(label.x! + label.width! / 2)
      expect(wire.points.at(-1)!.y).toBeCloseTo(label.y!)
      expect(wire.points.at(-2)!.x).toBeCloseTo(wire.points.at(-1)!.x)
      expect(wire.points.at(-2)!.y).toBeLessThan(label.y!)
      expect(routesAt(wires, routes, start, 1, [])).toEqual([routes[index]!])
    }
  })
}

test("a failure route gets a tip alongside repeated destinations and unlabelled alternatives", () => {
  const { nodes, connections } = activityGraph({
    id: "release", title: "Release", inputs: [],
    steps: [{ id: "review", title: "Review", description: "", kind: "code" }],
    ends: [{ id: "done", title: "Done" }, { id: "failed", title: "Failed" }],
    edges: [
      { id: "approved", from: "review", to: "done", guard: "Approved" },
      { id: "skipped", from: "review", to: "done" },
      { id: "error", from: "review", to: "failed", guard: "failed" },
    ],
  })
  expect(nodes.get("decision:review")).toMatchObject({ outputs: 3 })
  expect(nodes.get("line:skipped")).toMatchObject({ label: "Done" })
  expect(nodes.get("line:error")).toMatchObject({ label: "failed" })
  expect(connections.filter(link => link.from === "decision:review").map(link => link.to))
    .toEqual(["line:approved", "line:skipped", "line:error"])
})
