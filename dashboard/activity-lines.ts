import type { ElkPoint } from "elkjs/lib/elk-api"
import type { activityGraph, Connection, layoutActivity } from "./activity-graph"

interface Wire {
  link: Connection
  points: ElkPoint[]
  path: SVGPolylineElement
}

// ELK routes orthogonally. Test the actual segments in diagram coordinates so a
// wide hover target on one line never hides a neighbouring branch.
function distanceToWire(point: ElkPoint, points: ElkPoint[]) {
  let distance = Infinity
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const dx = Math.max(0, Math.min(a.x, b.x) - point.x, point.x - Math.max(a.x, b.x))
    const dy = Math.max(0, Math.min(a.y, b.y) - point.y, point.y - Math.max(a.y, b.y))
    distance = Math.min(distance, Math.hypot(dx, dy))
  }
  return distance
}

/** Keep a traced branch through a crossing, allowing a pixel of pointer jitter. */
export function wireAt(lines: Pick<Wire, "link" | "points">[], point: ElkPoint, scale: number, active: Connection[][]) {
  let nearest = 7
  let match: Connection | undefined
  for (const { link, points } of lines) {
    const distance = distanceToWire(point, points) * scale
    if (distance > 7) continue
    const score = distance - (active.some(route => route.includes(link)) ? 1 : 0)
    if (match && score >= nearest) continue
    nearest = score
    match = link
  }
  return match
}

export function drawLines(flow: HTMLElement, boxes: Map<string, HTMLElement>,
  layout: Awaited<ReturnType<typeof layoutActivity>>, { connections, routes }: ReturnType<typeof activityGraph>) {
  const svg = <K extends keyof SVGElementTagNameMap>(tag: K) => document.createElementNS("http://www.w3.org/2000/svg", tag)
  const wires = svg("svg")
  wires.setAttribute("class", "wires")
  wires.setAttribute("aria-hidden", "true")
  wires.innerHTML = '<defs><marker id="arrow" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M3 1 8 5 3 9" fill="none" stroke="currentColor" stroke-width="1.5"/></marker></defs>'
  const lines: Wire[] = []
  for (const edge of layout.edges ?? []) {
    const link = connections[Number(edge.id.slice("path:".length))]!
    for (const section of edge.sections ?? []) {
      const path = svg("polyline")
      const points = [section.startPoint, ...section.bendPoints ?? [], section.endPoint]
      path.setAttribute("points", points.map(point => point.x + "," + point.y).join(" "))
      path.dataset["from"] = link.from
      path.dataset["to"] = link.to
      if (link.arrow) path.setAttribute("marker-end", "url(#arrow)")
      wires.append(path)
      lines.push({ link, points, path })
    }
  }
  flow.prepend(wires)

  let active: Connection[][] = []
  let focused = ""
  function trace(next: Connection[][]) {
    if (next.length === active.length && next.every((route, i) => active[i] === route)) return
    active = next
    const links = new Set(active.flat())
    const nodes = new Set<string>()
    for (const { link, path } of lines) {
      const selected = links.has(link)
      path.classList.toggle("traced", selected)
      if (selected) {
        nodes.add(link.from)
        nodes.add(link.to)
        wires.append(path)
      }
    }
    for (const [id, box] of boxes) box.classList.toggle("traced", nodes.has(id))
    flow.classList.toggle("tracing", links.size > 0)
  }

  const labels = new Map<Element, string>()
  for (const [id, box] of boxes) {
    if (id.startsWith("line:") || id === "finished" || id.startsWith("decision:") || id.startsWith("merge:")) labels.set(box, id)
  }
  function labelOf(target: EventTarget | null) {
    if (!(target instanceof Element)) return ""
    const box = target.closest(".flow > *")
    return box ? labels.get(box) ?? "" : ""
  }
  const through = (id: string) => routes.filter(route => route.some(link => link.to === id))
  flow.addEventListener("focusin", event => {
    focused = event.target instanceof Element && event.target.matches(":focus-visible") ? labelOf(event.target) : ""
    trace(through(focused))
  })
  flow.addEventListener("focusout", () => { focused = ""; trace([]) })
  flow.onpointerleave = () => trace(through(focused))
  flow.onpointermove = event => {
    if (event.pointerType === "touch" || event.buttons) return
    let matches = through(labelOf(event.target))
    if (event.target === flow) {
      const bounds = flow.getBoundingClientRect()
      const scale = bounds.width / layout.width!
      const point = { x: (event.clientX - bounds.left) / scale, y: (event.clientY - bounds.top) / scale }
      const wire = wireAt(lines, point, scale, active)
      if (wire) matches = routes.filter(route => route.includes(wire))
    }
    // Keep the branch being followed across a crossing or shared stem. Entering
    // a stem directly shows every route it serves until the pointer picks one.
    const previous = matches.filter(route => active.includes(route))
    trace(previous.length ? previous : matches.length ? matches : through(focused))
  }
}
