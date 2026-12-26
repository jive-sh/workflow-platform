import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { alongLine } from "../../dashboard/activity-crossings";
import { activityGraph } from "../../dashboard/activity-graph";
import { routesAt } from "../../dashboard/activity-lines";
import { nth } from "../present";

test("eight failure paths meet at one merge and keep separate labels and hover routes", () => {
  const steps = ["calibrate", "classify", "draft", "choose", "retire", "ab", "judge", "install"];
  const failures = steps.map((from) => ({ id: from + "Fails", from, to: "failed", guard: "failed" }));
  const { nodes, connections, routes } = activityGraph({
    id: "refinement",
    title: "Skill refinement",
    inputs: [],
    steps: steps.map((id) => ({ id, title: id, description: "", kind: "code" as const })),
    ends: [{ id: "failed", title: "Failed" }],
    edges: failures,
  });

  expect([...nodes.values()].filter((node) => node.kind === "merge")).toEqual([{ kind: "merge", inputs: 8 }]);
  const stem = connections.filter((link) => link.from === "merge:failed" || link.to === "node:failed");
  expect(stem).toEqual([{ from: "merge:failed", to: "node:failed" }]);
  const arrivals = connections.filter((link) => link.to === "merge:failed");
  expect(arrivals).toHaveLength(failures.length);
  const lines = arrivals.map((link, index) => ({
    link,
    points: [
      { x: index * 20, y: 0 },
      { x: index * 20, y: 40 },
    ].map(alongLine),
  }));
  const shared = {
    link: nth(stem, 0),
    points: [
      { x: 70, y: 60 },
      { x: 70, y: 100 },
    ].map(alongLine),
  };
  expect(routesAt([shared], routes, { x: 70, y: 80 }, 1, [])).toEqual(routes);
  for (const edge of failures) {
    const label = "line:" + edge.id;
    expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get(label)))).toMatchObject({ kind: "line", edge, terminal: true, unique: false });
    const line = Option.getOrThrow(Arr.findFirst(lines, ({ link }) => link.from === label));
    const hovered = routesAt(lines, routes, nth(line.points, 0), 1, []);
    expect(hovered).toHaveLength(1);
    expect(nth(hovered, 0).map((link) => link.from)).toEqual(["node:" + edge.from, label, "merge:failed"]);
    expect(Option.getOrThrow(Arr.last(nth(hovered, 0)))).toBe(nth(stem, 0));
  }
});

test("merge by end ID even when one task has multiple exits and end titles match", () => {
  const { nodes, connections, routes } = activityGraph({
    id: "review",
    title: "Review",
    inputs: [],
    steps: [{ id: "check", title: "Check", description: "", kind: "code" }],
    ends: [
      { id: "rejected", title: "Closed" },
      { id: "cancelled", title: "Closed" },
    ],
    edges: [
      { id: "expired", from: "check", to: "rejected", guard: "Expired" },
      { id: "invalid", from: "check", to: "rejected", guard: "Invalid" },
      { id: "cancel", from: "check", to: "cancelled", guard: "Expired" },
    ],
  });

  expect(Option.fromUndefinedOr(nodes.get("merge:rejected"))).toEqual(Option.some({ kind: "merge", inputs: 2 }));
  expect(nodes.has("merge:cancelled")).toBe(false);
  expect(Option.getOrThrow(Option.fromUndefinedOr(nodes.get("line:cancel")))).toMatchObject({ terminal: true, unique: true });
  expect(connections).toContainEqual({ from: "line:cancel", to: "node:cancelled" });
  for (const id of ["expired", "invalid"]) {
    const route = Option.getOrThrow(Arr.findFirst(routes, (path) => path.some((link) => link.to === "line:" + id)));
    expect(route.map((link) => link.to)).toEqual(["line:" + id, "merge:rejected", "node:rejected"]);
  }
});

test("implicit finishes have one merge even when a named end already uses the word finished", () => {
  const { nodes, routes } = activityGraph({
    id: "review",
    title: "Review",
    inputs: [],
    steps: ["a", "b", "c", "d"].map((id) => ({ id, title: id, description: "", kind: "code" as const })),
    ends: [{ id: "finished", title: "Finished" }],
    edges: [
      { id: "a.done", from: "a", to: "finished" },
      { id: "b.done", from: "b", to: "finished" },
    ],
  });
  const leaves = routes.filter((route) => Option.getOrThrow(Arr.last(route)).to === "stop");
  expect(leaves).toHaveLength(2);
  const join = nth(nth(leaves, 0), 0).to;
  expect(join).not.toBe("merge:finished");
  expect(Option.fromUndefinedOr(nodes.get(join))).toEqual(Option.some({ kind: "merge", inputs: 2 }));
  expect(nth(nth(leaves, 1), 0).to).toBe(join);
  expect(nth(nth(leaves, 0), 1)).toBe(nth(nth(leaves, 1), 1));
  expect(nth(nth(leaves, 0), 1)).toEqual({ from: join, to: "finished" });
});
