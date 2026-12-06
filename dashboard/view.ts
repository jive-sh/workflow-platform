// Draws a laid-out BPMN workflow with bpmn-js in the activity-diagram look, puts the selected metric's words on the
// diagram as badges (diagram-js overlays), and opens a panel when a step, a line or a badge is clicked.
import NavigatedViewer from "bpmn-js/lib/NavigatedViewer"
import { activityLookModule } from "./activity-look"
import type { Badges } from "./figures"
import { type Box, fittedBox } from "./fit"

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
  readonly waypoints?: ReadonlyArray<unknown>
  readonly source?: { readonly businessObject: { readonly name?: string } }
  readonly target?: { readonly businessObject: { readonly name?: string } }
  readonly businessObject: { readonly name?: string; readonly $attrs?: Readonly<Record<string, string>> }
}

const jiveAttribute = (element: DiagramElement, name: string): string | undefined => element.businessObject?.$attrs?.[`jive:${name}`]

/** Room around the diagram and its badges, in diagram units. */
const VIEW_MARGIN = 40

/** The smallest scale a diagram is drawn at: smaller, its names and badges can't be read without zooming. */
const MIN_SCALE = 0.85

/** The largest: a small diagram is drawn at a little over its own size, not blown up to fill a wide window. */
const MAX_SCALE = 1.25

/** The overlay type of the badges, so a new set replaces the old. */
const BADGE_OVERLAY = "jive-badge"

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
  /** Opens the panel of the step whose id is `step`, never the workflow a sub-workflow step runs. */
  readonly openStep: (step: string) => void
  readonly refreshPanel: () => void
  readonly destroy: () => void
}

/** Draws `xml` (already laid out) in `canvas`; clicking a step, line or badge opens its panel in `panel`. */
export const drawWorkflow = async (input: {
  readonly xml: string
  readonly canvas: HTMLElement
  readonly panel: HTMLElement
  readonly dark: boolean
  readonly source: PanelSource
  /**
   * Called when a step or its badge is clicked, before its panel opens: true when it drew something in this diagram's
   * place, such as a sub-workflow step's own workflow, so no panel opens here.
   */
  readonly enterStep: (input: { readonly step: string; readonly name: string }) => boolean
}): Promise<DrawnWorkflow> => {
  const bpmnRenderer = input.dark
    ? { defaultFillColor: "#22262a", defaultStrokeColor: "#e3e7e4", defaultLabelColor: "#e3e7e4" }
    : { defaultFillColor: "#f1f1f1", defaultStrokeColor: "#181818", defaultLabelColor: "#181818" }
  input.panel.classList.add("jive-panel")
  input.panel.classList.toggle("jive-dark", input.dark)
  input.panel.hidden = true
  const viewer = new NavigatedViewer({ container: input.canvas, bpmnRenderer, additionalModules: [activityLookModule] })
  const imported = await viewer.importXML(input.xml)
  const elementRegistry = viewer.get("elementRegistry") as { getAll: () => ReadonlyArray<DiagramElement>; get: (id: string) => DiagramElement | undefined }
  const overlays = viewer.get("overlays") as Overlays
  const canvas = viewer.get("canvas") as {
    addMarker: (id: string, marker: string) => void
    removeMarker: (id: string, marker: string) => void
    resized: () => void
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
  // The diagram fills the width of the canvas's parent, at a scale between MIN_SCALE and MAX_SCALE, and the canvas takes
  // the height that needs, so the page scrolls instead of the diagram shrinking until its names and badges can't be read.
  // A diagram too wide for its parent at MIN_SCALE is wider than it, for the parent to scroll sideways.
  // The badges are HTML beside the drawing, so the box fitted is the drawing's and the badges' (`refitToBadges`).
  const drawn = canvas.viewbox().inner
  let box: Box = fittedBox({ drawn, badges: [], margin: VIEW_MARGIN })
  let fittedTo = -1
  const fitToWidth = () => {
    const available = (input.canvas.parentElement ?? input.canvas).clientWidth
    // Sizing the canvas can resize its parent (a scrollbar comes or goes); refit only when the width changed.
    if (available === fittedTo) return
    fittedTo = available
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, available / box.width))
    input.canvas.style.width = `${Math.floor(box.width * scale)}px`
    input.canvas.style.height = `${Math.ceil(box.height * scale)}px`
    canvas.resized()
    canvas.viewbox(box)
  }
  fitToWidth()
  /** Fits the frame again to hold every badge, each measured where it is drawn, in diagram units. */
  const refitToBadges = () => {
    const viewbox = canvas.viewbox()
    const origin = input.canvas.getBoundingClientRect()
    const badges = Array.from(input.canvas.querySelectorAll(".jive-badge")).map((node): Box => {
      const rect = node.getBoundingClientRect()
      return { x: viewbox.x + (rect.left - origin.left) / viewbox.scale, y: viewbox.y + (rect.top - origin.top) / viewbox.scale, width: rect.width / viewbox.scale, height: rect.height / viewbox.scale }
    })
    const next = fittedBox({ drawn, badges, margin: VIEW_MARGIN })
    if (Math.abs(next.x - box.x) < 1 && Math.abs(next.y - box.y) < 1 && Math.abs(next.width - box.width) < 1 && Math.abs(next.height - box.height) < 1) return
    box = next
    fittedTo = -1
    fitToWidth()
  }
  const parentResized = new ResizeObserver(() => fitToWidth())
  if (input.canvas.parentElement !== null) parentResized.observe(input.canvas.parentElement)

  let selected: DiagramElement | null = null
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
    const contents = contentsOf(element)
    if (contents === null) return close()
    const html = await contents.catch((cause) => `<p class="jive-empty">Could not read this from the workflow platform: ${String(cause).replaceAll("<", "&lt;")}</p>`)
    // A later click may have chosen another element while this one was read.
    if (selected?.id !== element.id) return
    input.panel.innerHTML = `<button class="jive-close" aria-label="Close">Close</button>${html}`
    input.panel.querySelector(".jive-close")?.addEventListener("click", close)
    input.panel.hidden = false
  }
  const open = (element: DiagramElement, how: { readonly enter: boolean }) => {
    const step = jiveAttribute(element, "export")
    if (how.enter && step !== undefined && element.type !== "bpmn:Process" && input.enterStep({ step, name: element.businessObject.name ?? step })) return
    if (contentsOf(element) === null) return close()
    if (selected !== null) canvas.removeMarker(selected.id, "jive-selected")
    selected = element
    canvas.addMarker(element.id, "jive-selected")
    void show(element)
  }
  const eventBus = viewer.get("eventBus") as { on: (event: string, callback: (event: { element: DiagramElement }) => void) => void }
  eventBus.on("element.click", ({ element }) => open(element, { enter: true }))
  // A badge sits on top of its line or beside its step and opens the same panel.
  const onBadge = (event: Event) => {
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
      parentResized.disconnect()
      input.canvas.removeEventListener("click", onBadge)
      viewer.destroy()
    },
  }
}
