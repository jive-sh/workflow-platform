import type { ActivityData, ActivitySelection, ActivityView } from "./activity"
import { activityCard, metricClearance, reading } from "./activity-card"
import { activityDetails } from "./activity-details"
import { activityGraph, decisionGeometry, decisionWidth, layoutActivity } from "./activity-graph"
import { activityLegend, diagramFrame, element, routingOutline } from "./activity-legend"
import { drawLines } from "./activity-lines"
import { periods, statisticLabel, type Filters } from "./activity-readings"
import { activityViewport } from "./activity-viewport"
import type { DiagramPanGroup } from "./linked-panning"

type Control = Pick<HTMLElement, "hidden">

export function showActivityControls(
  { context, settings, units }: { context: Control; settings: Control; units: Control },
  mode: Filters["mode"] | undefined,
) {
  context.hidden = mode === undefined
  settings.hidden = units.hidden = mode !== "finished"
}

export function renderActivity({ host, data: initial }: { host: HTMLElement; data: ActivityData }, panGroup?: DiagramPanGroup): ActivityView {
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
  const canvas = element("section", "canvas")
  const definition = element("details")
  definition.id = "definition"
  const source = element("pre")
  definition.append(element("summary", "", "View definition"), source)
  editor.append(legend.toolbar, legend.key, context, settings, summary, canvas, definition)
  const details = activityDetails({ editor, signal })
  const viewport = activityViewport(canvas, signal, details.dismiss, panGroup)
  legend.toolbar.insertBefore(viewport.controls, legend.toggle)
  let selected = ""
  let sequence = 0
  let width = 0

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
    const { hours, metric, mode } = filters
    frame.theme(data.dark)
    legend.title.textContent = workflow.title
    legend.toggle.hidden = data.showLegend === false
    if (legend.toggle.hidden) legend.key.hidden = true
    canvas.setAttribute("aria-label", workflow.title)
    source.textContent = JSON.stringify(workflow, null, 2)
    showActivityControls({ context, settings, units }, runtime ? mode : undefined)
    if (!runtime) {
      summary.replaceChildren(element("span", "missing", "Task counts and metrics unavailable"))
    } else if (mode === "now") {
      const totals = element("div", "totals")
      for (const status of ["queued", "running"] as const) {
        totals.append(details.count({ label: workflow.title, data: runtime.workflow, status, asOf: runtime.asOf }, "workflow-count"))
      }
      summary.replaceChildren(element("strong", "", "Whole workflow"), totals)
    } else {
      units.textContent = {
        time: "Step time on cards · Waiting time on arrows",
        cpu: "CPU time for completed tasks",
        usage: "Usage by model and subscription window",
      }[metric]
      const window = runtime.workflow.windows[hours]
      const totals = element("div", "totals", window?.completed == null ? "Finished unavailable" : window.completed + " finished")
      summary.replaceChildren(element("strong", "", "Whole workflow · " + periods[hours]), totals, reading(filters, window))
    }
    width = canvas.clientWidth
    if (!width) return
    const flow = element("div", "flow measuring")
    const cardWidth = Math.min(308, Math.max(138, width - 42))
    flow.style.setProperty("--card", cardWidth + "px")
    flow.style.setProperty("--lane", Math.min(272, Math.max(132, Math.floor((width - 48) / 2))) + "px")
    const graph = activityGraph(workflow)
    const { nodes, connections } = graph
    const boxes = new Map<string, HTMLElement>()
    for (const [id, shape] of nodes) {
      const box = activityCard(shape, { data, filters, details, selected, select })
      boxes.set(id, box)
      flow.append(box)
    }
    canvas.querySelector(".measuring")?.remove()
    canvas.append(flow)
    // Measure the natural text first, then let the browser wrap it at the chosen width.
    const decisions = Array.from(nodes).flatMap(([id, shape]) => {
      if (shape.kind !== "decision") return []
      const box = boxes.get(id)!
      const questionWidth = box.querySelector<HTMLElement>(".question")!.offsetWidth
      const { outputs } = shape
      return [{ box, outputs, width: decisionWidth({ outputs, questionWidth, cardWidth }) }]
    })
    for (const { box, outputs, width } of decisions) {
      box.style.width = width + "px"
      box.style.setProperty("--peak", width / (2 * outputs) + "px")
    }
    // Keep comment buttons outside the interactive question, inside the outline.
    const rooms = decisions.map(({ box }) => ({ box, height: box.querySelector<HTMLElement>(".annotation")?.offsetHeight }))
    for (const { box, height } of rooms) if (height) box.style.setProperty("--annotation-room", height + "px")
    for (const badges of Array.from(flow.querySelectorAll<HTMLElement>(".badges"))) {
      const count = badges.parentElement!.querySelector<HTMLElement>(".step-count")
      badges.style.maxWidth = Math.max(31, badges.parentElement!.offsetWidth - (count?.offsetWidth ?? 0)) + "px"
      badges.parentElement!.style.setProperty("--badge-room", Math.max(badges.offsetHeight, count?.offsetHeight ?? 0) - 6 + "px")
    }
    const clearances = Array.from(flow.querySelectorAll<HTMLElement>(".step-metric"), pill => {
      const card = pill.parentElement!
      return { card, space: metricClearance({ card, metric: pill, annotated: card.nextElementSibling !== null }) }
    })
    for (const { card, space } of clearances) if (space) card.style.marginBottom = space + "px"
    const measured = Array.from(boxes, ([id, box]) => ({ id, width: box.offsetWidth, height: box.offsetHeight }))
    for (const box of measured) {
      const shape = nodes.get(box.id)!
      if (shape.kind !== "decision") continue
      const decision = boxes.get(box.id)!.querySelector<HTMLElement>(".decision")!
      decision.insertAdjacentHTML("afterbegin", routingOutline(decisionGeometry(shape.outputs, box)))
    }
    void layoutActivity({ boxes: measured, connections }).then(layout => {
      if (signal.aborted || generation !== sequence) return
      flow.style.width = layout.width + "px"
      flow.style.height = layout.height + "px"
      for (const positioned of layout.children ?? []) {
        const box = boxes.get(positioned.id)!
        box.style.left = positioned.x + "px"
        box.style.top = positioned.y + "px"
      }
      drawLines(flow, boxes, layout, graph)
      viewport.show(flow)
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
      // Keep the original selector for hosts that automate the second tab.
      button.dataset[key] = key === "mode" && value === "finished" ? "arrivals" : String(value)
      if (key === "mode") button.setAttribute("aria-description", value === "now"
        ? "Inspect tasks waiting or running now, regardless of when they started."
        : "Show counts, percentages and statistics for tasks that finished the workflow in the selected period.")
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
  controls("mode", "Diagram counts", ["now", "finished"], value => value === "now" ? "In progress" : "Finished")
  context.append(units)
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
        viewport.clear()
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
