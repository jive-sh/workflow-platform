import type { ActivityOptions } from "./activity"
import { tooltipMargin, type Box } from "./activity-tooltip"
import { centerOnSymbol, entryView, gridOrigin, gridSpacing, maxScale, minScale, panView, revealBox, zoomView, type Point } from "./activity-transform"
import { element } from "./activity-legend"
import { linkDiagramPanning } from "./linked-panning"

type Visible = Pick<DOMRectReadOnly, "top" | "bottom" | "left" | "right">

export function activityViewport({ canvas, signal, group, getVisibleRange }: {
  canvas: HTMLElement; signal: AbortSignal
  group: ActivityOptions["panGroup"]; getVisibleRange: ActivityOptions["getVisibleRange"]
}) {
  const stage = element("div", "stage")
  const controls = element("div", "viewport-controls")
  const zoomControls = element("div", "segmented zoom")
  zoomControls.setAttribute("role", "group")
  zoomControls.setAttribute("aria-label", "Diagram zoom")
  const out = element("button", "", "−")
  const reset = element("button")
  const plus = element("button", "", "+")
  out.setAttribute("aria-label", "Zoom out")
  reset.setAttribute("aria-label", "Reset zoom")
  reset.title = "Reset zoom and return to start"
  plus.setAttribute("aria-label", "Zoom in")
  zoomControls.append(out, reset, plus)
  controls.append(zoomControls)
  const destinations = (["start", "end"] as const).map(kind => {
    const button = element("button", "next-" + kind)
    button.title = "Next " + kind
    button.setAttribute("aria-label", button.title)
    button.disabled = true
    controls.append(button)
    return { button, selector: "." + kind, next: 0 }
  })
  canvas.tabIndex = 0
  canvas.style.setProperty("--tile", gridSpacing + "px")
  canvas.setAttribute("aria-description", "Drag or use arrow keys to pan. Scroll or pinch to zoom. Next start and Next end center each symbol at the current zoom. Press Home or 0 to return to the start at 100% zoom.")
  let entry = 0
  let stageTop = 0
  let view = entryView({ width: 0, entry })
  let revision = 0
  let notify = () => {}
  showScale(view.scale)

  const link = linkDiagramPanning({
    group: group ?? new Set(),
    viewport: () => view,
    scroll: pan,
    onViewportChange(listener) {
      notify = listener
      return () => { notify = () => {} }
    },
  })
  signal.addEventListener("abort", link.destroy)

  function showScale(scale: number) {
    canvas.style.setProperty("--grid-scale", String(scale))
    reset.textContent = Math.round(scale * 100) + "%"
    reset.setAttribute("aria-description", reset.textContent)
    out.disabled = scale <= minScale
    plus.disabled = scale >= maxScale
  }

  function apply(next: typeof view) {
    revision++
    const { x, y, scale } = next
    const grid = gridOrigin({ x, y: y + stageTop, scale })
    stage.style.transform = "translate(" + x + "px," + y + "px) scale(" + scale + ")"
    canvas.style.setProperty("--grid-position", "translate(" + grid.x + "px," + grid.y + "px)")
    if (scale !== view.scale) showScale(scale)
    view = next
    notify()
  }

  function pan({ dx, dy }: { dx: number; dy: number }) {
    if (stage.isConnected) apply(panView({ view, dx, dy }))
  }

  function start() {
    for (const destination of destinations) destination.next = 0
    link.locally(() => apply(entryView({ width: canvas.clientWidth, entry })))
  }

  /** Keep the reader's view. Only one that has never moved follows the start to its new position. */
  function show(flow: HTMLElement) {
    const bounds = flow.getBoundingClientRect()
    // A layout updated in place already has the current zoom. A new one is still at its natural size.
    const scale = bounds.width / flow.offsetWidth || 1
    const dot = flow.querySelector(".start")?.getBoundingClientRect()
    for (const { button, selector } of destinations) button.disabled = !flow.querySelector(selector)
    entry = (dot ? dot.left + dot.width / 2 - bounds.left : bounds.width / 2) / scale
    if (flow.parentElement !== stage) {
      stage.querySelector(":scope > .flow")?.remove()
      stage.prepend(flow)
    }
    flow.classList.remove("measuring")
    if (stage.parentElement !== canvas) canvas.replaceChildren(stage)
    stageTop = stage.offsetTop
    const next = entryView({ width: canvas.clientWidth, entry, previous: view })
    if (next.x !== view.x || next.y !== view.y || !stage.style.transform) link.locally(() => apply(next))
  }

  /** Change the layout around an element, which stays where it is on the canvas. */
  function hold({ target, change }: { target: Element | undefined; change: () => void }) {
    const place = (element: Element) => {
      const box = element.getBoundingClientRect()
      const frame = canvas.getBoundingClientRect()
      return { x: box.left - frame.left, y: box.top - frame.top }
    }
    const before = target && place(target)
    change()
    if (!target?.isConnected || !before) return
    const after = place(target)
    if (Math.hypot(before.x - after.x, before.y - after.y) < 0.5) return
    const current = revision
    link.locally(() => apply(panView({ view, dx: before.x - after.x, dy: before.y - after.y })))
    // A pan that is about to reveal the tooltip still applies.
    revision = current
  }

  /** Where a box on screen, or the part of the canvas in view, sits in the diagram's own coordinates. */
  function region(box?: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">): Box {
    const origin = stage.getBoundingClientRect()
    if (!box) {
      const { left, top, right, bottom } = canvas.getBoundingClientRect()
      const start = { left: Math.max(0, left), top: Math.max(0, top) }
      box = { ...start, width: Math.min(innerWidth, right) - start.left, height: Math.min(innerHeight, bottom) - start.top }
    }
    return {
      x: (box.left - origin.left) / view.scale, y: (box.top - origin.top) / view.scale,
      width: box.width / view.scale, height: box.height / view.scale,
    }
  }

  function clear() {
    for (const { button } of destinations) button.disabled = true
    stage.querySelector(":scope > .flow")?.remove()
    canvas.replaceChildren()
    entry = 0
    start()
  }

  function zoom({ requested, from, to = from }: { requested: number; from: Point; to?: Point }) {
    if (!stage.isConnected) return
    const bounds = canvas.getBoundingClientRect()
    const top = bounds.top + stageTop
    const local = (point: Point) => ({ x: point.x - bounds.left, y: point.y - top })
    link.locally(() => apply(zoomView({ view, requested, from: local(from), to: local(to) })))
  }
  const centre = () => {
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + canvas.clientWidth / 2, y: rect.top + canvas.clientHeight / 2 }
  }
  const zoomIn = () => zoom({ requested: view.scale * 1.25, from: centre() })
  const zoomOut = () => zoom({ requested: view.scale / 1.25, from: centre() })
  plus.onclick = zoomIn
  out.onclick = zoomOut
  reset.onclick = start
  /** Move once the visible part of the canvas is known, unless the reader moves first. */
  function moveTo(target: Element, viewFor: (boxes: { canvas: DOMRect; target: DOMRect; visible: Visible }) => typeof view) {
    const request = ++revision
    const settle = (visible: Visible) => {
      if (signal.aborted || request !== revision || !target.isConnected) return
      const next = viewFor({ canvas: canvas.getBoundingClientRect(), target: target.getBoundingClientRect(), visible })
      if (next !== view) link.locally(() => apply(next))
    }
    if (getVisibleRange) {
      void getVisibleRange(window.innerHeight).catch(() => null).then(range => {
        settle(range ? { ...range, left: 0, right: window.innerWidth } : canvas.getBoundingClientRect())
      })
      return
    }
    // The page may clip the canvas inside a nested scroll container.
    const observer = new IntersectionObserver(entries => {
      observer.disconnect()
      settle(entries[0]!.intersectionRect)
    })
    observer.observe(canvas)
  }
  const reveal = (target: Element) =>
    moveTo(target, ({ target: box, ...boxes }) => box.width ? revealBox({ view, box, margin: tooltipMargin, ...boxes }) : view)
  for (const destination of destinations) {
    destination.button.onclick = () => {
      // The stage contains only the displayed layout, in workflow order. A merge shares one end symbol.
      const symbols = stage.querySelectorAll(destination.selector)
      if (!symbols.length) return
      const index = destination.next % symbols.length
      destination.next = index + 1
      moveTo(symbols[index]!, ({ target, ...boxes }) => centerOnSymbol({ view, symbol: target, ...boxes }))
    }
  }
  canvas.addEventListener("wheel", event => {
    if (!stage.isConnected || (!event.deltaY && !event.deltaX)) return
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1
    if (!event.deltaY) return pan({ dx: -event.deltaX * unit, dy: 0 })
    const rate = event.ctrlKey ? 0.01 : 0.002
    zoom({ requested: view.scale * Math.exp(-event.deltaY * unit * rate), from: { x: event.clientX, y: event.clientY } })
  }, { passive: false, signal })

  canvas.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !stage.isConnected) return
    switch (event.key) {
      case "ArrowLeft": pan({ dx: 40, dy: 0 }); break
      case "ArrowRight": pan({ dx: -40, dy: 0 }); break
      case "ArrowUp": pan({ dx: 0, dy: 40 }); break
      case "ArrowDown": pan({ dx: 0, dy: -40 }); break
      case "PageUp": pan({ dx: 0, dy: canvas.clientHeight }); break
      case "PageDown": pan({ dx: 0, dy: -canvas.clientHeight }); break
      case "End":
        link.locally(() => pan({ dx: 0, dy: canvas.clientHeight - stageTop - stage.offsetHeight * view.scale - view.y }))
        break
      case " ":
        if (event.target !== canvas) return
        pan({ dx: 0, dy: (event.shiftKey ? 1 : -1) * canvas.clientHeight })
        break
      case "+": case "=": zoomIn(); break
      case "-": zoomOut(); break
      case "Home": case "0": start(); break
      default: return
    }
    event.preventDefault()
  }, { signal })

  // A clipped canvas cannot scroll a newly focused button into view. Reveal it for a keyboard, before its tooltip opens.
  // A tap also focuses what it touches, and moving that away would lose the tap.
  canvas.addEventListener("focus", event => {
    const target = event.target
    if (!(target instanceof HTMLElement) || !stage.contains(target) || !target.matches(":focus-visible")) return
    const box = target.getBoundingClientRect()
    const bounds = canvas.getBoundingClientRect()
    const dx = box.left < bounds.left || box.right > bounds.right ? (bounds.left + bounds.right - box.left - box.right) / 2 : 0
    const dy = box.top < bounds.top || box.bottom > bounds.bottom ? (bounds.top + bounds.bottom - box.top - box.bottom) / 2 : 0
    if (dx || dy) link.locally(() => pan({ dx, dy }))
  }, { capture: true, signal })

  const pointers = new Map<number, Point>()
  let dragged = false
  function gesture() {
    const [a, b] = pointers.values()
    if (!b) return { point: a!, distance: 0 }
    return {
      point: { x: (a!.x + b.x) / 2, y: (a!.y + b.y) / 2 },
      distance: Math.hypot(a!.x - b.x, a!.y - b.y),
    }
  }
  canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0 || pointers.size >= 2 || !(event.target instanceof Element)) return
    if (!pointers.size) dragged = false
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    event.target.setPointerCapture(event.pointerId)
    if (pointers.size === 2) dragged = true
  }, { signal })
  function move(event: PointerEvent) {
    const last = pointers.get(event.pointerId)
    if (!last || (event.clientX === last.x && event.clientY === last.y)) return
    if (!dragged && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 5) return
    dragged = true
    canvas.classList.add("dragging")
    if (event.type === "pointermove") canvas.setPointerCapture(event.pointerId)
    const before = gesture()
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const after = gesture()
    if (pointers.size === 2) {
      const ratio = before.distance && after.distance ? after.distance / before.distance : 1
      zoom({ requested: view.scale * ratio, from: before.point, to: after.point })
    } else pan({ dx: event.clientX - last.x, dy: event.clientY - last.y })
  }
  canvas.addEventListener("pointermove", move, { signal })
  function release(event: PointerEvent) {
    if (event.type === "lostpointercapture" && canvas.hasPointerCapture(event.pointerId)) return
    // Android can coalesce several moves into the lift. Finish the pan before resolving a possible click.
    if (event.type === "pointerup") move(event)
    pointers.delete(event.pointerId)
    if (!pointers.size) canvas.classList.remove("dragging")
  }
  canvas.addEventListener("pointerup", release, { signal })
  canvas.addEventListener("pointercancel", release, { signal })
  canvas.addEventListener("lostpointercapture", release, { signal })
  canvas.addEventListener("click", event => {
    if (!dragged || !event.detail) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true, signal })
  return { controls, stage, region, reveal, show, hold, clear }
}
