import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js"
import type { ActivityEdge, ActivityInput, ActivityNode, ActivityStep, ActivityWorkflow } from "../src/activity"

export type ActivityShape =
  | { kind: "start"; input: ActivityInput }
  | { kind: "step"; step: ActivityStep; branch: boolean }
  | { kind: "decision"; step: ActivityStep }
  | { kind: "merge" }
  | { kind: "line"; edge: ActivityEdge; destination: ActivityNode; terminal: boolean; unique: boolean }
  | { kind: "end"; end: ActivityNode }
  | { kind: "finished" }
  | { kind: "stop" }

interface Connection { from: string; to: string; arrow: boolean }

/** Labels occupy their own measured box in the path. ELK routes both halves and keeps other lines off the label. */
export const activityGraph = (workflow: ActivityWorkflow) => {
  const nodes = new Map<string, ActivityShape>()
  const connections: Connection[] = []
  const incoming = Map.groupBy(workflow.edges, edge => edge.to)
  const outgoing = Map.groupBy(workflow.edges, edge => edge.from)
  const destinations = new Map([...workflow.steps, ...workflow.ends ?? []].map(node => [node.id, node]))
  const ends = new Set(workflow.ends?.map(end => end.id))
  const source = (id: string) => nodes.has("decision:" + id) ? "decision:" + id : "node:" + id
  const link = (from: string, to: string, arrow = true) => connections.push({ from, to, arrow })

  for (const input of workflow.inputs) nodes.set("node:" + input.id, { kind: "start", input })
  for (const step of workflow.steps) {
    const arrivals = incoming.get(step.id) ?? []
    const branch = arrivals.some(edge => (outgoing.get(edge.from)?.length ?? 0) > 1)
    const id = "node:" + step.id
    if (arrivals.length > 1) {
      nodes.set("merge:" + step.id, { kind: "merge" })
      link("merge:" + step.id, id)
    }
    nodes.set(id, { kind: "step", step, branch })
    if ((outgoing.get(step.id)?.length ?? 0) > 1) {
      nodes.set("decision:" + step.id, { kind: "decision", step })
      link(id, "decision:" + step.id)
    }
  }
  for (const end of workflow.ends ?? []) nodes.set("node:" + end.id, { kind: "end", end })
  for (const edge of workflow.edges) {
    const destination = destinations.get(edge.to)
    if (!destination || !nodes.has(source(edge.from))) throw new Error("Unknown endpoint for " + edge.id)
    const label = "line:" + edge.id
    nodes.set(label, { kind: "line", edge, destination, terminal: ends.has(edge.to), unique: incoming.get(edge.to)?.length === 1 })
    link(source(edge.from), label, false)
    link(label, nodes.has("merge:" + edge.to) ? "merge:" + edge.to : "node:" + edge.to)
  }
  const leaves = workflow.steps.filter(step => !outgoing.has(step.id))
  if (leaves.length) {
    nodes.set("finished", { kind: "finished" })
    nodes.set("stop", { kind: "stop" })
    for (const step of leaves) link(source(step.id), "finished", false)
    link("finished", "stop")
  }
  return { nodes, connections }
}

export interface ActivityBox { id: string; width: number; height: number }

/** A redraw follows the start until the reader moves the viewport away from the position we set. */
export const followEntry = ({ previous, current }: { previous: number | undefined; current: number }) =>
  previous === undefined || Math.abs(current - previous) < 1

export const layoutActivity = ({ boxes, connections }: { boxes: ActivityBox[]; connections: Connection[] }) => {
  const graph: ElkNode = {
    id: "diagram",
    layoutOptions: {
      "elk.algorithm": "layered", "elk.direction": "DOWN", "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.spacing.nodeNodeBetweenLayers": "24", "elk.spacing.nodeNode": "22",
      "elk.spacing.edgeNode": "12", "elk.padding": "[top=8,left=12,bottom=12,right=12]",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.layered.nodePlacement.bk.fixedAlignment": "BALANCED",
    },
    children: boxes.map(box => ({
      ...box,
      layoutOptions: { "elk.portConstraints": "FIXED_POS" },
      ports: [
        { id: "in:" + box.id, x: box.width / 2, y: 0, width: 0, height: 0, layoutOptions: { "elk.port.side": "NORTH" } },
        { id: "out:" + box.id, x: box.width / 2, y: box.height, width: 0, height: 0, layoutOptions: { "elk.port.side": "SOUTH" } },
      ],
    })),
    edges: connections.map(({ from, to }, index) => ({ id: "path:" + index, sources: ["out:" + from], targets: ["in:" + to] })),
  }
  return new ELK().layout(graph)
}
