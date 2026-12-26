import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { alongLine } from "../../dashboard/activity-crossings";
import { activityGraph, layoutActivity } from "../../dashboard/activity-graph";
import { routesAt } from "../../dashboard/activity-lines";
import { nth } from "../present";

for (const outputs of [1, 2, 3, 4, 5, 6, 8, 16]) {
  test(`each of ${outputs} answers leaves its own tip and enters its measured label before a shared end`, async () => {
    const question = "Which team should review this change first, and which required checks are still outstanding?";
    const guards = Array.from({ length: outputs }, (_, index) =>
      index === 0 ? "Failed because a required check did not finish before the review deadline" : "Team " + index,
    );
    const edges = guards.map((guard, index) => ({ id: "answer" + index, from: "review", to: "closed", guard }));
    const { nodes, connections, routes } = activityGraph({
      id: "release",
      title: "Release",
      inputs: [],
      steps: [{ id: "review", title: "Review", description: "", kind: "human", question }],
      ends: [{ id: "closed", title: "Closed" }],
      edges,
    });
    expect(nodes.has("decision:review")).toBe(false);
    expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("node:review")))).toMatchObject({
      kind: "step",
      outcomes: edges.map(({ id, guard }) => ({ id, label: guard })),
    });
    // The first outcome wraps in a wide badge; subsequent badges have shorter names.
    const exits = edges.map((_, index) => (index === 0 ? 108.5 : 204.5 + (index - 1) * 66));
    const width = Option.getOrThrow(Arr.last(exits)) + (outputs === 1 ? 74 : 40);
    const boxes = Array.from(nodes.keys(), (id) => {
      if (id === "node:review") return { id, width, height: 159.5, exits };
      if (id === "merge:closed") return { id, width: 16 * outputs, height: 24, exits: [] };
      if (id === "line:answer0") return { id, width: 132, height: 84, exits: [] };
      return { id, width: 78, height: 24, exits: [] };
    });
    const layout = await layoutActivity({ boxes, connections });
    const task = Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (box) => box.id === "node:review"));
    const wires = Option.getOrThrow(Option.fromUndefinedOr(layout.edges)).flatMap((edge) => {
      const link = nth(connections, Number(edge.id.slice("path:".length)));
      if (link.from !== task.id) return [];
      const section = nth(Option.getOrThrow(Option.fromUndefinedOr(edge.sections)), 0);
      return { link, points: [section.startPoint, ...Option.getOrElse(Option.fromUndefinedOr(section.bendPoints), () => []), section.endPoint].map(alongLine) };
    });
    expect(wires).toHaveLength(outputs);
    for (const [index, edge] of edges.entries()) {
      const id = "line:" + edge.id;
      expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get(id)))).toMatchObject({ label: edge.guard, terminal: true, unique: outputs === 1 });
      const label = Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (box) => box.id === id));
      const wire = Option.getOrThrow(Arr.findFirst(wires, (line) => line.link.to === id));
      const start = nth(wire.points, 0);
      expect(start.x).toBeCloseTo(Option.getOrThrow(Option.fromUndefinedOr(task.x)) + nth(exits, index));
      expect(start.y).toBeCloseTo(Option.getOrThrow(Option.fromUndefinedOr(task.y)) + Option.getOrThrow(Option.fromUndefinedOr(task.height)));
      expect(nth(wire.points, 1).x).toBeCloseTo(start.x);
      expect(nth(wire.points, 1).y).toBeGreaterThan(start.y);
      expect(Option.getOrThrow(Arr.last(wire.points)).x).toBeCloseTo(
        Option.getOrThrow(Option.fromUndefinedOr(label.x)) + Option.getOrThrow(Option.fromUndefinedOr(label.width)) / 2,
      );
      expect(Option.getOrThrow(Arr.last(wire.points)).y).toBeCloseTo(Option.getOrThrow(Option.fromUndefinedOr(label.y)));
      expect(Option.getOrThrow(Option.fromUndefinedOr(wire.points.at(-2))).x).toBeCloseTo(Option.getOrThrow(Arr.last(wire.points)).x);
      expect(Option.getOrThrow(Option.fromUndefinedOr(wire.points.at(-2))).y).toBeLessThan(Option.getOrThrow(Option.fromUndefinedOr(label.y)));
      expect(routesAt(wires, routes, start, 1, [])).toEqual([nth(routes, index)]);
    }
  });
}

test("a failure route gets a tip alongside repeated destinations and unlabelled alternatives", () => {
  const { nodes, connections } = activityGraph({
    id: "release",
    title: "Release",
    inputs: [],
    steps: [{ id: "review", title: "Review", description: "", kind: "code" }],
    ends: [
      { id: "done", title: "Done" },
      { id: "failed", title: "Failed" },
    ],
    edges: [
      { id: "approved", from: "review", to: "done", guard: "Approved" },
      { id: "skipped", from: "review", to: "done" },
      { id: "error", from: "review", to: "failed", guard: "failed" },
    ],
  });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("node:review")))).toMatchObject({
    outcomes: [
      { id: "approved", label: "Approved" },
      { id: "skipped", label: "Done" },
      { id: "error", label: "failed" },
    ],
  });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:skipped")))).toMatchObject({ label: "Done" });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:error")))).toMatchObject({ label: "failed" });
  expect(connections.filter((link) => link.from === "node:review").map((link) => link.to)).toEqual(["line:approved", "line:skipped", "line:error"]);
});

test("input labels prefer the declared title and describe older snapshots by trigger", () => {
  const { nodes } = activityGraph({
    id: "intake",
    title: "Intake",
    inputs: [
      { id: "manual", name: "enqueue" },
      { id: "clock", name: "timer", schedule: "Every hour" },
      { id: "event", name: "event", resource: "chat", eventTypes: ["slack.message"] },
      { id: "named", name: "enqueue" },
    ],
    steps: [{ id: "receive", title: "Receive", kind: "code", description: "" }],
    edges: [
      { id: "direct", from: "manual", to: "receive" },
      { id: "timer", from: "clock", to: "receive" },
      { id: "chat", from: "event", to: "receive" },
      { id: "named", from: "named", to: "receive", guard: "Review request" },
    ],
  });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:direct")))).toMatchObject({ label: "Manual trigger" });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:timer")))).toMatchObject({ label: "Every hour" });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:chat")))).toMatchObject({ label: "On slack message" });
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:named")))).toMatchObject({ label: "Review request" });
});

test("a legacy step's implicit finish leaves from its bottom label", async () => {
  const { connections } = activityGraph({
    id: "empty",
    title: "Empty",
    inputs: [],
    edges: [],
    steps: [{ id: "single", title: "Single", kind: "code", description: "" }],
  });
  const boxes = [
    { id: "node:single", width: 308, height: 140, exits: [250] },
    { id: "finished", width: 65, height: 24, exits: [] },
    { id: "stop", width: 23, height: 23, exits: [] },
  ];
  const layout = await layoutActivity({ boxes, connections });
  const task = Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.children)), (box) => box.id === "node:single"));
  const finish = nth(
    Option.getOrThrow(
      Option.fromUndefinedOr(
        Option.getOrThrow(Arr.findFirst(Option.getOrThrow(Option.fromUndefinedOr(layout.edges)), (edge) => edge.targets.includes("in:finished"))).sections,
      ),
    ),
    0,
  );
  expect(finish.startPoint).toEqual({ x: Option.getOrThrow(Option.fromUndefinedOr(task.x)) + 250, y: Option.getOrThrow(Option.fromUndefinedOr(task.y)) + 140 });
});
