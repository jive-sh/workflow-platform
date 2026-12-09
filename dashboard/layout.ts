/// <reference path="./bpmn-moddle.d.ts" />
// Lays a BPMN workflow out top to bottom with ELK's layered algorithm and orthogonal lines, like a UML activity diagram,
// and writes the result into the document's BPMN DI (shape bounds, line waypoints, label bounds). It runs in the browser
// when a view opens, so a workflow's .bpmn needs no layout of its own.
import { BpmnModdle } from "bpmn-moddle"
import ELK, { type ElkExtendedEdge, type ElkNode } from "elkjs/lib/elk.bundled.js"
import { BADGE_ROOM } from "./badge-room"
import { flowLabelLines, nodeShape, textWidth, type NodeShape } from "./shapes"

interface BpmnElement {
  readonly $type: string
  readonly id: string
  readonly name?: string
  readonly $attrs?: Readonly<Record<string, string>>
  readonly incoming?: ReadonlyArray<BpmnElement>
  readonly outgoing?: ReadonlyArray<BpmnElement>
  readonly sourceRef?: BpmnElement
  readonly targetRef?: BpmnElement
  readonly loopCharacteristics?: unknown
  readonly flowElements?: ReadonlyArray<BpmnElement>
  readonly artifacts?: ReadonlyArray<BpmnElement>
}

const LABEL_HEIGHT = 16

const layoutOptions: Record<string, string> = {
  "elk.algorithm": "layered",
  "elk.direction": "DOWN",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.layered.feedbackEdges": "true",
  // The file's order decides which line goes against the flow, such as a loop back to an earlier step.
  "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  "elk.layered.spacing.nodeNodeBetweenLayers": "44",
  "elk.spacing.nodeNode": "96",
  "elk.spacing.edgeNode": "20",
  "elk.spacing.edgeEdge": "14",
  "elk.spacing.edgeLabel": "4",
  "elk.spacing.componentComponent": "70",
  "elk.layered.edgeLabels.sideSelection": "SMART_DOWN",
  "elk.padding": "[top=20,left=20,bottom=20,right=20]",
}

/** The ELK box of one element: one with its name beside it is wide enough for the name on both sides, so the shape stays at the box's centre, where ELK attaches lines. */
const elkBox = (shape: NodeShape): { readonly width: number; readonly height: number } =>
  shape.labelBeside === null ? { width: shape.width, height: shape.height } : { width: shape.width + 2 * (8 + shape.labelBeside), height: shape.height }

export type Point = { readonly x: number; readonly y: number }
/** Where a drawn shape sits inside its ELK box: its middle, and its top and bottom. */
export interface Placed {
  readonly centreX: number
  readonly centreY: number
  readonly halfWidth: number
  readonly top: number
  readonly bottom: number
}

/**
 * ELK attaches lines anywhere along a box, and the box of an element with its name beside it is wider than its shape.
 * So a line that leaves such a box away from its middle is moved to leave the shape itself: from its bottom middle, or
 * its side when it leaves sideways at mid-height, with one bend to rejoin ELK's route.
 */
export const leaveShape = (points: ReadonlyArray<Point>, shape: Placed): ReadonlyArray<Point> => {
  const [first, second] = points
  if (first === undefined || second === undefined || Math.abs(first.x - shape.centreX) < 1) return points
  const leavesSideways = Math.abs(first.y - shape.centreY) < 1
  if (leavesSideways) return [{ x: shape.centreX + Math.sign(first.x - shape.centreX) * shape.halfWidth, y: first.y }, ...points.slice(1)]
  // A branch heading off to one side leaves from that side's corner, as a UML decision's branches do, so two branches
  // never share the bottom point and each keeps clear of the other's label.
  if (Math.abs(first.x - shape.centreX) > shape.halfWidth) {
    const corner = { x: shape.centreX + Math.sign(first.x - shape.centreX) * shape.halfWidth, y: shape.centreY }
    return [corner, { x: first.x, y: shape.centreY }, ...points.slice(1)]
  }
  if (points.length === 2) {
    const middle = (first.y + second.y) / 2
    return [{ x: shape.centreX, y: shape.bottom }, { x: shape.centreX, y: middle }, { x: second.x, y: middle }, second]
  }
  return [{ x: shape.centreX, y: shape.bottom }, { x: shape.centreX, y: second.y }, ...points.slice(2)]
}

/** The same at the line's end: into the shape's top middle, or its side. */
export const enterShape = (points: ReadonlyArray<Point>, shape: Placed): ReadonlyArray<Point> =>
  [...leaveShape([...points].reverse(), { ...shape, bottom: shape.top })].reverse()

/** A workflow's BPMN, laid out: the document with its diagram (DI) replaced, and how many shapes and lines it drew. */
export interface LaidOut {
  readonly xml: string
  readonly shapes: number
  readonly lines: number
}

export interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Whether the orthogonal line through `points` crosses `rect`, or comes within a unit of it. */
const crosses = (points: ReadonlyArray<Point>, rect: Rect): boolean =>
  points.slice(1).some((to, index) => {
    const from = points[index]!
    return (
      Math.max(from.x, to.x) >= rect.x - 1 &&
      Math.min(from.x, to.x) <= rect.x + rect.width + 1 &&
      Math.max(from.y, to.y) >= rect.y - 1 &&
      Math.min(from.y, to.y) <= rect.y + rect.height + 1
    )
  })

/**
 * Where an event's name goes, so no drawn line runs through it: level with it on its right, else on its left, else
 * below its right, below its left, above its right or above its left (clear of lines entering its sides at mid-height
 * and of those entering its top or leaving its bottom), else centred above or below it; the first place no line
 * crosses. Its ELK box holds the name's width on both sides. When every place is crossed, the one fewest lines cross.
 */
export const eventLabelRect = (input: { readonly shape: Placed; readonly width: number; readonly lines: ReadonlyArray<ReadonlyArray<Point>> }): Rect => {
  const { shape, width } = input
  const right = shape.centreX + shape.halfWidth + 4
  const left = shape.centreX - shape.halfWidth - 4 - width
  const level = shape.centreY - LABEL_HEIGHT / 2
  const below = shape.bottom + 2
  const above = shape.top - 2 - LABEL_HEIGHT
  const places: ReadonlyArray<Rect> = [
    { x: right + 4, y: level, width, height: LABEL_HEIGHT },
    { x: left - 4, y: level, width, height: LABEL_HEIGHT },
    { x: right, y: below, width, height: LABEL_HEIGHT },
    { x: left, y: below, width, height: LABEL_HEIGHT },
    { x: right, y: above, width, height: LABEL_HEIGHT },
    { x: left, y: above, width, height: LABEL_HEIGHT },
    { x: shape.centreX - width / 2, y: above - 2, width, height: LABEL_HEIGHT },
    { x: shape.centreX - width / 2, y: below + 2, width, height: LABEL_HEIGHT },
  ]
  const crossings = places.map((place) => input.lines.filter((line) => crosses(line, place)).length)
  return places[crossings.indexOf(Math.min(...crossings))]!
}

/**
 * Lays out the first process of `xml` and returns the document with that layout as its only diagram. Its lines are its
 * sequence flows and its associations (the dashed arrows `annotateBpmnWithGraph` adds), in the file's order. Set `reserveBadgeSpace: false` for a diagram without metric badges.
 */
export const layOutBpmn = async (xml: string, options: { readonly reserveBadgeSpace?: boolean } = {}): Promise<LaidOut> => {
  const moddle = new BpmnModdle()
  const parsed = await moddle.fromXML(xml)
  const definitions = parsed.rootElement as unknown as { rootElements?: ReadonlyArray<BpmnElement>; diagrams: Array<unknown> }
  const process = (definitions.rootElements ?? []).find((element) => element.$type === "bpmn:Process")
  if (process === undefined) throw new Error("the BPMN document has no process")
  const elements = process.flowElements ?? []
  const nodes = elements.filter((element) => element.$type !== "bpmn:SequenceFlow")
  const connections = [...elements.filter((element) => element.$type === "bpmn:SequenceFlow"), ...(process.artifacts ?? []).filter((element) => element.$type === "bpmn:Association")]
  const shapes = new Map(nodes.map((node) => [node.id, nodeShape(node)]))

  const graph: ElkNode = {
    id: process.id,
    layoutOptions,
    children: nodes.map((node) => {
      const { width, height } = elkBox(shapes.get(node.id)!)
      const hasBadge = node.$attrs?.["jive:export"] !== undefined || node.$attrs?.["jive:end"] !== undefined
      // Keep the shape centred on the box so its routes still attach at the centre.
      const extra = options.reserveBadgeSpace !== false && hasBadge ? 2 * BADGE_ROOM : 0
      return { id: node.id, width: width + extra, height }
    }),
    edges: connections.map((connection): ElkExtendedEdge => {
      const lines = flowLabelLines(connection)
      return {
        id: connection.id,
        sources: [connection.sourceRef!.id],
        targets: [connection.targetRef!.id],
        labels:
          lines.length === 0
            ? []
            : [{ id: `${connection.id}_label`, text: lines.join("\n"), width: Math.max(...lines.map((line) => textWidth(line, 11))) + 6, height: LABEL_HEIGHT * lines.length }],
      }
    }),
  }
  const laid = await new ELK().layout(graph)

  const bounds = (rect: Rect) => moddle.create("dc:Bounds", { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) })
  const byId = new Map([...elements, ...connections].map((element) => [element.id, element]))
  const placed = new Map<string, Placed>()
  for (const child of laid.children ?? []) {
    const shape = shapes.get(child.id)!
    const shapeX = (child.x ?? 0) + ((child.width ?? 0) - shape.width) / 2
    const y = child.y ?? 0
    placed.set(child.id, { centreX: shapeX + shape.width / 2, centreY: y + shape.height / 2, halfWidth: shape.width / 2, top: y, bottom: y + shape.height })
  }
  const routes = ((laid.edges ?? []) as ReadonlyArray<ElkExtendedEdge>).flatMap((edge) => {
    const section = edge.sections?.[0]
    if (section === undefined) return []
    const routed = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]
    const from = placed.get(edge.sources[0] ?? "")
    const to = placed.get(edge.targets[0] ?? "")
    const leaving = from === undefined ? routed : leaveShape(routed, from)
    return [{ edge, points: to === undefined ? leaving : enterShape(leaving, to) }]
  })

  const planeElements: Array<unknown> = []
  for (const [id, at] of placed) {
    const shape = shapes.get(id)!
    // A decision's question sits above its right corner, clear of the branch leaving that corner; an event's name goes
    // where no line crosses it.
    const label =
      shape.labelBeside === null
        ? undefined
        : shape.kind === "decision"
          ? { x: at.centreX + shape.width * 0.25, y: at.top - LABEL_HEIGHT, width: shape.labelBeside, height: LABEL_HEIGHT }
          : eventLabelRect({ shape: at, width: shape.labelBeside, lines: routes.map((route) => route.points) })
    planeElements.push(
      moddle.create("bpmndi:BPMNShape", {
        id: `${id}_di`,
        bpmnElement: byId.get(id),
        bounds: bounds({ x: at.centreX - shape.width / 2, y: at.top, width: shape.width, height: shape.height }),
        ...(label === undefined ? {} : { label: moddle.create("bpmndi:BPMNLabel", { bounds: bounds(label) }) }),
      }),
    )
  }
  for (const { edge, points } of routes) {
    const label = edge.labels?.[0]
    planeElements.push(
      moddle.create("bpmndi:BPMNEdge", {
        id: `${edge.id}_di`,
        bpmnElement: byId.get(edge.id),
        waypoint: points.map((point) => moddle.create("dc:Point", { x: Math.round(point.x), y: Math.round(point.y) })),
        ...(label === undefined || label.x === undefined || label.y === undefined
          ? {}
          : { label: moddle.create("bpmndi:BPMNLabel", { bounds: bounds({ x: label.x, y: label.y, width: label.width ?? 0, height: label.height ?? 0 }) }) }),
      }),
    )
  }
  const plane = moddle.create("bpmndi:BPMNPlane", { id: `${process.id}_plane`, bpmnElement: process, planeElement: planeElements })
  definitions.diagrams = [moddle.create("bpmndi:BPMNDiagram", { id: `${process.id}_diagram`, plane })]
  const written = await moddle.toXML(definitions as never, { format: true })
  return { xml: written.xml, shapes: laid.children?.length ?? 0, lines: laid.edges?.length ?? 0 }
}
