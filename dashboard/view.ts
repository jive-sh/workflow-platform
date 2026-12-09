// Draws a laid-out BPMN workflow with bpmn-js in the activity-diagram look, puts the selected metric's words on the
// diagram as badges (diagram-js overlays), and opens a panel when a step, a line or a badge is clicked.
import NavigatedViewer from "bpmn-js/lib/NavigatedViewer"
import OutlineModule from "bpmn-js/lib/features/outline"
import { activityLookModule } from "./activity-look"
import { clearBadge } from "./badge-room"
import type { Badges } from "./figures"
import { type Box, fittedBox } from "./fit"
import { linkDiagramPanning, type DiagramPanGroup } from "./linked-panning"
import { attachTouchZoom, type TouchZoom } from "./touch"

interface DiagramElement {
  readonly id: string
  readonly type: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly labelTarget?: unknown
  readonly label?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly incoming: ReadonlyArray<{ readonly id: string; readonly waypoints: ReadonlyArray<{ readonly x: number; readonly y: number }> }>
  readonly outgoing?: ReadonlyArray<unknown>
  readonly waypoints?: ReadonlyArray<{ readonly x: number; readonly y: number }>
  readonly source?: { readonly businessObject: { readonly name?: string } }
  readonly target?: { readonly businessObject: { readonly name?: string } }
  readonly businessObject: { readonly name?: string; readonly $attrs?: Readonly<Record<string, string>> }
}

const jiveAttribute = (element: DiagramElement, name: string): string | undefined => element.businessObject?.$attrs?.[`jive:${name}`]

/** Room around the diagram and its badges, in diagram units. */
const VIEW_MARGIN = 40

/** The smallest scale a diagram is drawn at: smaller, its names and badges can't be read without zooming. */
const MIN_SCALE = 0.85

/**
 * On a touch screen, the scale the diagram opens at when fitting its width would make it smaller: names read at about
 * 12 pixels, and Fit shows the whole diagram.
 */
const READABLE_SCALE = 0.75

/** The most of the screen's height a touch screen's diagram frame takes, so the page above and below it still scrolls. */
const TOUCH_FRAME_HEIGHT = 0.75

/** The largest: a small diagram is drawn at a little over its own size, not blown up to fill a wide window. */
const MAX_SCALE = 1.25

/** The overlay type of the badges, so a new set replaces the old. */
const BADGE_OVERLAY = "jive-badge"

/** The overlay types of the comparison tags and the comment counts, each replaced as a set. */
const MARK_OVERLAY = "jive-mark"
const COMMENT_OVERLAY = "jive-comments"

/** A comment count: a speech bubble with the number, its meaning in words for a screen reader. */
const commentBadge = (count: number, forElement: string): string => {
  const node = document.createElement("button")
  node.className = "jive-comment-badge"
  node.dataset["comments"] = forElement
  node.setAttribute("aria-label", count === 0 ? "Comment" : count === 1 ? "1 comment" : `${count} comments`)
  node.textContent = count === 0 ? "+" : String(count)
  return node.outerHTML
}

/** Where an element's corner tags go: above its top left for a box, above a circle or diamond, at a line's middle. */
const cornerOf = (element: DiagramElement): { readonly top: number; readonly left: number } => {
  if (element.waypoints !== undefined) {
    const points = element.waypoints
    // Halfway along the line, measured by length, so a short last segment never puts the tag on the box it enters.
    const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y))
    let left = lengths.reduce((sum, each) => sum + each, 0) / 2
    let segment = 0
    while (segment < lengths.length - 1 && left > lengths[segment]!) left -= lengths[segment++]!
    const start = points[segment]!
    const end = points[segment + 1] ?? start
    const along = lengths[segment] === undefined || lengths[segment] === 0 ? 0 : left / lengths[segment]!
    const middle = { x: start.x + (end.x - start.x) * along, y: start.y + (end.y - start.y) * along }
    return { top: middle.y - Math.min(...points.map((point) => point.y)) - 22, left: middle.x - Math.min(...points.map((point) => point.x)) + 6 }
  }
  return { top: -22, left: 0 }
}

/** A badge. Clicking it opens the panel of the element it describes (`forElement`): a line or a step. */
const badge = (words: string, forElement: string): string => {
  const node = document.createElement("div")
  node.className = "jive-badge"
  node.dataset["element"] = forElement
  node.textContent = words
  return node.outerHTML
}

type Overlays = { add: (id: string, type: string, overlay: unknown) => void; remove: (filter: { type: string }) => void }

/** Puts each step's words right of its box, its queue's words on the line into it, and each end state's after its name. */
const addBadgeOverlays = (overlays: Overlays, elements: ReadonlyArray<DiagramElement>, badges: Badges) => {
  for (const element of elements) {
    if (element.labelTarget !== undefined || element.type === "bpmn:Process") continue
    const step = jiveAttribute(element, "export")
    const onStep = step === undefined ? undefined : badges.steps[step]
    // To the right of the box, level with its middle, clear of the queue badge on the line above.
    if (onStep !== undefined) overlays.add(element.id, BADGE_OVERLAY, { position: { top: element.height / 2 - 10, left: element.width + 8 }, html: badge(onStep, element.id) })
    const onQueue = step === undefined ? undefined : badges.queues[step]
    const line = element.incoming[0]
    if (onQueue !== undefined && line !== undefined && line.waypoints.length >= 2) {
      const xs = line.waypoints.map((point) => point.x)
      const ys = line.waypoints.map((point) => point.y)
      const last = line.waypoints[line.waypoints.length - 1]!
      const beforeLast = line.waypoints[line.waypoints.length - 2]!
      const middle = { x: (last.x + beforeLast.x) / 2, y: (last.y + beforeLast.y) / 2 }
      // Beside a vertical line, on a horizontal one.
      const placement = last.x === beforeLast.x ? "jive-beside-line" : "jive-on-line"
      overlays.add(line.id, BADGE_OVERLAY, {
        position: { left: middle.x - Math.min(...xs), top: middle.y - Math.min(...ys) },
        html: `<div class="${placement}">${badge(onQueue, line.id)}</div>`,
      })
    }
    const end = jiveAttribute(element, "end")
    const onEnd = end === undefined ? undefined : badges.ends[end]
    if (onEnd !== undefined) {
      // After the end state's name when the name is level with the circle on its right; directly under the name when the
      // layout put it elsewhere to keep it clear of lines, so the badge stays with its name. Above the circle's right when
      // it has no name.
      const label = element.label
      const middle = element.y + element.height / 2
      const position =
        label === undefined
          ? { top: -12, left: element.width + 2 }
          : label.x >= element.x + element.width && label.y < middle && label.y + label.height > middle
            ? { top: element.height / 2 - 10, left: label.x + label.width - element.x + 8 }
            : { top: label.y + label.height - element.y + 2, left: label.x - element.x }
      overlays.add(element.id, BADGE_OVERLAY, { position, html: badge(onEnd, element.id) })
    }
  }
}

/** Where the panel's contents come from. Each method returns the panel's HTML for one clicked step or line. */
export interface PanelSource {
  /** A step, by its id (the BPMN element's jive:export) and its drawn name. */
  readonly step: (input: { readonly step: string; readonly name: string }) => Promise<string>
  /** A drawn line, by its BPMN id; `into` and `from` are the names of the elements it joins. */
  readonly line: (input: { readonly flowId: string; readonly into: string; readonly from: string }) => Promise<string>
}

/** A drawn workflow: its elements, and how to show new badges, open a step's panel and re-read the open panel. */
export interface DrawnWorkflow {
  /** The diagram's elements as bpmn-js holds them, for matching them to the workflow's graph. */
  readonly elements: () => ReadonlyArray<DiagramElement>
  readonly importWarnings: ReadonlyArray<string>
  readonly setBadges: (badges: Badges) => void
  readonly setModelPriority: (priority: ReadonlyMap<string, ReadonlyArray<string>>) => void
  /** Marks elements by their BPMN ids, with a shape and an optional tag. */
  readonly setMarks: (marks: ReadonlyMap<string, { readonly tag?: string; readonly marker: string }>) => void
  /** Shows a comment count beside each element, by BPMN id; a count of zero shows a "+" to start one. */
  readonly setCommentCounts: (counts: ReadonlyMap<string, number>) => void
  /** Opens the panel of the step whose id is `step`, never the workflow a sub-workflow step runs. */
  readonly openStep: (step: string) => void
  readonly refreshPanel: () => void
  readonly destroy: () => void
}

/** Draws `xml` (already laid out) in `canvas`; clicking a step, line or badge opens its panel in `panel`. */
export const drawWorkflow = async (input: {
  readonly xml: string
  readonly modelPriority?: ReadonlyMap<string, ReadonlyArray<string>>
  readonly canvas: HTMLElement
  readonly panel: HTMLElement
  readonly dark: boolean
  readonly source: PanelSource
  /**
   * Called when a step or its badge is clicked, before its panel opens: true when it drew something in this diagram's
   * place, such as a sub-workflow step's own workflow, so no panel opens here.
   */
  readonly enterStep: (input: { readonly step: string; readonly name: string }) => boolean
  /** Called with the element tapped or clicked (a label counts as its element), after any panel opens; never for a sub-workflow step the view entered. */
  readonly onTap?: (element: DiagramElement) => void
  /** Called when an element's comment count is tapped. */
  readonly onCommentBadge?: (element: DiagramElement) => void
  /**
   * Drawn for a touch screen: fitted to the parent's width however small that makes it, with pinch, pan and a Fit
   * control. Otherwise it is never drawn smaller than names and badges can be read at, and the parent scrolls.
   */
  readonly touch: boolean
  readonly panGroup?: DiagramPanGroup
}): Promise<DrawnWorkflow> => {
  const bpmnRenderer = input.dark
    ? { defaultFillColor: "#22262a", defaultStrokeColor: "#e3e7e4", defaultLabelColor: "#e3e7e4" }
    : { defaultFillColor: "#f1f1f1", defaultStrokeColor: "#181818", defaultLabelColor: "#181818" }
  input.panel.classList.add("jive-panel")
  input.panel.classList.toggle("jive-dark", input.dark)
  input.panel.hidden = true
  let modelPriority = input.modelPriority
  const viewer = new NavigatedViewer({
    container: input.canvas,
    bpmnRenderer: { ...bpmnRenderer, modelPriority: (step: string) => modelPriority?.get(step) },
    additionalModules: [activityLookModule, OutlineModule],
  })
  const imported = await viewer.importXML(input.xml)
  const elementRegistry = viewer.get("elementRegistry") as {
    getAll: () => ReadonlyArray<DiagramElement>
    get: (id: string) => DiagramElement | undefined
    getGraphics: (id: string) => SVGElement
  }
  const graphics = viewer.get("graphicsFactory") as { update: (type: "shape", element: DiagramElement, gfx: SVGElement) => void }
  const overlays = viewer.get("overlays") as Overlays
  const outline = viewer.get("outline") as { createOutline: (element: DiagramElement) => void }
  const canvas = viewer.get("canvas") as {
    addMarker: (id: string, marker: string) => void
    removeMarker: (id: string, marker: string) => void
    resized: () => void
    scroll: (delta?: { readonly dx: number; readonly dy: number }) => { readonly x: number; readonly y: number }
    viewbox: (box?: { x: number; y: number; width: number; height: number }) => {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
      readonly scale: number
      /** The bounds of everything drawn. */
      readonly inner: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    }
  }
  const eventBus = viewer.get("eventBus") as {
    on: {
      (event: "element.click", callback: (event: { element: DiagramElement }) => void): void
      (event: "canvas.viewbox.changed", callback: () => void): void
    }
    off: (event: "canvas.viewbox.changed", callback: () => void) => void
  }
  const panning = input.panGroup === undefined ? undefined : linkDiagramPanning({
    group: input.panGroup,
    viewport: () => ({ ...canvas.scroll(), scale: canvas.viewbox().scale }),
    scroll: (delta) => canvas.scroll(delta),
    onViewportChange: (listener) => {
      eventBus.on("canvas.viewbox.changed", listener)
      return () => eventBus.off("canvas.viewbox.changed", listener)
    },
  })
  const setViewport = (box: Box) => {
    if (panning === undefined) canvas.viewbox(box)
    else panning.locally(() => canvas.viewbox(box))
  }
  // The diagram fills the width of the canvas's parent, at a scale between MIN_SCALE and MAX_SCALE, and the canvas takes
  // the height that needs, so the page scrolls instead of the diagram shrinking until its names and badges can't be read.
  // A diagram too wide for its parent at MIN_SCALE is wider than it, for the parent to scroll sideways.
  // The badges are HTML beside the drawing, so the box fitted is the drawing's and the badges' (`refitToBadges`).
  const drawn = canvas.viewbox().inner
  let box: Box = fittedBox({ drawn, badges: [], margin: VIEW_MARGIN })
  let fittedTo = -1
  let fittedScale = 1
  let touchZoom: TouchZoom | null = null
  const fitToWidth = () => {
    const available = (input.canvas.parentElement ?? input.canvas).clientWidth
    // Sizing the canvas can resize its parent (a scrollbar comes or goes); refit only when the width changed.
    if (available === fittedTo) return
    fittedTo = available
    fittedScale = Math.min(MAX_SCALE, input.touch ? available / box.width : Math.max(MIN_SCALE, available / box.width))
    if (input.touch && fittedScale < READABLE_SCALE) {
      // Too wide to read when fitted: the frame takes the parent's width and most of the screen's height, and opens at a
      // readable scale where the flow starts.
      const height = Math.min(Math.ceil(box.height * READABLE_SCALE), Math.floor(window.innerHeight * TOUCH_FRAME_HEIGHT))
      input.canvas.style.width = `${available}px`
      input.canvas.style.height = `${height}px`
      canvas.resized()
      const shown = { width: available / READABLE_SCALE, height: height / READABLE_SCALE }
      // Where the flow starts: the topmost start event, else the top middle of the diagram.
      const start = elementRegistry.getAll().filter((element) => element.type === "bpmn:StartEvent").sort((one, other) => one.y - other.y || one.x - other.x)[0]
      const middle = start === undefined ? box.x + box.width / 2 : start.x + start.width / 2
      const x = Math.min(Math.max(box.x, middle - shown.width / 2), box.x + box.width - shown.width)
      const y = start === undefined ? box.y : Math.max(box.y, start.y - VIEW_MARGIN)
      setViewport({ x, y, ...shown })
      touchZoom?.settle()
      return
    }
    input.canvas.style.width = `${Math.floor(box.width * fittedScale)}px`
    input.canvas.style.height = `${Math.ceil(box.height * fittedScale)}px`
    canvas.resized()
    setViewport(box)
    touchZoom?.settle()
  }
  fitToWidth()
  /** Reads a rendered overlay in the same units as the shapes and routes. */
  const inDiagram = (node: Element): Box => {
    const viewbox = canvas.viewbox()
    const origin = input.canvas.getBoundingClientRect()
    const rect = node.getBoundingClientRect()
    return { x: viewbox.x + (rect.left - origin.left) / viewbox.scale, y: viewbox.y + (rect.top - origin.top) / viewbox.scale, width: rect.width / viewbox.scale, height: rect.height / viewbox.scale }
  }
  const otherBadges = () => Array.from(input.canvas.querySelectorAll(".jive-mark-tag, .jive-comment-badge"))
  const figureBadges = () => Array.from(input.canvas.querySelectorAll<HTMLElement>(".jive-badge"))
  /** Fits the frame again to hold every badge. */
  const refitToBadges = () => {
    const badges = [...figureBadges(), ...otherBadges()].map(inDiagram)
    const next = fittedBox({ drawn, badges, margin: VIEW_MARGIN })
    if (Math.abs(next.x - box.x) < 1 && Math.abs(next.y - box.y) < 1 && Math.abs(next.width - box.width) < 1 && Math.abs(next.height - box.height) < 1) return
    box = next
    fittedTo = -1
    fitToWidth()
  }
  const separateBadges = () => {
    const badges = figureBadges()
    if (badges.length === 0) return
    for (const badge of badges) badge.style.transform = ""
    const boxes = badges.map(inDiagram)
    const shapes = elementRegistry.getAll().filter((element) =>
      element.waypoints === undefined && element.type !== "bpmn:Process" && element.width > 0 && element.height > 0)
    const lines = elementRegistry.getAll().flatMap((element) => {
      const points = element.waypoints ?? []
      return points.slice(1).map((point, i) => {
        const from = points[i]!
        return {
          id: element.id,
          x: Math.min(from.x, point.x), y: Math.min(from.y, point.y),
          width: Math.abs(point.x - from.x), height: Math.abs(point.y - from.y),
        }
      })
    })
    const occupied: Box[] = [...shapes, ...otherBadges().map(inDiagram)]
    for (const [index, badge] of badges.entries()) {
      const box = boxes[index]!
      // A queue badge can intentionally sit on the horizontal line it describes.
      const ownLine = badge.parentElement?.classList.contains("jive-on-line") ? badge.dataset["element"] : undefined
      const placed = clearBadge(box, [...occupied, ...lines.filter((line) => line.id !== ownLine)])
      if (placed.x !== box.x) badge.style.transform = `translateX(${placed.x - box.x}px)`
      occupied.push(placed)
    }
  }
  const parentResized = new ResizeObserver(() => fitToWidth())
  input.canvas.classList.add("jive-canvas")
  const fitButton = document.createElement("button")
  fitButton.className = "jive-fit"
  fitButton.textContent = "Fit"
  fitButton.setAttribute("aria-label", "Fit the whole diagram")
  /** Fit: the whole diagram and its badges in the frame. */
  const refit = () => {
    setViewport(box)
    touchZoom?.settle()
  }
  fitButton.addEventListener("click", refit)
  if (input.touch) {
    input.canvas.append(fitButton)
    touchZoom = attachTouchZoom({ element: input.canvas, canvas: viewer.get("canvas") as never, fittedScale: () => fittedScale, fit: refit })
  }
  if (input.canvas.parentElement !== null) parentResized.observe(input.canvas.parentElement)

  let selected: DiagramElement | null = null
  let panelRequest = 0
  const close = () => {
    if (selected !== null) canvas.removeMarker(selected.id, "jive-selected")
    selected = null
    input.panel.hidden = true
  }
  const contentsOf = (element: DiagramElement): Promise<string> | null => {
    if (element.type === "bpmn:SequenceFlow" && element.target !== undefined)
      return input.source.line({
        flowId: element.id,
        into: element.target.businessObject.name ?? "the next element",
        from: element.source?.businessObject.name ?? "the previous element",
      })
    const step = jiveAttribute(element, "export")
    if (step !== undefined && element.type !== "bpmn:Process") return input.source.step({ step, name: element.businessObject.name ?? step })
    return null
  }
  const show = async (element: DiagramElement) => {
    const request = ++panelRequest
    const contents = contentsOf(element)
    if (contents === null) {
      input.panel.hidden = true
      return
    }
    const html = await contents.catch((cause) => `<p class="jive-empty">Could not read this from the workflow platform: ${String(cause).replaceAll("<", "&lt;")}</p>`)
    // A new counts reading can refresh this same panel while the previous request is still running.
    if (request !== panelRequest || selected?.id !== element.id) return
    input.panel.innerHTML = `<button class="jive-close" aria-label="Close">Close</button>${html}`
    input.panel.querySelector(".jive-close")?.addEventListener("click", close)
    input.panel.hidden = false
  }
  const open = (element: DiagramElement, how: { readonly enter: boolean }) => {
    const step = jiveAttribute(element, "export")
    if (how.enter && step !== undefined && element.type !== "bpmn:Process" && input.enterStep({ step, name: element.businessObject.name ?? step })) return
    if (element.type === "bpmn:Process") return close()
    if (selected !== null) canvas.removeMarker(selected.id, "jive-selected")
    selected = element
    if (element.waypoints === undefined) outline.createOutline(element)
    canvas.addMarker(element.id, "jive-selected")
    void show(element)
  }
  eventBus.on("element.click", ({ element }) => {
    const target = (element.labelTarget as DiagramElement | undefined) ?? element
    const step = jiveAttribute(target, "export")
    const entered = step !== undefined && target.type !== "bpmn:Process" && target.type !== "bpmn:SequenceFlow" && input.enterStep({ step, name: target.businessObject.name ?? step })
    if (entered) return
    open(target, { enter: false })
    input.onTap?.(target)
  })
  // A badge sits on top of its line or beside its step and opens the same panel.
  const onBadge = (event: Event) => {
    const commented = (event.target as Element | null)?.closest(".jive-comment-badge[data-comments]")?.getAttribute("data-comments")
    const commentedElement = commented === null || commented === undefined ? undefined : elementRegistry.get(commented)
    if (commentedElement !== undefined) {
      event.stopPropagation()
        open(commentedElement, { enter: false })
      input.onCommentBadge?.(commentedElement)
      return
    }
    const counted = (event.target as Element | null)?.closest(".jive-badge[data-element]")?.getAttribute("data-element")
    const element = counted === null || counted === undefined ? undefined : elementRegistry.get(counted)
    if (element !== undefined) open(element, { enter: true })
  }
  input.canvas.addEventListener("click", onBadge)

  return {
    elements: () => elementRegistry.getAll(),
    importWarnings: imported.warnings.map((warning) => String(warning)),
    setBadges: (badges) => {
      overlays.remove({ type: BADGE_OVERLAY })
      addBadgeOverlays(overlays, elementRegistry.getAll(), badges)
      separateBadges()
      refitToBadges()
    },
    setModelPriority: (next) => {
      const previous = modelPriority
      modelPriority = next
      for (const element of elementRegistry.getAll()) {
        if (element.labelTarget !== undefined || jiveAttribute(element, "kind") !== "agent") continue
        const step = jiveAttribute(element, "export")
        if (step === undefined) continue
        const before = previous?.get(step) ?? []
        const after = next.get(step) ?? []
        if (before.length === after.length && before.every((name, index) => name === after[index])) continue
        graphics.update("shape", element, elementRegistry.getGraphics(element.id))
      }
    },
    setMarks: (marks) => {
      overlays.remove({ type: MARK_OVERLAY })
      for (const element of elementRegistry.getAll()) for (const marker of ["jive-added", "jive-removed", "jive-changed"]) canvas.removeMarker(element.id, marker)
      for (const [id, mark] of marks) {
        const element = elementRegistry.get(id)
        if (element === undefined) continue
        canvas.addMarker(id, mark.marker)
        if (mark.tag !== undefined) {
          overlays.add(id, MARK_OVERLAY, { position: cornerOf(element), html: `<div class="jive-mark-tag ${mark.marker}-tag">${mark.tag}</div>` })
        }
      }
      separateBadges()
      refitToBadges()
    },
    setCommentCounts: (counts) => {
      overlays.remove({ type: COMMENT_OVERLAY })
      for (const [id, count] of counts) {
        const element = elementRegistry.get(id)
        if (element === undefined) continue
        const position = element.waypoints !== undefined ? { ...cornerOf(element), left: cornerOf(element).left + 64 } : { top: -14, right: -10 }
        overlays.add(id, COMMENT_OVERLAY, { position, html: commentBadge(count, id) })
      }
      separateBadges()
      refitToBadges()
    },
    openStep: (step) => {
      const element = elementRegistry.getAll().find((candidate) => candidate.type !== "bpmn:Process" && jiveAttribute(candidate, "export") === step)
      if (element !== undefined) open(element, { enter: false })
    },
    refreshPanel: () => {
      if (selected !== null) void show(selected)
    },
    destroy: () => {
      panelRequest++
      parentResized.disconnect()
      panning?.destroy()
      touchZoom?.destroy()
      fitButton.removeEventListener("click", refit)
      fitButton.remove()
      input.canvas.removeEventListener("click", onBadge)
      viewer.destroy()
    },
  }
}
