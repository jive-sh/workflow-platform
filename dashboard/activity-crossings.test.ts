import { expect, test } from "bun:test"
import { crossingPaths } from "./activity-crossings"
import { routesAt } from "./activity-lines"

const vertical = (x: number) => ({ points: [{ x, y: 0 }, { x, y: 80 }] })
const horizontal = (y: number) => ({ points: [{ x: 0, y }, { x: 80, y }] })

test("the vertical stroke curves right and the horizontal gap follows its apex in either direction", () => {
  const down = vertical(20)
  const right = horizontal(40)
  expect(crossingPaths([down, right]).map(path => path.d)).toEqual([
    "M20 0 L20 35 A5 5 0 0 1 20 45 L20 80",
    "M0 40 L22 40 M28 40 L80 40",
  ])
  expect(crossingPaths([{ points: right.points.toReversed() }, { points: down.points.toReversed() }])
    .map(path => path.d)).toEqual([
    "M80 40 L28 40 M22 40 L0 40",
    "M20 80 L20 45 A5 5 0 0 0 20 35 L20 0",
  ])
})

test("corners, endpoints, junctions and coincident strokes stay connected", () => {
  const center = { x: 20, y: 40 }
  const corner = { points: [{ x: 20, y: 0 }, center, { x: 80, y: 40 }] }
  const branch = { points: [center, { x: 80, y: 40 }] }
  const arrow = { points: [{ x: 20, y: 80 }, center], arrow: true }
  for (const sections of [
    [corner], [branch, vertical(20)], [horizontal(40), arrow], [vertical(20), vertical(20)],
    [corner, vertical(20), horizontal(40)], [branch, vertical(20), horizontal(40)],
    [arrow, horizontal(45)], [vertical(20), horizontal(80)],
  ]) {
    for (const path of crossingPaths(sections)) {
      expect(path.points.some(point => point.via)).toBe(false)
    }
  }
})

test("nearby crossings shrink in both axes and stay in travel order", () => {
  const paths = crossingPaths([vertical(25), horizontal(45), vertical(20), horizontal(40)])
  expect(paths[2]!.d).toBe("M20 0 L20 38 A2 2 0 0 1 20 42 L20 43 A2 2 0 0 1 20 47 L20 80")
  expect(paths[3]!.d).toBe("M0 40 L20 40 M24 40 L25 40 M29 40 L80 40")
})

const down = { from: "a", to: "b", arrow: true }
const across = { from: "c", to: "d", arrow: false }
const routes = [[down], [across]]

test("hit testing follows the visible bend or continues a trace straight through from either side", () => {
  const paths = crossingPaths([vertical(20), horizontal(40)])
  const wires = [{ link: down, ...paths[0]! }, { link: across, ...paths[1]! }]
  for (const scale of [0.2, 1, 4]) {
    for (const lines of [wires, wires.toReversed()]) {
      const apex = { x: 25, y: 40 }
      const center = { x: 20, y: 40 }
      expect(routesAt(lines, routes, apex, scale, [])).toEqual([[down]])
      expect(routesAt(lines, routes, center, scale, [])).toEqual([[across]])
      for (const side of [-1, 1]) {
        const along = routesAt(lines, routes, { x: 20, y: 40 + side * 20 }, scale, [])
        const over = routesAt(lines, routes, { x: 25 + side * 20, y: 40 }, scale, [])
        expect(routesAt(lines, routes, { x: 23, y: 40 + side * 4 }, scale, [])).toEqual([[down]])
        expect(routesAt(lines, routes, center, scale, along)).toEqual([[down]])
        expect(routesAt(lines, routes, apex, scale, along)).toEqual([[down]])
        expect(routesAt(lines, routes, apex, scale, over)).toEqual([[across]])
        expect(routesAt(lines, routes, { x: 25 - side * 20, y: 40 }, scale, along)).toEqual([[across]])
      }
    }
  }
})

test("an independent path crossing a shared stem gets one gap and preserves both branches", () => {
  const fork = { from: "a", to: "e", arrow: false }
  const branch = { points: [{ x: 20, y: 0 }, { x: 20, y: 40 }, { x: 20, y: 60 }, { x: 60, y: 60 }] }
  const paths = crossingPaths([vertical(20), branch, horizontal(40)])
  const lines = [down, fork, across].map((link, index) => ({ link, ...paths[index]! }))
  expect(paths[2]!.d).toBe("M0 40 L22 40 M28 40 L80 40")
  const choices = [[down], [fork], [across]]
  const shared = routesAt(lines, choices, { x: 25, y: 40 }, 4, [])
  expect(shared).toEqual([[down], [fork]])
  expect(routesAt(lines, choices, { x: 20, y: 40 }, 4, shared)).toEqual(shared)
  expect(routesAt(lines, choices, { x: 25, y: 40 }, 4, [[fork]])).toEqual([[fork]])
  expect(routesAt(lines, choices, { x: 35, y: 60 }, 4, shared)).toEqual([[fork]])
})
