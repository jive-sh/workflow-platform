import { Array as Arr, Option } from "effect";
import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import { activityInputTitle, type ActivityEdge, type ActivityInput, type ActivityNode, type ActivityStep, type ActivityWorkflow } from "../src/activity";

export type ActivityShape =
  | { kind: "start"; input: ActivityInput }
  | { kind: "step"; step: ActivityStep; branch: boolean; outcomes: { id: string; label: string }[] }
  | { kind: "merge"; inputs: number }
  | { kind: "line"; edge: ActivityEdge; destination: ActivityNode; terminal: boolean; unique: boolean; label: string }
  | { kind: "end"; end: ActivityNode }
  | { kind: "finished" }
  | { kind: "stop" };

export interface Connection {
  from: string;
  to: string;
}

const listAt = <Item>(groups: ReadonlyMap<string, readonly Item[]>, key: string): readonly Item[] =>
  Option.getOrElse(Option.fromUndefinedOr(groups.get(key)), () => []);

/** Labels occupy their own measured box in the path. ELK routes both halves and keeps other lines off the label. */
export const activityGraph = (workflow: ActivityWorkflow) => {
  const nodes = new Map<string, ActivityShape>();
  const connections: Connection[] = [];
  const routes: Connection[][] = [];
  const joins = new Map<string, Connection>();
  const incoming = Map.groupBy(workflow.edges, (edge) => edge.to);
  const outgoing = Map.groupBy(workflow.edges, (edge) => edge.from);
  const allEnds = Option.getOrElse(Option.fromUndefinedOr(workflow.ends), () => []);
  const destinations = new Map([...workflow.steps, ...allEnds].map((node) => [node.id, node]));
  const ends = new Set(allEnds.map((end) => end.id));
  const inputs = new Map(workflow.inputs.map((input) => [input.id, input]));
  // A task's exit and the label on its path always have the same name.
  // Older snapshots can omit both trigger names and single-output guards.
  const named = (maybeName: Option.Option<string>) => Option.filter(maybeName, (name) => name.length > 0);
  const labels = new Map(
    workflow.edges.map((edge) => {
      const maybeInput = Option.fromUndefinedOr(inputs.get(edge.from));
      const maybeSource = Option.match(maybeInput, {
        onNone: () => named(Option.map(Option.fromUndefinedOr(destinations.get(edge.to)), ({ title }) => title)),
        onSome: (input) => Option.some(activityInputTitle(input)),
      });
      const label = Option.getOrElse(
        Option.orElse(named(Option.fromUndefinedOr(edge.guard)), () => maybeSource),
        () => edge.id,
      );
      return [edge.id, label] as const;
    }),
  );
  const labelOf = (edge: ActivityEdge) => Option.getOrElse(Option.fromUndefinedOr(labels.get(edge.id)), () => edge.id);
  const link = (from: string, to: string) => {
    const connection = { from, to };
    connections.push(connection);
    return connection;
  };
  const joinArrivals = (id: string) => {
    const arrivals = listAt(incoming, id);
    if (arrivals.length > 1) {
      const merge = "merge:" + id;
      nodes.set(merge, { kind: "merge", inputs: arrivals.length });
      joins.set(id, link(merge, "node:" + id));
    }
    return arrivals;
  };

  for (const input of workflow.inputs) nodes.set("node:" + input.id, { kind: "start", input });
  for (const step of workflow.steps) {
    const arrivals = joinArrivals(step.id);
    const branch = arrivals.some((edge) => listAt(outgoing, edge.from).length > 1);
    const outcomes = listAt(outgoing, step.id).map((edge) => ({ id: edge.id, label: labelOf(edge) }));
    nodes.set("node:" + step.id, { kind: "step", step, branch, outcomes });
  }
  for (const end of allEnds) {
    joinArrivals(end.id);
    nodes.set("node:" + end.id, { kind: "end", end });
  }
  for (const edge of workflow.edges) {
    const maybeDestination = Option.fromUndefinedOr(destinations.get(edge.to));
    if (Option.isNone(maybeDestination) || !nodes.has("node:" + edge.from)) throw new Error("Unknown endpoint for " + edge.id);
    const label = "line:" + edge.id;
    nodes.set(label, {
      kind: "line",
      edge,
      destination: maybeDestination.value,
      terminal: ends.has(edge.to),
      unique: listAt(incoming, edge.to).length === 1,
      label: labelOf(edge),
    });
    const maybeJoin = Option.fromUndefinedOr(joins.get(edge.to));
    routes.push([
      link("node:" + edge.from, label),
      link(label, Option.match(maybeJoin, { onNone: () => "node:" + edge.to, onSome: (join) => join.from })),
      ...Option.toArray(maybeJoin),
    ]);
  }
  const leaves = workflow.steps.filter((step) => !outgoing.has(step.id));
  if (leaves.length) {
    nodes.set("finished", { kind: "finished" });
    nodes.set("stop", { kind: "stop" });
    const stop = link("finished", "stop");
    let target = "finished";
    if (leaves.length > 1) {
      target = "merge:finished";
      while (nodes.has(target)) target = "merge:" + target;
      nodes.set(target, { kind: "merge", inputs: leaves.length });
    }
    const tail = target === "finished" ? [stop] : [link(target, "finished"), stop];
    for (const step of leaves) routes.push([link("node:" + step.id, target), ...tail]);
  }
  return { nodes, connections, routes };
};

export interface ActivityBox {
  id: string;
  width: number;
  height: number;
  /** Horizontal distances from the card's left edge to its measured outcome tips, in route order. */
  exits: number[];
}

const peakX = (width: number, count: number, index: number) => (width * (index + 0.5)) / count;

function routingGeometry(count: number, width: number, height: number) {
  const unit = width / (2 * count);
  const points = [{ x: 0, y: unit }];
  for (let index = 0; index < count; index++) {
    const x = peakX(width, count, index);
    points.push({ x, y: 0 }, { x: x + unit, y: unit });
  }
  points.push(
    { x: width, y: height - unit },
    { x: width / 2 + unit, y: height - unit },
    { x: width / 2, y: height },
    { x: width / 2 - unit, y: height - unit },
    { x: 0, y: height - unit },
  );
  return { width, height, points };
}

export function mergeGeometry(inputs: number) {
  const unit = 8;
  return routingGeometry(inputs, 2 * unit * inputs, 3 * unit);
}

/** A redraw follows the start until the reader moves the viewport away from the position we set. */
export const followEntry = ({ maybePrevious, current }: { maybePrevious: Option.Option<number>; current: number }) =>
  Option.getOrElse(
    Option.map(maybePrevious, (previous) => Math.abs(current - previous) < 1),
    () => true,
  );

export const layoutActivity = ({ boxes, connections }: { boxes: ActivityBox[]; connections: Connection[] }) => {
  const incoming = Map.groupBy(connections, (link) => link.to);
  const outgoing = Map.groupBy(connections, (link) => link.from);
  const target = (link: Connection) => (link.to.startsWith("merge:") ? "merge-in:" + link.from : "in:" + link.to);
  const source = (link: Connection) => (listAt(outgoing, link.from).length > 1 ? "exit:" + link.to : "out:" + link.from);
  const inputs = (box: ActivityBox) => {
    const links = listAt(incoming, box.id);
    const north = { width: 0, height: 0, layoutOptions: { "elk.port.side": "NORTH" } };
    if (!box.id.startsWith("merge:")) return [{ ...north, id: "in:" + box.id, x: box.width / 2, y: 0 }];
    return links.map((link, index) => ({
      ...north,
      id: target(link),
      x: peakX(box.width, links.length, index),
      y: 0,
    }));
  };
  const outputs = (box: ActivityBox) => {
    const south = { width: 0, height: 0, y: box.height, layoutOptions: { "elk.port.side": "SOUTH" } };
    const links = listAt(outgoing, box.id);
    return links.map((link, index) => ({
      ...south,
      id: source(link),
      x: Option.getOrElse(Arr.get(box.exits, index), () => peakX(box.width, links.length, index)),
    }));
  };
  const graph: ElkNode = {
    id: "diagram",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
      "elk.layered.spacing.nodeNodeBetweenLayers": "24",
      "elk.spacing.nodeNode": "22",
      "elk.spacing.edgeNode": "12",
      "elk.spacing.edgeEdge": "12",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "12",
      "elk.layered.spacing.edgeNodeBetweenLayers": "12",
      "elk.padding": "[top=8,left=12,bottom=12,right=12]",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.layered.nodePlacement.bk.fixedAlignment": "BALANCED",
    },
    children: boxes.map((box) => ({
      id: box.id,
      width: box.width,
      height: box.height,
      layoutOptions: { "elk.portConstraints": "FIXED_POS" },
      ports: [...inputs(box), ...outputs(box)],
    })),
    edges: connections.map((link, index) => ({ id: "path:" + index, sources: [source(link)], targets: [target(link)] })),
  };
  return new ELK().layout(graph);
};
