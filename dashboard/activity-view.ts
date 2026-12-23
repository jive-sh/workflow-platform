import type { ActivityData, ActivitySelection, ActivityView } from "./activity"
import { activityCard, reading } from "./activity-card"
import { activityDetails } from "./activity-details"
import { activityGraph, followEntry, layoutActivity } from "./activity-graph"
import { activityLegend, diagramFrame, element } from "./activity-legend"
import { periods, statisticLabel, type Filters } from "./activity-readings"

function drawLines(layout: Awaited<ReturnType<typeof layoutActivity>>, connections: ReturnType<typeof activityGraph>["connections"]) {
  const svg = (tag: string) => document.createElementNS("http://www.w3.org/2000/svg", tag)
  const wires = svg("svg")
  wires.setAttribute("class", "wires")
  wires.setAttribute("aria-hidden", "true")
  wires.innerHTML = '<defs><marker id="arrow" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M3 1 8 5 3 9" fill="none" stroke="currentColor" stroke-width="1.5"/></marker></defs>'
  for (const edge of layout.edges ?? []) {
    const arrow = connections[Number(edge.id.slice("path:".length))]?.arrow
    for (const section of edge.sections ?? []) {
      const path = svg("polyline")
      const points = [section.startPoint, ...section.bendPoints ?? [], section.endPoint]
      path.setAttribute("points", points.map(point => point.x + "," + point.y).join(" "))
      path.setAttribute("fill", "none")
      path.setAttribute("stroke", "currentColor")
      path.setAttribute("stroke-width", "1.5")
      path.setAttribute("stroke-linejoin", "round")
      if (arrow) path.setAttribute("marker-end", "url(#arrow)")
      wires.append(path)
    }
  }
  return wires
}

export function renderActivity({ host, data: initial }: { host: HTMLElement; data: ActivityData }): ActivityView {
  let data = initial
  const filters: Filters = { metric: "time", stat: "p90", hours: 24, mode: "now" }
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  const frame = diagramFrame(host)
  const { editor } = frame
  const legend = activityLegend()
  const settings = element("div", "settings")
  const context = element("div", "context")
  const summary = element("div", "workflow-summary")
  const units = element("span")
  units.id = "units"
  units.setAttribute("aria-live", "polite")
  context.append(units)
  const canvas = element("section", "canvas")
  const definition = element("details")
  definition.id = "definition"
  const source = element("pre")
  definition.append(element("summary", "", "View definition"), source)
  editor.append(legend.toolbar, legend.key, settings, context, summary, canvas, definition)
  const details = activityDetails({ editor, signal })
  canvas.addEventListener("scroll", details.dismiss, { signal })
  let selected = ""
  let sequence = 0
  let width = 0
  let entryOffset: number | undefined
  let panned = false

  function select(selection: ActivitySelection) {
    selected = selected === selection.key ? "" : selection.key
    for (const node of Array.from(canvas.querySelectorAll<HTMLElement>(".activity"))) {
      node.querySelector(".copy")?.setAttribute("aria-pressed", String(node.dataset["key"] === selected))
    }
    const open = data.onSelect ?? data.onComment
    open?.(selection)
  }

  function draw() {
    if (signal.aborted) return
    details.dismiss()
    const generation = ++sequence
    const { workflow, runtime } = data
    const { hours, metric } = filters
    frame.theme(data.dark)
    legend.title.textContent = workflow.title
    legend.toggle.hidden = data.showLegend === false
    if (legend.toggle.hidden) legend.key.hidden = true
    canvas.setAttribute("aria-label", workflow.title)
    source.textContent = JSON.stringify(workflow, null, 2)
    units.textContent = {
      time: "Step time on cards · Queue time on arrows",
      cpu: "CPU time for completed tasks",
      usage: "Usage by model and subscription window",
    }[metric]
    const window = runtime?.workflow.windows[hours]
    settings.hidden = context.hidden = runtime === undefined
    const totals = element("div", "totals")
    totals.append(element("span", "", window?.count == null ? "Arrivals unavailable" : window.count === 1 ? "1 arrival" : window.count + " arrivals"),
      element("span", "", window?.completed == null ? "Finished unavailable" : window.completed + " finished"))
    if (runtime) summary.replaceChildren(element("strong", "", "Whole workflow · " + periods[hours]), totals, reading(filters, window))
    else summary.replaceChildren(element("span", "missing", "Task counts and metrics unavailable"))
    width = canvas.clientWidth
    if (!width) return
    const flow = element("div", "flow measuring")
    flow.style.setProperty("--card", Math.min(308, Math.max(138, width - 42)) + "px")
    flow.style.setProperty("--lane", Math.min(272, Math.max(132, Math.floor((width - 48) / 2))) + "px")
    const { nodes, connections } = activityGraph(workflow)
    const boxes = new Map<string, HTMLElement>()
    for (const [id, shape] of nodes) {
      const box = activityCard(shape, { data, filters, details, selected, select })
      boxes.set(id, box)
      flow.append(box)
    }
    canvas.querySelector(".measuring")?.remove()
    canvas.append(flow)
    for (const question of Array.from(flow.querySelectorAll<HTMLElement>(".question"))) {
      question.parentElement!.style.setProperty("--question-room", Math.max(17, question.offsetHeight / 2) + "px")
    }
    for (const badges of Array.from(flow.querySelectorAll<HTMLElement>(".badges"))) {
      const running = badges.parentElement!.querySelector<HTMLElement>(".running")
      badges.style.maxWidth = Math.max(31, badges.parentElement!.offsetWidth - (running?.offsetWidth ?? 0)) + "px"
      badges.parentElement!.style.setProperty("--badge-room", badges.offsetHeight - 6 + "px")
    }
    const measured = Array.from(boxes, ([id, box]) => ({ id, width: box.offsetWidth, height: box.offsetHeight }))
    void layoutActivity({ boxes: measured, connections }).then(layout => {
      if (signal.aborted || generation !== sequence) return
      flow.style.width = layout.width + "px"
      flow.style.height = layout.height + "px"
      for (const positioned of layout.children ?? []) {
        const box = boxes.get(positioned.id)!
        box.style.left = positioned.x + "px"
        box.style.top = positioned.y + "px"
      }
      flow.prepend(drawLines(layout, connections))
      const previousLeft = canvas.scrollLeft
      panned ||= !followEntry({ previous: entryOffset, current: previousLeft })
      flow.classList.remove("measuring")
      canvas.replaceChildren(flow)
      if (panned) {
        canvas.scrollLeft = previousLeft
      } else {
        const start = flow.querySelector<HTMLElement>(".start")
        if (start) canvas.scrollLeft = start.getBoundingClientRect().left - canvas.getBoundingClientRect().left + canvas.scrollLeft - (width - start.offsetWidth) / 2
        entryOffset = canvas.scrollLeft
      }
    }).catch(() => {
      if (!signal.aborted && generation === sequence) canvas.replaceChildren(element("p", "empty", "Diagram unavailable"))
    })
  }

  function controls<Key extends keyof Filters>(key: Key, title: string, choices: readonly Filters[Key][], label: (choice: Filters[Key]) => string) {
    const group = element("div", "segmented")
    group.setAttribute("role", "group")
    group.setAttribute("aria-label", title)
    group.dataset["control"] = key
    for (const value of choices) {
      const button = element("button", "", label(value))
      button.dataset[key] = String(value)
      button.setAttribute("aria-pressed", String(filters[key] === value))
      button.onclick = () => {
        filters[key] = value
        group.querySelectorAll("button").forEach(item => item.setAttribute("aria-pressed", String(item === button)))
        draw()
      }
      group.append(button)
    }
    const container = key === "mode" ? context : settings
    container.append(group)
  }
  controls("metric", "Metric", ["time", "usage", "cpu"], value => ({ time: "Time", usage: "Usage", cpu: "CPU" })[value])
  controls("stat", "Statistic", ["total", "p50", "p90", "p99"], statisticLabel)
  controls("hours", "Lookback", [1, 24, 168], value => periods[value])
  controls("mode", "Arrow counts", ["now", "arrivals"], value => value === "now" ? "Queued now" : "Arrivals")
  const resize = new ResizeObserver(() => { if (width !== canvas.clientWidth) draw() })
  resize.observe(canvas)
  draw()
  return {
    scroller: canvas,
    update(next) {
      details.clearTasks()
      const current = canvas.querySelector<HTMLElement>(".flow")
      if (current) current.inert = true
      if (next.workflow.id !== data.workflow.id) {
        canvas.replaceChildren()
        entryOffset = undefined
        panned = false
        selected = ""
      }
      const { runtime: _previous, ...options } = data
      data = { ...options, ...next }
      draw()
    },
    setCommentCounts(commentCounts) {
      data = { ...data, commentCounts }
      draw()
    },
    destroy() {
      lifecycle.abort()
      resize.disconnect()
      details.clearTasks()
      frame.destroy()
    },
  }
}
