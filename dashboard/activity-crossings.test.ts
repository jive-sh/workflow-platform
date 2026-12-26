import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { alongLine, crossingPaths } from "./activity-crossings";
import { drawLines, routeSelection, routesAt } from "./activity-lines";
import { jsonNull } from "../src/testing/nulls";
import { standIn } from "../test/stand-in";
import { itemOf, nth } from "../src/testing/present";

const vertical = (x: number) => ({
  points: [
    { x, y: 0 },
    { x, y: 80 },
  ],
});
const horizontal = (y: number) => ({
  points: [
    { x: 0, y },
    { x: 80, y },
  ],
});

test("the vertical stroke curves right and the horizontal gap follows its apex in either direction", () => {
  const down = vertical(20);
  const right = horizontal(40);
  expect(crossingPaths([down, right]).map((path) => path.d)).toEqual(["M20 0 L20 35 A5 5 0 0 1 20 45 L20 80", "M0 40 L22 40 M28 40 L80 40"]);
  expect(crossingPaths([{ points: right.points.toReversed() }, { points: down.points.toReversed() }]).map((path) => path.d)).toEqual([
    "M80 40 L28 40 M22 40 L0 40",
    "M20 80 L20 45 A5 5 0 0 0 20 35 L20 0",
  ]);
});

test("corners, endpoints, junctions and coincident strokes stay connected", () => {
  const center = { x: 20, y: 40 };
  const corner = { points: [{ x: 20, y: 0 }, center, { x: 80, y: 40 }] };
  const branch = { points: [center, { x: 80, y: 40 }] };
  const intake = { points: [{ x: 20, y: 80 }, center] };
  for (const sections of [
    [corner],
    [branch, vertical(20)],
    [horizontal(40), intake],
    [vertical(20), vertical(20)],
    [corner, vertical(20), horizontal(40)],
    [branch, vertical(20), horizontal(40)],
    [vertical(20), horizontal(80)],
  ]) {
    for (const path of crossingPaths(sections)) {
      expect(path.points.some((point) => point.via !== "line")).toBe(false);
    }
  }
});

test("a crowded grid spreads both rows and columns without moving the ports", () => {
  const sections = [vertical(25), horizontal(45), vertical(20), horizontal(40)];
  const paths = crossingPaths(sections);
  const reversed = crossingPaths(sections.toReversed().map(({ points }) => ({ points: points.toReversed() }))).toReversed();
  for (const [index, { points, d }] of paths.entries()) {
    expect(Arr.get(points, 0)).toEqual(Option.some(alongLine(nth(nth(sections, index).points, 0))));
    expect(Arr.last(points)).toEqual(Option.some(alongLine(Option.getOrThrow(Arr.last(nth(sections, index).points)))));
    expect(
      nth(reversed, index)
        .points.toReversed()
        .map(({ x, y }) => ({ x, y })),
    ).toEqual(points.map(({ x, y }) => ({ x, y })));
    for (const [i, point] of points.entries()) {
      if (!i) continue;
      const previous = nth(points, i - 1);
      expect(point.x === previous.x || point.y === previous.y).toBe(true);
      if (point.via === "arc") expect(point.y - previous.y).toBe(10);
      if (point.via === "gap") expect(point.x - previous.x).toBe(6);
    }
    if (index % 2 === 0) {
      expect(Option.getOrThrow(Option.fromNullOr(d.match(/A5 5 0 0 1 /g)))).toHaveLength(2);
      expect(Option.getOrThrow(Option.fromNullOr(nth(reversed, index).d.match(/A5 5 0 0 0 /g)))).toHaveLength(2);
      const arcs = points.filter((point) => point.via === "arc");
      expect(nth(arcs, 1).y - nth(arcs, 0).y).toBeGreaterThan(10);
    } else {
      const gaps = points.filter((point) => point.via === "gap");
      expect(gaps).toHaveLength(2);
      expect(nth(gaps, 1).x - nth(gaps, 0).x).toBeGreaterThan(10);
    }
  }
});

const down = { from: "a", to: "b" };
const across = { from: "c", to: "d" };
const routes = [[down], [across]];

test("hit testing follows the visible bend or continues a trace straight through from either side", () => {
  const paths = crossingPaths([vertical(20), horizontal(40)]);
  const wires = [
    { link: down, ...nth(paths, 0) },
    { link: across, ...nth(paths, 1) },
  ];
  for (const scale of [0.2, 1, 4]) {
    for (const lines of [wires, wires.toReversed()]) {
      const apex = { x: 25, y: 40 };
      const center = { x: 20, y: 40 };
      expect(routesAt(lines, routes, apex, scale, [])).toEqual([[down]]);
      expect(routesAt(lines, routes, center, scale, [])).toEqual([[across]]);
      for (const side of [-1, 1]) {
        const along = routesAt(lines, routes, { x: 20, y: 40 + side * 20 }, scale, []);
        const over = routesAt(lines, routes, { x: 25 + side * 20, y: 40 }, scale, []);
        expect(routesAt(lines, routes, { x: 23, y: 40 + side * 4 }, scale, [])).toEqual([[down]]);
        expect(routesAt(lines, routes, center, scale, along)).toEqual([[down]]);
        expect(routesAt(lines, routes, apex, scale, along)).toEqual([[down]]);
        expect(routesAt(lines, routes, apex, scale, over)).toEqual([[across]]);
        expect(routesAt(lines, routes, { x: 25 - side * 20, y: 40 }, scale, along)).toEqual([[across]]);
      }
    }
  }
});

test("an independent path crossing a shared stem gets one gap and preserves both branches", () => {
  const fork = { from: "a", to: "e" };
  const branch = {
    points: [
      { x: 20, y: 0 },
      { x: 20, y: 40 },
      { x: 20, y: 60 },
      { x: 60, y: 60 },
    ],
  };
  const paths = crossingPaths([vertical(20), branch, horizontal(40)]);
  const lines = [down, fork, across].map((link, index) => ({ link, ...nth(paths, index) }));
  expect(nth(paths, 2).d).toBe("M0 40 L22 40 M28 40 L80 40");
  const choices = [[down], [fork], [across]];
  const shared = routesAt(lines, choices, { x: 25, y: 40 }, 4, []);
  expect(shared).toEqual([[down], [fork]]);
  expect(routesAt(lines, choices, { x: 20, y: 40 }, 4, shared)).toEqual(shared);
  expect(routesAt(lines, choices, { x: 25, y: 40 }, 4, [[fork]])).toEqual([[fork]]);
  expect(routesAt(lines, choices, { x: 35, y: 60 }, 4, shared)).toEqual([[fork]]);
});

test("a crossing next to a port and a bend stays traceable on the rerouted lines", () => {
  const bend = { x: 21, y: 40 };
  const sections = [
    {
      points: [
        { x: 20, y: 80 },
        { x: 20, y: 39 },
      ],
    },
    { points: [{ x: 0, y: 40 }, bend, { x: 21, y: 10 }] },
  ];
  for (const input of [sections, sections.map(({ points }) => ({ points: points.toReversed() }))]) {
    const paths = crossingPaths(input);
    const wires = [down, across].map((link, i) => ({ link, ...nth(paths, i) }));
    for (const [i, { points }] of wires.entries()) {
      expect(Arr.get(points, 0)).toEqual(Option.some(alongLine(nth(nth(input, i).points, 0))));
      expect(Arr.last(points)).toEqual(Option.some(alongLine(Option.getOrThrow(Arr.last(nth(input, i).points)))));
    }
    expect(nth(wires, 1).points).toContainEqual(alongLine(bend));
    const arc = nth(wires, 0).points.findIndex((point) => point.via === "arc");
    const gap = nth(wires, 1).points.findIndex((point) => point.via === "gap");
    const a = nth(nth(wires, 0).points, arc - 1);
    const b = nth(nth(wires, 0).points, arc);
    const left = nth(nth(wires, 1).points, gap - 1);
    const right = nth(nth(wires, 1).points, gap);
    expect(Math.abs(a.y - b.y)).toBe(10);
    expect(Math.min(a.y, b.y)).toBeGreaterThan(39);
    expect(Math.max(left.x, right.x)).toBeLessThan(bend.x);
    const center = { x: a.x, y: (a.y + b.y) / 2 };
    const apex = { x: center.x + 5, y: center.y };
    expect({ x: (left.x + right.x) / 2, y: left.y }).toEqual(apex);
    for (const scale of [0.2, 1, 4]) {
      expect(routesAt(wires, routes, apex, scale, [])).toEqual([[down]]);
      expect(routesAt(wires, routes, center, scale, [])).toEqual([[across]]);
      expect(routesAt(wires, routes, apex, scale, [[across]])).toEqual([[across]]);
      expect(routesAt(wires, routes, center, scale, [[down]])).toEqual([[down]]);
    }
  }
});

test("a short span turns outside the crossing and keeps the same geometry on a shared return", () => {
  const short = [
    { x: 20, y: 38 },
    { x: 20, y: 42 },
  ];
  const paths = crossingPaths([{ points: short }, { points: short.toReversed() }, horizontal(40)]);
  const { points } = nth(paths, 0);
  const arc = points.findIndex((point) => point.via === "arc");
  const start = nth(points, arc - 1);
  const end = nth(points, arc);
  expect(start.x).not.toBe(20);
  expect(end.y - start.y).toBe(10);
  expect(nth(points, arc - 2).y).toBeLessThan(start.y);
  expect(nth(points, arc + 1).y).toBeGreaterThan(end.y);
  expect(Arr.get(points, 0)).toEqual(Option.some(alongLine(nth(short, 0))));
  expect(Arr.last(points)).toEqual(Option.some(alongLine(nth(short, 1))));
  expect(
    nth(paths, 1)
      .points.toReversed()
      .map(({ x, y }) => ({ x, y })),
  ).toEqual(points.map(({ x, y }) => ({ x, y })));
  expect(nth(paths, 2).points.filter((point) => point.via === "gap")).toEqual([{ x: start.x + 8, y: 40, via: "gap" }]);
});

test("all destinations, including terminal circles, receive plain paths at their exact ports", () => {
  const destinations = ["line:yes", "merge:failed", "node:next", "node:failed", "stop"];
  const connections = destinations.map((to) => ({ from: "node:source", to }));
  const edges = connections.map(({ from, to }, i) => ({
    id: "path:" + i,
    sources: [from],
    targets: [to],
    sections: [{ id: to, startPoint: { x: i * 20, y: 0 }, endPoint: { x: i * 20, y: 40 } }],
  }));
  const tags: string[] = [];
  const attributes: Record<string, string>[] = [];
  const flow = Object.assign(standIn<HTMLElement>(new EventTarget()), {
    ownerDocument: {
      createElementNS(_ns: string, tag: string) {
        tags.push(tag);
        const values: Record<string, string> = {};
        attributes.push(values);
        return {
          dataset: {},
          append() {},
          setAttribute(name: string, value: string) {
            values[name] = value;
          },
          set innerHTML(markup: string) {
            expect(markup).not.toContain("marker");
          },
        };
      },
    },
    prepend() {},
    querySelector: () => jsonNull,
  });
  drawLines({
    canvas: standIn<HTMLElement>(new EventTarget()),
    flow,
    boxes: new Map(),
    layout: { id: "diagram", edges },
    graph: { connections, nodes: new Map(), routes: connections.map((link) => [link]) },
    selection: routeSelection(),
    signal: new AbortController().signal,
  });
  expect(tags).toEqual(["svg", ...connections.map(() => "path")]);
  for (const [i, values] of attributes.slice(1).entries()) {
    expect(Option.fromUndefinedOr(values["marker-end"])).toEqual(Option.none());
    expect(itemOf(values, "d")).toBe(`M${i * 20} 0 L${i * 20} 40`);
  }
});
