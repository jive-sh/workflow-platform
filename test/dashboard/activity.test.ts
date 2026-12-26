import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import type { ActivityWorkflow } from "../../src/activity";
import { jev } from "../../src/activity";
import { effectDetail } from "../../dashboard/activity-card";
import { alongLine } from "../../dashboard/activity-crossings";
import { activityGraph, followEntry, layoutActivity, mergeGeometry } from "../../dashboard/activity-graph";
import { routesAt, routesToHighlight } from "../../dashboard/activity-lines";
import { modelProvider, stepModelReadouts } from "../../dashboard/activity-models";
import { durationText, findTaskCount, timing, usageLine } from "../../dashboard/activity-readings";
import { nth } from "../present";

const workflow: ActivityWorkflow = {
  id: "reply",
  title: "Reply",
  inputs: [{ id: "in", name: "event", resource: "room", eventTypes: ["mention"] }],
  steps: [
    { id: "draft", title: "Draft", description: "Write", kind: "agent", effects: [{ op: "action", name: "counterSign", resource: "ledger" }] },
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
};

test("every route including loops gets an inline label between the source and its destination", async () => {
  const { nodes, connections, routes } = activityGraph(workflow);
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:again")))).toMatchObject({ kind: "line", edge: { guard: "Revise" } });
  expect(nodes.has("decision:review")).toBe(false);
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("node:review")))).toMatchObject({ kind: "step", step: { question: "Accept?" } });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("node:draft")))).toMatchObject({
    step: { effects: [{ op: "action", name: "counterSign", resource: "ledger" }] },
  });
  expect(connections).toContainEqual({ from: "node:review", to: "line:again" });
  expect(connections).toContainEqual({ from: "line:again", to: "merge:draft" });
  expect(connections).toContainEqual({ from: "merge:draft", to: "node:draft" });
  const retry = Option.getOrThrow(Arr.findFirst(routes, (route) => route.some((link) => link.to === "line:again")));
  expect(retry.map((link) => link.from)).toEqual(["node:review", "line:again", "merge:draft"]);
  expect(Option.getOrThrow(Arr.last(retry)).to).toBe("node:draft");
  const boxes = Array.from(nodes.keys(), (id) => ({ id, width: 132, height: 50, exits: [] }));
  const layout = await layoutActivity({ boxes, connections });
  expect(Option.getOrThrow(Option.fromUndefinedOr(layout.edges))).toHaveLength(connections.length);
  const top = (id: string) =>
    Option.getOrThrow(
      Option.fromUndefinedOr(Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (box) => box.id === id)).y),
    );
  expect(top("node:in")).toBeLessThan(top("merge:draft"));
  expect(top("node:draft")).toBeLessThan(top("node:review"));
  expect(top("node:review")).toBeLessThan(top("line:accept"));
  for (const edge of Option.getOrElse(Option.fromUndefinedOr(layout.edges), () => []))
    expect(Option.getOrThrow(Option.fromUndefinedOr(edge.sections))).toHaveLength(1);
  for (const edge of workflow.edges) {
    const box = Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (child) => child.id === "line:" + edge.id));
    const before = nth(
      Option.getOrThrow(
        Option.fromUndefinedOr(
          Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.edges)), (line) => line.targets.includes("in:" + box.id))).sections,
        ),
      ),
      0,
    );
    const after = nth(
      Option.getOrThrow(
        Option.fromUndefinedOr(
          Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.edges)), (line) => line.sources.includes("out:" + box.id))).sections,
        ),
      ),
      0,
    );
    expect(before.endPoint).toEqual({ x: Option.getOrThrow(Option.fromUndefinedOr(box.x)) + 66, y: Option.getOrThrow(Option.fromUndefinedOr(box.y)) });
    expect(after.startPoint).toEqual({ x: Option.getOrThrow(Option.fromUndefinedOr(box.x)) + 66, y: Option.getOrThrow(Option.fromUndefinedOr(box.y)) + 50 });
  }
});

test("tracing a retry down a shared merge outlet keeps that retry selected", async () => {
  const { nodes, connections, routes } = activityGraph(workflow);
  const boxes = Array.from(nodes.keys(), (id) => ({ id, width: 132, height: 50, exits: [] }));
  const layout = await layoutActivity({ boxes, connections });
  const lines = Option.getOrThrow(Option.fromUndefinedOr(layout.edges)).map((edge) => {
    const link = nth(connections, Number(edge.id.slice("path:".length)));
    const section = nth(Option.getOrThrow(Option.fromUndefinedOr(edge.sections)), 0);
    return { link, points: [section.startPoint, ...Option.getOrElse(Option.fromUndefinedOr(section.bendPoints), () => []), section.endPoint].map(alongLine) };
  });
  const choices = routes.filter((route) => Option.getOrThrow(Arr.last(route)).from === "merge:draft");
  const outlet = Option.getOrThrow(Arr.findFirst(lines, (line) => line.link.from === "merge:draft"));
  expect(choices).toHaveLength(2);
  for (const order of [lines, lines.toReversed()]) {
    const shared = routesAt(order, routes, nth(outlet.points, 0), 1, []);
    expect(shared).toEqual(choices);
    for (const route of choices) {
      const branch = Option.getOrThrow(Arr.findFirst(lines, (line) => line.link === nth(route, 0)));
      const selected = routesAt(order, routes, nth(branch.points, 0), 1, shared);
      expect(selected).toEqual([route]);
      expect(routesToHighlight(shared, selected)).toEqual([route]);
    }
  }
});

test("the pointer follows the selected route through a crossing and can leave it at any zoom", () => {
  const { routes } = activityGraph(workflow);
  const retry = Option.getOrThrow(Arr.findFirst(routes, (route) => route.some((link) => link.from === "line:again")));
  const across = Option.getOrThrow(Arr.findFirst(routes, (route) => route.some((link) => link.from === "line:accept")));
  const vertical = {
    link: nth(retry, 1),
    points: [
      { x: 20, y: 0 },
      { x: 20, y: 80 },
      { x: 70, y: 80 },
    ].map(alongLine),
  };
  const horizontal = {
    link: nth(across, 1),
    points: [
      { x: 0, y: 40 },
      { x: 80, y: 40 },
    ].map(alongLine),
  };
  for (const scale of [0.2, 1, 4]) {
    const lines = [horizontal, vertical];
    expect(routesAt(lines, routes, { x: 20, y: 40 }, scale, [retry])).toEqual([retry]);
    expect(routesAt(lines, routes, { x: 20 + 0.5 / scale, y: 40 }, scale, [retry])).toEqual([retry]);
    expect(routesAt(lines, routes, { x: 45, y: 40 }, scale, [retry])).toEqual([across]);
    expect(routesAt(lines, routes, { x: 50, y: 80 }, scale, [])).toEqual([retry]);
    expect(routesAt(lines, routes, { x: 50, y: 80 + 8 / scale }, scale, [retry])).toEqual([]);
    const overlap = {
      link: nth(across, 1),
      points: [
        { x: 60, y: 80 },
        { x: 30, y: 80 },
      ].map(alongLine),
    };
    const shared = routesAt([vertical, overlap], routes, { x: 45, y: 80 + 1 / scale }, scale, []);
    expect(shared).toEqual([retry, across]);
    expect(routesAt([vertical, overlap], routes, { x: 65, y: 80 }, scale, shared)).toEqual([retry]);
    const parallel = {
      ...overlap,
      points: [
        { x: 30, y: 82 },
        { x: 60, y: 82 },
      ].map(alongLine),
    };
    expect(routesAt([vertical, parallel], routes, { x: 45, y: 81 }, scale, [])).toHaveLength(1);
  }
});

for (const count of [2, 3, 4, 5, 6, 8, 16]) {
  test(`a merge with ${count} alternatives has one line per peak and a single centered outlet`, async () => {
    const { width, height, points } = mergeGeometry(count);
    expect(height).toBe(mergeGeometry(2).height);
    const unit = height / 3;
    expect(width).toBe(2 * unit * count);
    expect(points).toHaveLength(2 * count + 6);
    for (let i = 0; i <= 2 * count; i++) {
      expect(Arr.get(points, i)).toEqual(Option.some({ x: i * unit, y: i % 2 === 0 ? unit : 0 }));
    }
    expect(points.slice(-5)).toEqual([
      { x: width, y: 2 * unit },
      { x: width / 2 + unit, y: 2 * unit },
      { x: width / 2, y: height },
      { x: width / 2 - unit, y: 2 * unit },
      { x: 0, y: 2 * unit },
    ]);

    const inputs = Array.from({ length: count }, (_, i) => "line:" + i);
    const boxes = [...inputs, "node:last"].map((id) => ({ id, width: 110, height: 40, exits: [] }));
    boxes.push({ id: "merge:last", width, height, exits: [] });
    const connections = inputs.map((from) => ({ from, to: "merge:last" }));
    connections.push({ from: "merge:last", to: "node:last" });
    const layout = await layoutActivity({ boxes, connections });
    const merge = Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (box) => box.id === "merge:last"));
    for (const [index, input] of inputs.entries()) {
      const arrow = nth(
        Option.getOrThrow(
          Option.fromUndefinedOr(
            Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.edges)), (edge) => edge.sources.includes("out:" + input))).sections,
          ),
        ),
        0,
      );
      const peak = nth(points, 2 * index + 1);
      expect(arrow.endPoint).toEqual({
        x: Option.getOrThrow(Option.fromUndefinedOr(merge.x)) + peak.x,
        y: Option.getOrThrow(Option.fromUndefinedOr(merge.y)) + peak.y,
      });
      const previous = Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(arrow.bendPoints), Arr.last), () => arrow.startPoint);
      expect(previous.x).toBeCloseTo(arrow.endPoint.x);
      expect(previous.y).toBeLessThan(arrow.endPoint.y);
    }
    const outlets = Option.getOrThrow(Option.fromUndefinedOr(layout.edges)).filter((edge) => edge.sources.includes("out:merge:last"));
    expect(outlets).toHaveLength(1);
    const outlet = nth(Option.getOrThrow(Option.fromUndefinedOr(nth(outlets, 0).sections)), 0);
    expect(outlet.startPoint).toEqual({
      x: Option.getOrThrow(Option.fromUndefinedOr(merge.x)) + width / 2,
      y: Option.getOrThrow(Option.fromUndefinedOr(merge.y)) + height,
    });
    const next = Option.getOrElse(
      Option.flatMap(Option.fromUndefinedOr(outlet.bendPoints), (found) => Option.fromUndefinedOr(found[0])),
      () => outlet.endPoint,
    );
    expect(next.x).toBeCloseTo(outlet.startPoint.x);
    expect(next.y).toBeGreaterThan(outlet.startPoint.y);
  });
}

test("a diagram without a named end uses the whole workflow completion count exactly once", () => {
  const { nodes } = activityGraph({ ...workflow, ends: [], edges: workflow.edges.slice(0, 4) });
  expect([...nodes.values()].filter((node) => node.kind === "finished")).toHaveLength(1);
});

const stats = { total: 60000, p50: 0, p90: 0.1, p99: 1000 };

test("the first live snapshot and filters follow the start until a manual pan", () => {
  expect(followEntry({ maybePrevious: Option.none(), current: 0 })).toBe(true);
  expect(followEntry({ maybePrevious: Option.some(123), current: 123 })).toBe(true);
  expect(followEntry({ maybePrevious: Option.some(123), current: 0 })).toBe(false);
  expect(followEntry({ maybePrevious: Option.some(0), current: 100 })).toBe(false);
});

test("a two-outcome task and merge fit a phone without horizontal scrolling", async () => {
  const nodes = ["in", "first", "left", "right", "a", "b", "l", "r", "merge", "last", "end"];
  const boxes = nodes.map((id) => ({ id, width: ["first", "last"].includes(id) ? 308 : ["a", "b"].includes(id) ? 170 : 110, height: 40, exits: [] }));
  const paths = {
    in: ["first"],
    first: ["left", "right"],
    left: ["a"],
    right: ["b"],
    a: ["l"],
    b: ["r"],
    l: ["merge"],
    r: ["merge"],
    merge: ["last"],
    last: ["end"],
  };
  const connections = Object.entries(paths).flatMap(([from, targets]) => targets.map((to) => ({ from, to })));
  const layout = await layoutActivity({ boxes, connections });
  expect(Option.getOrThrow(Option.fromUndefinedOr(layout.width))).toBeLessThanOrEqual(388);
});

test("the package supplies each verb, destination and event name, with dedicated symbols for calls and events", () => {
  const action = { op: "action", name: "counterSign", resource: "ledger" } as const;
  expect(effectDetail(action)).toMatchObject({ symbol: "action", label: "counterSign", target: "ledger" });
  expect(effectDetail({ ...action, name: "archiveBatch" })).toMatchObject({ symbol: "action", label: "archiveBatch" });
  expect(effectDetail({ ...action, op: "event" })).toMatchObject({ symbol: "event", label: "counterSign", target: "ledger" });
  expect(effectDetail({ op: "enqueue", target: "Compute" })).toMatchObject({ symbol: "send", target: "Compute" });
});

test("classifier roles are distinct from generative provider preference", () => {
  const task = { id: "review", title: "Review", description: "" };
  const models = [
    { icon: "openai", name: "GPT" },
    { icon: "anthropic", name: "Claude" },
  ];
  const decision = stepModelReadouts({ workflow, maybeRuntime: Option.none(), now: 0, step: { ...task, kind: "decision", models: [jev] } });
  const agent = stepModelReadouts({ workflow, maybeRuntime: Option.none(), now: 0, step: { ...task, kind: "agent", models } });
  expect(nth(decision, 0).detail.description).toBe("TypeSafe · Decision model");
  expect(nth(agent, 0).detail.description).toBe("OpenAI · First choice");
  expect(nth(agent, 1).detail.description).toBe("Anthropic · Fallback 1");
  expect(modelProvider({ icon: "custom", name: "Model" })).toEqual({ provider: "custom", symbol: "model" });
});

test("the selected statistic travels with every figure, keeping zero distinct from missing", () => {
  expect(timing({ maybeStats: Option.some(stats), stat: "p99" })).toBe("p99: 1s");
  expect(timing({ maybeStats: Option.some(stats), stat: "average" })).toBe("Average: Unavailable");
  expect(timing({ maybeStats: Option.some(stats), stat: "p50" })).toBe("p50: 0ms");
  expect(timing({ maybeStats: Option.none(), stat: "p50" })).toBe("p50: Not measured");
  expect(durationText(59999)).toBe("1m");
  expect(durationText(3599999)).toBe("1h");
  expect(findTaskCount({ maybeData: Option.none(), status: "queued" })).toEqual(Option.none());
});

test("usage identifies a specific subscription and window, preserving measured dollar precision", () => {
  const base = { model: "Jev", provider: "TypeSafe", stats };
  const row = { ...base, unit: "percent", subscription: "Team A", window: "5h" } as const;
  expect(usageLine({ row, stat: "p90" })).toEqual({ model: "TypeSafe · Jev", account: "Team A · 5h", amount: "p90: 0.1%" });
  expect(usageLine({ row: { ...row, window: "7d" }, stat: "p90" }).account).toBe("Team A · 7d");
  expect(usageLine({ row: { ...base, unit: "usd" }, stat: "p90" }).amount).toBe("p90: $0.10");
});
