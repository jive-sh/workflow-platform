import type { ElkPoint } from "elkjs/lib/elk-api"
import { crossingPaths, type WirePoint } from "./activity-crossings"
import type { activityGraph, Connection, layoutActivity } from "./activity-graph"

interface Wire {
  link: Connection
  points: WirePoint[]
  path: SVGPathElement
}

// ELK segments are orthogonal. Project onto each segment to distinguish shared
// strokes from equally distant parallel lines on opposite sides of the pointer.
const clamp = (value: number, a: number, b: number) => Math.max(Math.min(a, b), Math.min(value, Math.max(a, b)))

export function routesAt(lines: Pick<Wire, "link" | "points">[], routes: Connection[][],
  point: ElkPoint, scale: number, active: Connection[][]) {
  let nearest = Infinity
  let hit: ElkPoint | undefined
  const matches = new Set<Connection>()
  for (const { link, points } of lines) {
    // Allow one pixel of jitter while following a single branch through a crossing.
    const selected = active.some(route => route.includes(link))
    const consider = (x: number, y: number, following: boolean) => {
      const distance = Math.hypot(point.x - x, point.y - y) * scale
      if (distance > 7) return
      const score = distance - (following ? 1 : 0)
      if (score < nearest) {
        nearest = score
        hit = { x, y }
        matches.clear()
      }
      if (score === nearest && hit?.x === x && hit.y === y) matches.add(link)
    }
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      const following = selected && (active.length === 1 || b.via !== undefined)
      if (b.via === "arc" && point.x > a.x) {
        // Project radially onto the right semicircle. The adjacent straight
        // segments already cover both ends for a pointer to its left.
        const centerY = (a.y + b.y) / 2
        const dx = point.x - a.x
        const dy = point.y - centerY
        const ratio = Math.abs(b.y - a.y) / (2 * Math.hypot(dx, dy))
        consider(a.x + dx * ratio, centerY + dy * ratio, following)
      }
      // A new trace picks the visible stroke. An existing trace can also
      // continue straight through the gap or across the chord of the bend.
      if (!b.via || following) consider(clamp(point.x, a.x, b.x), clamp(point.y, a.y, b.y), following)
    }
  }
  return routes.filter(route => route.some(link => matches.has(link)))
}

/** Keep the chosen branch on a shared stem. Entering the stem directly shows every route. */
export const routesToHighlight = (matches: Connection[][], active: Connection[][]) =>
  active.length === 1 && matches.includes(active[0]!) ? active : matches

export function drawLines(flow: HTMLElement, boxes: Map<string, HTMLElement>,
  layout: Awaited<ReturnType<typeof layoutActivity>>, { connections, routes }: ReturnType<typeof activityGraph>) {
  const svg = <K extends keyof SVGElementTagNameMap>(tag: K) => document.createElementNS("http://www.w3.org/2000/svg", tag)
  const wires = svg("svg")
  wires.setAttribute("class", "wires")
  wires.setAttribute("aria-hidden", "true")
  wires.innerHTML = '<defs><marker id="arrow" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M3 1 8 5 3 9" fill="none" stroke="currentColor" stroke-width="1.5"/></marker></defs>'
  const sections = (layout.edges ?? []).flatMap(edge => {
    const link = connections[Number(edge.id.slice("path:".length))]!
    return (edge.sections ?? []).map(section => ({
      link, arrow: link.arrow, points: [section.startPoint, ...section.bendPoints ?? [], section.endPoint],
    }))
  })
  const lines: Wire[] = crossingPaths(sections).map(({ points, d }, index) => {
    const { link } = sections[index]!
    const path = svg("path")
    path.setAttribute("d", d)
    path.dataset["from"] = link.from
    path.dataset["to"] = link.to
    if (link.arrow) path.setAttribute("marker-end", "url(#arrow)")
    wires.append(path)
    return { link, points, path }
  })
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
      matches = routesAt(lines, routes, point, scale, active)
    }
    trace(matches.length ? routesToHighlight(matches, active) : through(focused))
  }
}
