import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js"
import type { ActivityEdge, ActivityInput, ActivityNode, ActivityStep, ActivityWorkflow } from "../src/activity"

export type ActivityShape =
  | { kind: "start"; input: ActivityInput }
  | { kind: "step"; step: ActivityStep; branch: boolean }
  | { kind: "decision"; step: ActivityStep; outputs: number }
  | { kind: "merge"; inputs: number }
  | { kind: "line"; edge: ActivityEdge; destination: ActivityNode; terminal: boolean; unique: boolean; label: string }
  | { kind: "end"; end: ActivityNode }
  | { kind: "finished" }
  | { kind: "stop" }

export interface Connection { from: string; to: string; arrow: boolean }

/** Labels occupy their own measured box in the path. ELK routes both halves and keeps other lines off the label. */
export const activityGraph = (workflow: ActivityWorkflow) => {
  const nodes = new Map<string, ActivityShape>()
  const connections: Connection[] = []
  const routes: Connection[][] = []
  const splits = new Map<string, Connection>()
  const joins = new Map<string, Connection>()
  const incoming = Map.groupBy(workflow.edges, edge => edge.to)
  const outgoing = Map.groupBy(workflow.edges, edge => edge.from)
  const destinations = new Map([...workflow.steps, ...workflow.ends ?? []].map(node => [node.id, node]))
  const ends = new Set(workflow.ends?.map(end => end.id))
  const source = (id: string) => nodes.has("decision:" + id) ? "decision:" + id : "node:" + id
  const link = (from: string, to: string, arrow = true) => {
    const connection = { from, to, arrow }
    connections.push(connection)
    return connection
  }
  const joinArrivals = (id: string) => {
    const arrivals = incoming.get(id) ?? []
    if (arrivals.length > 1) {
      const merge = "merge:" + id
      nodes.set(merge, { kind: "merge", inputs: arrivals.length })
      joins.set(id, link(merge, "node:" + id))
    }
    return arrivals
  }

  for (const input of workflow.inputs) nodes.set("node:" + input.id, { kind: "start", input })
  for (const step of workflow.steps) {
    const arrivals = joinArrivals(step.id)
    const branch = arrivals.some(edge => (outgoing.get(edge.from)?.length ?? 0) > 1)
    const id = "node:" + step.id
    nodes.set(id, { kind: "step", step, branch })
    const outputs = outgoing.get(step.id)?.length ?? 0
    if (outputs > 1) {
      nodes.set("decision:" + step.id, { kind: "decision", step, outputs })
      splits.set(step.id, link(id, "decision:" + step.id))
    }
  }
  for (const end of workflow.ends ?? []) {
    joinArrivals(end.id)
    nodes.set("node:" + end.id, { kind: "end", end })
  }
  for (const edge of workflow.edges) {
    const destination = destinations.get(edge.to)
    if (!destination || !nodes.has(source(edge.from))) throw new Error("Unknown endpoint for " + edge.id)
    const label = "line:" + edge.id
    const split = splits.get(edge.from)
    nodes.set(label, {
      kind: "line", edge, destination, terminal: ends.has(edge.to), unique: incoming.get(edge.to)?.length === 1,
      label: edge.guard || (split ? destination.title : ""),
    })
    const join = joins.get(edge.to)
    routes.push([
      ...(split ? [split] : []),
      link(source(edge.from), label, split !== undefined),
      link(label, join?.from ?? "node:" + edge.to),
      ...(join ? [join] : []),
    ])
  }
  const leaves = workflow.steps.filter(step => !outgoing.has(step.id))
  if (leaves.length) {
    nodes.set("finished", { kind: "finished" })
    nodes.set("stop", { kind: "stop" })
    const stop = link("finished", "stop")
    for (const step of leaves) routes.push([link(source(step.id), "finished", false), stop])
  }
  return { nodes, connections, routes }
}

export interface ActivityBox { id: string; width: number; height: number }

const peakX = (width: number, count: number, index: number) => width * (index + 0.5) / count

function routingGeometry(count: number, width: number, height: number) {
  const unit = width / (2 * count)
  const points = [{ x: 0, y: unit }]
  for (let index = 0; index < count; index++) {
    const x = peakX(width, count, index)
    points.push({ x, y: 0 }, { x: x + unit, y: unit })
  }
  points.push(
    { x: width, y: height - unit },
    { x: width / 2 + unit, y: height - unit },
    { x: width / 2, y: height },
    { x: width / 2 - unit, y: height - unit },
    { x: 0, y: height - unit },
  )
  return { width, height, points }
}

export function mergeGeometry(inputs: number) {
  const unit = 8
  return routingGeometry(inputs, 2 * unit * inputs, 3 * unit)
}

// Start with one 42px span per answer at the diagram's 12px question size.
// Aim for three lines before wrapping further at the card width. Whole-pixel
// half-spans keep the measured box and its 45° tips on the same coordinates.
export function decisionWidth({ outputs, questionWidth, cardWidth }: {
  outputs: number; questionWidth: number; cardWidth: number
}) {
  const halves = 2 * outputs
  const preferred = Math.ceil((questionWidth / 3 + 16) / halves)
  return halves * Math.max(21, Math.min(preferred, Math.floor(cardWidth / halves)))
}

export function decisionGeometry(outputs: number, { width, height }: Pick<ActivityBox, "width" | "height">) {
  const { points } = routingGeometry(outputs, width, height)
  return { width, height, points: points.map(({ x, y }) => ({ x, y: height - y })) }
}

/** A redraw follows the start until the reader moves the viewport away from the position we set. */
export const followEntry = ({ previous, current }: { previous: number | undefined; current: number }) =>
  previous === undefined || Math.abs(current - previous) < 1

export const layoutActivity = ({ boxes, connections }: { boxes: ActivityBox[]; connections: Connection[] }) => {
  const incoming = Map.groupBy(connections, link => link.to)
  const outgoing = Map.groupBy(connections, link => link.from)
  const target = (link: Connection) => link.to.startsWith("merge:") ? "merge-in:" + link.from : "in:" + link.to
  const source = (link: Connection) => link.from.startsWith("decision:") ? "decision-out:" + link.to : "out:" + link.from
  const inputs = (box: ActivityBox) => {
    const links = incoming.get(box.id) ?? []
    const north = { width: 0, height: 0, layoutOptions: { "elk.port.side": "NORTH" } }
    if (!box.id.startsWith("merge:")) return [{ ...north, id: "in:" + box.id, x: box.width / 2, y: 0 }]
    return links.map((link, index) => ({
      ...north, id: target(link), x: peakX(box.width, links.length, index), y: 0,
    }))
  }
  const outputs = (box: ActivityBox) => {
    const south = { width: 0, height: 0, y: box.height, layoutOptions: { "elk.port.side": "SOUTH" } }
    if (!box.id.startsWith("decision:")) return [{ ...south, id: "out:" + box.id, x: box.width / 2 }]
    const links = outgoing.get(box.id) ?? []
    return links.map((link, index) => ({
      ...south, id: source(link), x: peakX(box.width, links.length, index),
    }))
  }
  const graph: ElkNode = {
    id: "diagram",
    layoutOptions: {
      "elk.algorithm": "layered", "elk.direction": "DOWN", "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
      "elk.layered.spacing.nodeNodeBetweenLayers": "24", "elk.spacing.nodeNode": "22",
      "elk.spacing.edgeNode": "12", "elk.padding": "[top=8,left=12,bottom=12,right=12]",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.layered.nodePlacement.bk.fixedAlignment": "BALANCED",
    },
    children: boxes.map(box => ({
      ...box,
      layoutOptions: { "elk.portConstraints": "FIXED_POS" },
      ports: [...inputs(box), ...outputs(box)],
    })),
    edges: connections.map((link, index) => ({ id: "path:" + index, sources: [source(link)], targets: [target(link)] })),
  }
  return new ELK().layout(graph)
}
