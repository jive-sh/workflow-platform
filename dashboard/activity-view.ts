import type { ActivityData, ActivityOptions, ActivitySelection, ActivityView } from "./activity"
import { activityCard, reading, taskOutline } from "./activity-card"
import { activityDetails } from "./activity-details"
import { activityFullscreen } from "./activity-fullscreen"
import { activityGraph, layoutActivity } from "./activity-graph"
import { activityLegend, diagramFrame, element } from "./activity-legend"
import { drawLines, routeSelection } from "./activity-lines"
import { modelPanelsHtml } from "./activity-model-panels"
import { periods, statisticLabel, statistics, type Filters } from "./activity-readings"
import { reconcile, reconcileChildren } from "./activity-reconcile"
import { activityViewport } from "./activity-viewport"

type Control = Pick<HTMLElement, "hidden">

export function showActivityControls(
  { context, settings, units }: { context: Control; settings: Control; units: Control },
  mode: Filters["mode"] | undefined,
) {
  context.hidden = mode === undefined
  settings.hidden = units.hidden = mode !== "finished"
}

export function renderActivity({ host, data: initial, panGroup, getVisibleRange, fullscreen, overlay, onFullscreenChange }: {
  host: HTMLElement; data: ActivityData
  panGroup: ActivityOptions["panGroup"]; getVisibleRange: ActivityOptions["getVisibleRange"]
  fullscreen: ActivityOptions["fullscreen"]; overlay: ActivityOptions["overlay"]
  onFullscreenChange: ActivityOptions["onFullscreenChange"]
}): ActivityView {
  let data = initial
  const filters: Filters = { metric: "time", stat: "p90", hours: 24, mode: "now" }
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  const frame = diagramFrame(host)
  const { editor } = frame
  const legend = activityLegend({ signal, getVisibleRange })
  const heading = element("div", "diagram-heading")
  heading.append(legend.toolbar, legend.key)
  const settings = element("div", "settings")
  const context = element("div", "context")
  const summary = element("div", "workflow-summary")
  const units = element("span")
  units.id = "units"
  units.setAttribute("aria-live", "polite")
  const canvas = element("section", "canvas")
  const modelPanels = element("div", "model-panels")
  modelPanels.innerHTML = modelPanelsHtml(data)
  const definition = element("details")
  definition.id = "definition"
  const source = element("pre")
  definition.append(element("summary", "", "View definition"), source)
  editor.append(heading, context, settings, summary, canvas, modelPanels, definition)
  const viewport = activityViewport({ canvas, signal, group: panGroup, getVisibleRange })
  const details = activityDetails({ editor, signal, viewport })
  legend.toolbar.insertBefore(viewport.controls, legend.toggle)
  activityFullscreen({ host, editor, toolbar: legend.toolbar, signal, fullscreen, overlay, onFullscreenChange })
  const selection = routeSelection()
  let selected = ""
  let sequence = 0
  let width = 0
  /** The diagram on screen. Later readings update these elements in place. */
  let shown: { flow: HTMLElement; boxes: Map<string, HTMLElement>; layout: string; lines: AbortController } | undefined

  /** Move new content onto the cards already shown, keeping each one's position, trace and open tooltip. */
  function updateBoxes({ flow, boxes }: { flow: HTMLElement; boxes: Map<string, HTMLElement> }, next: Map<string, HTMLElement>) {
    for (const [id, box] of boxes) if (!next.has(id)) { box.remove(); boxes.delete(id) }
    for (const [id, box] of next) {
      const current = boxes.get(id)
      if (!current) {
        boxes.set(id, box)
        flow.append(box)
        continue
      }
      box.style.left = current.style.left
      box.style.top = current.style.top
      reconcile({ current, next: box, adopt(from, to) {
        to.classList.toggle("traced", from.classList.contains("traced"))
        if (!to.classList.length) to.removeAttribute("class")
        details.adopt(from, to)
      } })
    }
  }

  function select(selection: ActivitySelection) {
    selected = selected === selection.key ? "" : selection.key
    for (const node of Array.from(canvas.querySelectorAll<HTMLElement>(".activity"))) {
      node.querySelector(".copy")?.setAttribute("aria-pressed", String(node.dataset["key"] === selected))
    }
    const open = data.onSelect ?? data.onComment
    open?.(selection)
  }

  function updateSummary(...content: HTMLElement[]) {
    const next = element("div")
    next.append(...content)
    reconcileChildren({ current: summary, next, adopt: details.adopt })
  }

  function draw() {
    if (signal.aborted) return
    const generation = ++sequence
    const { workflow, runtime } = data
    const { hours, metric, mode } = filters
    frame.theme(data.dark)
    legend.title.textContent = workflow.title
    legend.toggle.hidden = data.showLegend === false
    if (legend.toggle.hidden) legend.close()
    canvas.setAttribute("aria-label", workflow.title)
    source.textContent = JSON.stringify(workflow, null, 2)
    showActivityControls({ context, settings, units }, runtime ? mode : undefined)
    if (!runtime) {
      updateSummary(element("span", "missing", "Task counts and metrics unavailable"))
    } else if (mode === "now") {
      const totals = element("div", "totals")
      for (const status of ["queued", "running"] as const) {
        totals.append(details.count({ label: workflow.title, data: runtime.workflow, status, asOf: runtime.asOf }, "workflow-count"))
      }
      updateSummary(element("strong", "", "Whole workflow"), totals)
    } else {
      units.textContent = {
        time: "Step time on cards · Waiting time on arrows",
        cpu: "CPU time for completed tasks",
        usage: "Usage by model and subscription window",
      }[metric]
      const window = runtime.workflow.windows[hours]
      const totals = element("div", "totals", window?.completed == null ? "Finished unavailable" : window.completed + " finished")
      updateSummary(element("strong", "", "Whole workflow · " + periods[hours]), totals, reading(filters, window))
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
    // Fit every exit in one row. The left corner stays clear for the comment control.
    const rails = Array.from(flow.querySelectorAll<HTMLElement>(".outcomes"), rail => {
      const card = rail.parentElement!
      const { width, height } = rail.getBoundingClientRect()
      const commentWidth = card.querySelector<HTMLElement>(":scope > .comment")?.offsetWidth ?? 0
      // A short branch may need to widen for the count and time. Usage rows wrap inside the badge.
      const badge = card.querySelector(".step-count.finished")
      const badgeRoom = badge ? card.getBoundingClientRect().right - badge.getBoundingClientRect().left + 12 : 0
      return { card, width, height, commentWidth, badgeRoom }
    })
    for (const { card, width, height, commentWidth, badgeRoom } of rails) {
      card.style.minWidth = Math.max(width + Math.max(32, commentWidth) + 20, 2 * badgeRoom) + "px"
      card.parentElement!.style.setProperty("--outcome-half", height / 2 + "px")
    }
    for (const badges of Array.from(flow.querySelectorAll<HTMLElement>(".badges"))) {
      const card = badges.parentElement!
      const count = card.querySelector<HTMLElement>(".step-count")
      // The model stack sits beside the title and ends above the comment button.
      if (badges.querySelector(".model-stack")) card.style.minHeight = badges.offsetHeight + 8 + "px"
      const kind = badges.querySelector<HTMLElement>(".kind")!
      card.style.setProperty("--badge-room", Math.max(kind.offsetHeight, count?.offsetHeight ?? 0) - 6 + "px")
    }
    const measured = Array.from(boxes, ([id, box]) => {
      const bounds = box.getBoundingClientRect()
      // Measure before viewport transforms so even wrapped labels leave from their exact tips.
      const tips = Array.from(box.querySelectorAll(".outcome > svg"), tip => tip.getBoundingClientRect())
      const exits = tips.map(tip => tip.left + tip.width / 2 - bounds.left)
      return { id, width: bounds.width, height: (tips[0]?.bottom ?? bounds.bottom) - bounds.top, exits }
    })
    const outlines = rails.map(({ card }) => ({
      card, path: taskOutline(card.getBoundingClientRect()),
    }))
    for (const { card, path } of outlines) {
      card.insertAdjacentHTML("afterbegin", `<svg class="task-outline" aria-hidden="true"><path d="${path}"/></svg>`)
    }
    const geometry = JSON.stringify({ measured, connections })
    if (shown?.layout === geometry) {
      updateBoxes(shown, boxes)
      flow.remove()
      details.refresh()
      return
    }
    void layoutActivity({ boxes: measured, connections }).then(layout => {
      if (signal.aborted || generation !== sequence) return
      const showLayout = () => {
        shown?.lines.abort()
        const lines = new AbortController()
        if (shown) {
          updateBoxes(shown, boxes)
          shown.flow.style.cssText = flow.style.cssText
          flow.remove()
          shown = { ...shown, layout: geometry, lines }
        } else shown = { flow, boxes, layout: geometry, lines }
        const current = shown
        current.flow.style.width = layout.width + "px"
        current.flow.style.height = layout.height + "px"
        for (const positioned of layout.children ?? []) {
          const box = current.boxes.get(positioned.id)!
          box.style.left = positioned.x + "px"
          box.style.top = positioned.y + "px"
        }
        drawLines({ canvas, flow: current.flow, boxes: current.boxes, layout, graph, selection, signal: lines.signal })
        viewport.show(current.flow)
      }
      // A wider canvas spreads the lanes. Keep an open tooltip in place while they move.
      viewport.hold({ target: details.openedBy(), change: showLayout })
      details.refresh()
    }).catch(() => {
      if (signal.aborted || generation !== sequence) return
      clearDiagram()
      canvas.replaceChildren(element("p", "empty", "Diagram unavailable"))
    })
  }

  function clearDiagram() {
    details.dismiss()
    details.clearTasks()
    shown?.lines.abort()
    shown = undefined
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
  controls("stat", "Statistic", statistics, statisticLabel)
  controls("hours", "Lookback", [1, 24, 168], value => periods[value])
  controls("mode", "Diagram counts", ["now", "finished"], value => value === "now" ? "In progress" : "Finished")
  context.append(units)
  const resize = new ResizeObserver(() => { if (width !== canvas.clientWidth) draw() })
  resize.observe(canvas)
  draw()
  return {
    scroller: canvas,
    dismiss() {
      if (editor.querySelector("#tasks[open]")) details.clearTasks()
      else if (legend.key.hidden) details.dismiss()
      else legend.close()
    },
    update(next) {
      if (next.workflow.id !== data.workflow.id) {
        clearDiagram()
        viewport.clear()
        selection.select([])
        selected = ""
      }
      const { runtime: _previous, ...options } = data
      data = { ...options, ...next }
      const panels = element("div")
      panels.innerHTML = modelPanelsHtml(data)
      reconcileChildren({ current: modelPanels, next: panels })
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
