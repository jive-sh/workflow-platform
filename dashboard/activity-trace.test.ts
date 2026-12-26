import { expect, test } from "bun:test"
import { Option } from "effect"
import { alongLine } from "./activity-crossings"
import { activityGraph } from "./activity-graph"
import { drawLines, routeSelection, routesAt, routesToHighlight, traceRoutes } from "./activity-lines"

test("a selected path follows its queue across redraws and forgets removed branches", () => {
  const graph = (ids: string[]) => activityGraph({
    id: "review", title: "Review", inputs: [],
    steps: [{ id: "check", title: "Check", description: "", kind: "code" }],
    ends: [{ id: "done", title: "Done" }],
    edges: ids.map(id => ({ id, from: "check", to: "done", guard: "Complete" })),
  })
  const selection = routeSelection()
  const initial = graph(["a>b", "a:b"])
  const next = graph(["a:b", "a>b"])
  selection.select([initial.routes[0]!])
  expect(selection.restore(next.routes)[0]).toBe(next.routes[1]!)
  selection.select(next.routes)
  const single = graph(["a:b"])
  expect(selection.restore(single.routes)).toEqual(single.routes)
  expect(selection.restore(initial.routes)).toEqual([initial.routes[1]!])
  selection.select([])
  expect(selection.restore(next.routes)).toEqual([])
})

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
  const first = index.outcome({ source, maybeEdge: Option.some("a>b") })
  const second = index.outcome({ source, maybeEdge: Option.some("a:b") })
  expect(first).toEqual([routes[0]!])
  expect(second).toEqual([routes[1]!])
  expect(first).toBe(index.at("line:a>b"))
  expect(second).toBe(index.at("line:a:b"))
  expect(index.at(source)).toEqual(routes)
  expect(index.outcome({ source, maybeEdge: Option.some("again") })).toEqual([routes[2]!])
  const shared = index.at("merge:done")
  expect(shared).toEqual([...first, ...second])
  expect(index.at("node:done")).toEqual(shared)
  expect(routesToHighlight(shared, first)).toEqual(first)
  expect(routesToHighlight(second, first)).toEqual(second)

  const wires = [first, second].map(([route], i) => ({
    link: route![0]!, points: [{ x: i * 20, y: 0 }, { x: i * 20, y: 50 }].map(alongLine),
  }))
  for (const scale of [0.2, 1, 4]) {
    expect(routesAt(wires, routes, { x: 0, y: 12 }, scale, shared)).toEqual(first)
    expect(routesAt(wires, routes, { x: 20, y: 12 }, scale, first)).toEqual(second)
  }
})

/** As much of the page as drawing lines and pressing on them needs. */
class PageElement extends EventTarget {
  parentElement: PageElement | null = null
  onclick = (_event: { readonly target: PageElement }) => {}
  readonly ownerDocument = { createElementNS: () => ({ dataset: {}, classList: { toggle() {} }, append() {}, setAttribute() {} }) }
  closest() { return null }
  matches() { return false }
  querySelector() { return null }
  prepend() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 100 } }
}

test("a press on a page whose diagram is gone, or was never placed, traces nothing and raises no error", () => {
  const page = globalThis as { Element?: unknown }
  const before = page.Element
  page.Element = PageElement
  try {
    const link = { from: "node:a", to: "line:b" }
    const edges = [{ id: "path:0", sources: [link.from], targets: [link.to], sections: [{ id: "s", startPoint: { x: 50, y: 0 }, endPoint: { x: 50, y: 50 } }] }]
    const drawn = (layout: { readonly width?: number }) => {
      const [canvas, stage, flow, text] = [new PageElement(), new PageElement(), new PageElement(), new PageElement()] as const
      flow.parentElement = stage
      const selection = routeSelection()
      const selected: number[] = []
      const select: typeof selection.select = (routes) => { selected.push(routes.length); return selection.select(routes) }
      drawLines({
        canvas: canvas as unknown as HTMLElement, flow: flow as unknown as HTMLElement, boxes: new Map(), layout: { id: "diagram", edges, ...layout },
        graph: { connections: [link], nodes: new Map(), routes: [[link]] }, selection: { ...selection, select }, signal: new AbortController().signal,
      })
      const press = (target: PageElement) => canvas.onclick({ target, clientX: 50, clientY: 20 } as { readonly target: PageElement })
      return { canvas, stage, flow, text, press, selected }
    }
    const placed = drawn({ width: 100 })
    placed.press(placed.flow)
    placed.press(placed.stage)
    placed.press(placed.text)
    // The line under the pointer is kept, a press beside the diagram lets it go, and one on anything else changes nothing.
    expect(placed.selected).toEqual([1, 0])
    // When a layout fails, the text "Diagram unavailable" takes the diagram's place, and the canvas still listens.
    placed.flow.parentElement = null
    placed.press(placed.text)
    placed.press(placed.canvas)
    expect(placed.selected).toEqual([1, 0, 0])
    const unplaced = drawn({})
    unplaced.press(unplaced.flow)
    expect(unplaced.selected).toEqual([0])
  } finally {
    page.Element = before
  }
})

test("each implicit Finished outcome selects its own exit even when two leaves share the last wire", () => {
  const { routes } = activityGraph({
    id: "legacy", title: "Legacy", inputs: [{ id: "start", name: "enqueue" }],
    steps: ["one", "two"].map(id => ({ id, title: id, description: "", kind: "code" as const })),
    edges: [{ id: "entry", from: "start", to: "one" }],
  })
  const index = traceRoutes(routes)
  const one = index.outcome({ source: "node:one", maybeEdge: Option.none() })
  const two = index.outcome({ source: "node:two", maybeEdge: Option.none() })
  expect(one).toHaveLength(1)
  expect(two).toHaveLength(1)
  expect(one[0]![0]!.from).toBe("node:one")
  expect(two[0]![0]!.from).toBe("node:two")
  expect(index.at("node:one")).toEqual([...index.at("line:entry"), ...one])
  expect(index.at("finished")).toEqual([...one, ...two])
  expect(routesToHighlight(index.at("stop"), one)).toEqual(one)
  const selection = routeSelection()
  selection.select(one)
  expect(selection.restore(structuredClone(routes))).toEqual(one)
})
