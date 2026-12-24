import { expect, test } from "bun:test"
import type { ActivityWorkflow } from "../src/activity"
import { jev } from "../src/activity"
import { effectDetail, modelDetail } from "./activity-card"
import { activityGraph, followEntry, layoutActivity, mergeGeometry } from "./activity-graph"
import { routesAt, routesToHighlight } from "./activity-lines"
import { durationText, taskCount, timing, usageLine } from "./activity-readings"

const workflow: ActivityWorkflow = {
  id: "reply", title: "Reply",
  inputs: [{ id: "in", name: "event", resource: "room", eventTypes: ["mention"] }],
  steps: [
    { id: "draft", title: "Draft", description: "Write", kind: "agent",
      effects: [{ op: "action", name: "counterSign", resource: "ledger" }] },
    { id: "review", title: "Review", description: "Review", kind: "human", question: "Accept?" },
    { id: "finish", title: "Post", description: "Submit", kind: "code" },
  ],
  ends: [{ id: "done", title: "Done" }],
  edges: [
    { id: "begin", from: "in", to: "draft" },
    { id: "check", from: "draft", to: "review" },
    { id: "again", from: "review", to: "draft", guard: "Revise" },
    { id: "accept", from: "review", to: "finish", guard: "Yes" },
    { id: "cancel", from: "review", to: "done", guard: "Cancel" },
    { id: "exit", from: "finish", to: "done" },
  ],
}

test("every route including loops gets an inline label between the decision and its destination", async () => {
  const { nodes, connections, routes } = activityGraph(workflow)
  expect(nodes.get("line:again")).toMatchObject({ kind: "line", edge: { guard: "Revise" } })
  expect(nodes.get("decision:review")).toMatchObject({ kind: "decision", step: { question: "Accept?" } })
  expect(nodes.get("node:draft")).toMatchObject({ step: { effects: [{ op: "action", name: "counterSign", resource: "ledger" }] } })
  expect(connections).toContainEqual({ from: "decision:review", to: "line:again", arrow: true })
  expect(connections).toContainEqual({ from: "line:again", to: "merge:draft", arrow: true })
  expect(connections).toContainEqual({ from: "merge:draft", to: "node:draft", arrow: true })
  const retry = routes.find(route => route.some(link => link.to === "line:again"))!
  expect(retry.map(link => link.from)).toEqual(["node:review", "decision:review", "line:again", "merge:draft"])
  expect(retry.at(-1)?.to).toBe("node:draft")
  const boxes = Array.from(nodes.keys(), id => ({ id, width: 132, height: 50 }))
  const layout = await layoutActivity({ boxes, connections })
  expect(layout.edges).toHaveLength(connections.length)
  const top = (id: string) => layout.children!.find(box => box.id === id)!.y!
  expect(top("node:in")).toBeLessThan(top("merge:draft"))
  expect(top("node:draft")).toBeLessThan(top("node:review"))
  expect(top("node:review")).toBeLessThan(top("decision:review"))
  for (const edge of layout.edges ?? []) expect(edge.sections).toHaveLength(1)
  for (const edge of workflow.edges) {
    const box = layout.children!.find(child => child.id === "line:" + edge.id)!
    const before = layout.edges!.find(line => line.targets.includes("in:" + box.id))!.sections![0]!
    const after = layout.edges!.find(line => line.sources.includes("out:" + box.id))!.sections![0]!
    expect(before.endPoint).toEqual({ x: box.x! + 66, y: box.y! })
    expect(after.startPoint).toEqual({ x: box.x! + 66, y: box.y! + 50 })
  }
})

test("entering an ELK decision stem traces every exit until the pointer follows one branch", async () => {
  const { nodes, connections, routes } = activityGraph(workflow)
  const boxes = Array.from(nodes.keys(), id => ({ id, width: 132, height: 50 }))
  const layout = await layoutActivity({ boxes, connections })
  const lines = layout.edges!.map(edge => {
    const link = connections[Number(edge.id.slice("path:".length))]!
    const section = edge.sections![0]!
    return { link, points: [section.startPoint, ...section.bendPoints ?? [], section.endPoint] }
  })
  const exits = lines.filter(line => line.link.from === "decision:review")
  const choices = routes.filter(route => route[0]!.from === "node:review")
  expect(exits).toHaveLength(3)
  expect(choices).toHaveLength(3)
  const entry = lines.find(line => line.link.to === "decision:review")!
  const tip = entry.points.at(-1)!
  const stem = { x: tip.x, y: (tip.y + entry.points.at(-2)!.y) / 2 }
  for (const order of [lines, lines.toReversed()]) {
    const shared = routesToHighlight(routesAt(order, routes, stem, 1, []), [])
    expect(shared).toEqual(choices)
    for (const exit of exits) {
      const branch = routesAt(order, routes, exit.points[0]!, 1, shared)
      expect(branch).toEqual([choices.find(route => route.includes(exit.link))!])
      expect(routesAt(order, routes, exit.points.at(-1)!, 1, branch)).toEqual(branch)
      const hits = routesAt(order, routes, stem, 1, branch)
      expect(hits).toEqual(choices)
      expect(routesToHighlight(hits, branch)).toEqual(branch)
    }
  }
})

test("the pointer follows the selected route through a crossing and can leave it at any zoom", () => {
  const { routes } = activityGraph(workflow)
  const retry = routes.find(route => route.some(link => link.from === "line:again"))!
  const across = routes.find(route => route.some(link => link.from === "line:accept"))!
  const vertical = { link: retry[2]!, points: [{ x: 20, y: 0 }, { x: 20, y: 80 }, { x: 70, y: 80 }] }
  const horizontal = { link: across[1]!, points: [{ x: 0, y: 40 }, { x: 80, y: 40 }] }
  for (const scale of [0.2, 1, 4]) {
    const lines = [horizontal, vertical]
    expect(routesAt(lines, routes, { x: 20, y: 40 }, scale, [retry])).toEqual([retry])
    expect(routesAt(lines, routes, { x: 20 + 0.5 / scale, y: 40 }, scale, [retry])).toEqual([retry])
    expect(routesAt(lines, routes, { x: 45, y: 40 }, scale, [retry])).toEqual([across])
    expect(routesAt(lines, routes, { x: 50, y: 80 }, scale, [])).toEqual([retry])
    expect(routesAt(lines, routes, { x: 50, y: 80 + 8 / scale }, scale, [retry])).toEqual([])
    const overlap = { link: across[1]!, points: [{ x: 60, y: 80 }, { x: 30, y: 80 }] }
    const shared = routesAt([vertical, overlap], routes, { x: 45, y: 80 + 1 / scale }, scale, [])
    expect(shared).toEqual([retry, across])
    expect(routesAt([vertical, overlap], routes, { x: 65, y: 80 }, scale, shared)).toEqual([retry])
    const parallel = { ...overlap, points: [{ x: 30, y: 82 }, { x: 60, y: 82 }] }
    expect(routesAt([vertical, parallel], routes, { x: 45, y: 81 }, scale, [])).toHaveLength(1)
  }
})

for (const count of [2, 3, 4, 5, 6, 8, 16]) {
  test(`a merge with ${count} alternatives has one arrow per peak and a single centered outlet`, async () => {
    const { width, height, points } = mergeGeometry(count)
    expect(height).toBe(mergeGeometry(2).height)
    const unit = height / 3
    expect(width).toBe(2 * unit * count)
    expect(points).toHaveLength(2 * count + 6)
    for (let i = 0; i <= 2 * count; i++) {
      expect(points[i]).toEqual({ x: i * unit, y: i % 2 === 0 ? unit : 0 })
    }
    expect(points.slice(-5)).toEqual([
      { x: width, y: 2 * unit },
      { x: width / 2 + unit, y: 2 * unit },
      { x: width / 2, y: height },
      { x: width / 2 - unit, y: 2 * unit },
      { x: 0, y: 2 * unit },
    ])

    const inputs = Array.from({ length: count }, (_, i) => "line:" + i)
    const boxes = [...inputs, "node:last"].map(id => ({ id, width: 110, height: 40 }))
    boxes.push({ id: "merge:last", width, height })
    const connections = inputs.map(from => ({ from, to: "merge:last", arrow: true }))
    connections.push({ from: "merge:last", to: "node:last", arrow: true })
    const layout = await layoutActivity({ boxes, connections })
    const merge = layout.children!.find(box => box.id === "merge:last")!
    for (const [index, input] of inputs.entries()) {
      const arrow = layout.edges!.find(edge => edge.sources.includes("out:" + input))!.sections![0]!
      const peak = points[2 * index + 1]!
      expect(arrow.endPoint).toEqual({ x: merge.x! + peak.x, y: merge.y! + peak.y })
      const previous = arrow.bendPoints?.at(-1) ?? arrow.startPoint
      expect(previous.x).toBeCloseTo(arrow.endPoint.x)
      expect(previous.y).toBeLessThan(arrow.endPoint.y)
    }
    const outlets = layout.edges!.filter(edge => edge.sources.includes("out:merge:last"))
    expect(outlets).toHaveLength(1)
    const outlet = outlets[0]!.sections![0]!
    expect(outlet.startPoint).toEqual({ x: merge.x! + width / 2, y: merge.y! + height })
    const next = outlet.bendPoints?.[0] ?? outlet.endPoint
    expect(next.x).toBeCloseTo(outlet.startPoint.x)
    expect(next.y).toBeGreaterThan(outlet.startPoint.y)
  })
}

test("a diagram without a named end uses the whole workflow completion count exactly once", () => {
  const { nodes } = activityGraph({ ...workflow, ends: [], edges: workflow.edges.slice(0, 4) })
  expect([...nodes.values()].filter(node => node.kind === "finished")).toHaveLength(1)
})

const stats = { total: 60000, p50: 0, p90: 0.1, p99: 1000 }

test("the first live snapshot and filters follow the start until a manual pan", () => {
  expect(followEntry({ previous: undefined, current: 0 })).toBe(true)
  expect(followEntry({ previous: 123, current: 123 })).toBe(true)
  expect(followEntry({ previous: 123, current: 0 })).toBe(false)
  expect(followEntry({ previous: 0, current: 100 })).toBe(false)
})

test("a two-way decision and merge fit a phone without horizontal scrolling", async () => {
  const nodes = ["in", "first", "question", "left", "right", "a", "b", "l", "r", "merge", "last", "end"]
  const boxes = nodes.map(id => ({ id, width: ["first", "last"].includes(id) ? 308 : ["a", "b"].includes(id) ? 170 : 110, height: 40 }))
  const paths = { in: ["first"], first: ["question"], question: ["left", "right"], left: ["a"], right: ["b"], a: ["l"], b: ["r"], l: ["merge"], r: ["merge"], merge: ["last"], last: ["end"] }
  const connections = Object.entries(paths).flatMap(([from, targets]) => targets.map(to => ({ from, to, arrow: true })))
  const layout = await layoutActivity({ boxes, connections })
  expect(layout.width).toBeLessThanOrEqual(388)
})

test("the package supplies each verb, destination and event name, with dedicated symbols for calls and events", () => {
  const action = { op: "action", name: "counterSign", resource: "ledger" } as const
  expect(effectDetail(action)).toMatchObject({ symbol: "action", label: "counterSign", target: "ledger" })
  expect(effectDetail({ ...action, name: "archiveBatch" })).toMatchObject({ symbol: "action", label: "archiveBatch" })
  expect(effectDetail({ ...action, op: "event" })).toMatchObject({ symbol: "event", label: "counterSign", target: "ledger" })
  expect(effectDetail({ op: "enqueue", target: "Compute" })).toMatchObject({ symbol: "send", target: "Compute" })
})

test("classifier roles are distinct from generative provider preference", () => {
  expect(modelDetail(jev, 0).detail.description).toBe("TypeSafe · Decision model")
  expect(modelDetail({ icon: "openai", name: "GPT" }, 0).detail.description).toBe("OpenAI · First choice")
  expect(modelDetail({ icon: "anthropic", name: "Claude" }, 1).detail.description).toBe("Anthropic · Fallback 1")
  expect(modelDetail({ icon: "custom", name: "Model" }, 2).provider).toBe("custom")
})

test("the selected statistic travels with every figure, keeping zero distinct from missing", () => {
  expect(timing({ stats, stat: "p99" })).toBe("p99: 1s")
  expect(timing({ stats, stat: "total" })).toBe("Total: 1m")
  expect(timing({ stats, stat: "p50" })).toBe("p50: 0ms")
  expect(timing({ stats: null, stat: "p50" })).toBe("p50: Not measured")
  expect(durationText(59999)).toBe("1m")
  expect(durationText(3599999)).toBe("1h")
  expect(taskCount({ data: undefined, status: "queued" })).toBeUndefined()
})

test("usage identifies a specific subscription and window, preserving measured dollar precision", () => {
  const base = { model: "Jev", provider: "TypeSafe", stats }
  const row = { ...base, unit: "percent", subscription: "Team A", window: "5h" } as const
  expect(usageLine({ row, stat: "p90" })).toEqual({ model: "TypeSafe · Jev", account: "Team A · 5h", amount: "p90: 0.1%" })
  expect(usageLine({ row: { ...row, window: "7d" }, stat: "p90" }).account).toBe("Team A · 7d")
  expect(usageLine({ row: { ...base, unit: "usd" }, stat: "p90" }).amount).toBe("p90: $0.10")
})
