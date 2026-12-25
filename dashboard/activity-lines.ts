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

/** Layout rebuilds every connection. An implicit Finished route has no queue, only its source step. */
export function routeSelection() {
  const key = (route: Connection[]) => {
    const first = route[0]!
    return first.to.startsWith("line:") ? first.to : first.from
  }
  let keys = new Set<string>()
  const select = (paths: Connection[][]) => {
    keys = new Set(paths.map(key))
    return paths
  }
  return { select, restore: (routes: Connection[][]) => select(routes.filter(route => keys.has(key(route)))) }
}

/** Index whole routes once, including both ends of a retry without duplicating a self-loop. */
export function traceRoutes(routes: Connection[][]) {
  const index = new Map<string, Connection[][]>()
  for (const route of routes) {
    const ids = new Set(route.flatMap(link => [link.from, link.to]))
    for (const id of ids) {
      const paths = index.get(id)
      if (paths) paths.push(route)
      else index.set(id, [route])
    }
  }
  const at = (id: string) => index.get(id) ?? []
  return {
    at,
    outcome({ source, edge }: { source: string; edge: string | undefined }) {
      // A legacy Finished outlet has no queue ID and can share its tail with other tasks.
      return edge === undefined ? at(source).filter(route => route[0]?.from === source) : at("line:" + edge)
    },
  }
}

interface DiagramLines {
  canvas: HTMLElement
  flow: HTMLElement
  boxes: Map<string, HTMLElement>
  layout: Awaited<ReturnType<typeof layoutActivity>>
  graph: ReturnType<typeof activityGraph>
  selection: ReturnType<typeof routeSelection>
  /** Aborted when a new layout redraws the lines over the same cards. */
  signal: AbortSignal
}

export function drawLines({ canvas, flow, boxes, layout, graph, selection, signal }: DiagramLines) {
  const { connections, routes, nodes } = graph
  const svg = <K extends keyof SVGElementTagNameMap>(tag: K) => flow.ownerDocument.createElementNS("http://www.w3.org/2000/svg", tag)
  const wires = svg("svg")
  wires.setAttribute("class", "wires")
  wires.setAttribute("aria-hidden", "true")
  const sections = (layout.edges ?? []).flatMap(edge => {
    const link = connections[Number(edge.id.slice("path:".length))]!
    return (edge.sections ?? []).map(section => ({
      link, points: [section.startPoint, ...section.bendPoints ?? [], section.endPoint],
    }))
  })
  const lines: Wire[] = crossingPaths(sections).map(({ points, d }, index) => {
    const { link } = sections[index]!
    const path = svg("path")
    path.setAttribute("d", d)
    path.dataset["from"] = link.from
    path.dataset["to"] = link.to
    wires.append(path)
    return { link, points, path }
  })
  flow.querySelector(":scope > .wires")?.remove()
  flow.prepend(wires)

  const index = traceRoutes(routes)
  const targets = new Map<Element, { paths: Connection[][]; task: boolean }>()
  for (const [id, box] of boxes) {
    const task = nodes.get(id)?.kind === "step"
    targets.set(box, { paths: index.at(id), task })
    if (task) box.querySelectorAll<HTMLElement>(".outcome").forEach(outcome => {
      const paths = index.outcome({ source: id, edge: outcome.dataset["outcome"] })
      targets.set(outcome, { paths, task: false })
    })
  }
  let active: Connection[][] = []
  let focused: Connection[][] = []
  let pinned = selection.restore(routes)
  function trace(next: Connection[][]) {
    if (next.length === active.length && next.every((route, i) => active[i] === route)) return
    active = next
    const links = new Set(active.flat())
    for (const { link, path } of lines) {
      const selected = links.has(link)
      path.classList.toggle("traced", selected)
      if (selected) wires.append(path)
    }
    const selected = new Set(active)
    for (const [target, { paths }] of targets) target.classList.toggle("traced", paths.some(path => selected.has(path)))
  }

  function routesOf(target: Element) {
    const label = target.closest(".outcome, .badge, .comment, .flow > *")
    const match = label && targets.get(label)
    return match && !match.task ? match.paths : []
  }
  function hit(event: MouseEvent) {
    if (!(event.target instanceof Element)) return []
    if (event.target !== flow) return routesOf(event.target)
    const bounds = flow.getBoundingClientRect()
    const scale = bounds.width / layout.width!
    const point = { x: (event.clientX - bounds.left) / scale, y: (event.clientY - bounds.top) / scale }
    return routesAt(lines, routes, point, scale, active)
  }
  const restore = () => trace(focused.length ? focused : pinned)
  restore()
  // The viewport suppresses clicks after a drag or pinch before they reach this handler.
  canvas.onclick = event => {
    const target = event.target
    if (!(target instanceof Element) || target.closest("button:not(.outcome)")) return
    const background = target === canvas || target === flow.parentElement || target === flow
    if (!background && !target.closest(".outcome, [data-edge], .merge, .line-handle, .final")) return
    pinned = selection.select(routesToHighlight(hit(event), active))
    trace(pinned)
  }
  flow.addEventListener("focusin", event => {
    focused = event.target instanceof Element && event.target.matches(":focus-visible") ? routesOf(event.target) : []
    restore()
  }, { signal })
  flow.addEventListener("focusout", () => { focused = []; restore() }, { signal })
  flow.onpointerleave = restore
  flow.onpointermove = event => {
    if (event.pointerType === "touch" || event.buttons || !(event.target instanceof Element)) return
    if (event.target.closest(".badge, .comment")) return trace(pinned)
    if (event.target.closest(".traced > .activity") && !event.target.closest(".outcome")) return
    const matches = hit(event)
    if (matches.length) trace(routesToHighlight(matches, active))
    else restore()
  }
}
