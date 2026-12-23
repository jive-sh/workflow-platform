import { followEntry } from "./activity-graph"
import { element } from "./activity-legend"
import { linkDiagramPanning, type DiagramPanGroup } from "./linked-panning"

interface Point { x: number; y: number }
const minScale = 0.2
const maxScale = 4

export function activityViewport(canvas: HTMLElement, signal: AbortSignal, dismiss: () => void, group?: DiagramPanGroup) {
  const stage = element("div", "stage")
  const controls = element("div", "segmented zoom")
  controls.setAttribute("role", "group")
  controls.setAttribute("aria-label", "Diagram zoom")
  const out = element("button", "", "−")
  const reset = element("button", "", "100%")
  const plus = element("button", "", "+")
  out.setAttribute("aria-label", "Zoom out")
  reset.setAttribute("aria-label", "Reset zoom")
  reset.title = "Reset zoom and return to start"
  plus.setAttribute("aria-label", "Zoom in")
  controls.append(out, reset, plus)
  canvas.tabIndex = 0
  let scale = 1
  let entryOffset: number | undefined
  let panned = false

  const link = linkDiagramPanning({
    group: group ?? new Set(),
    viewport: () => ({ x: -canvas.scrollLeft, y: -canvas.scrollTop, scale }),
    scroll: ({ dx, dy }) => canvas.scrollBy(-dx, -dy),
    onViewportChange: listener => {
      canvas.addEventListener("scroll", listener)
      return () => canvas.removeEventListener("scroll", listener)
    },
  })
  signal.addEventListener("abort", link.destroy)
  canvas.addEventListener("scroll", dismiss, { signal })

  function resize() {
    const flow = stage.firstElementChild
    if (!(flow instanceof HTMLElement)) return
    stage.style.width = parseFloat(flow.style.width) * scale + "px"
    stage.style.height = parseFloat(flow.style.height) * scale + "px"
    flow.style.transform = "scale(" + scale + ")"
    reset.textContent = Math.round(scale * 100) + "%"
    reset.setAttribute("aria-description", reset.textContent)
    out.disabled = scale <= minScale
    plus.disabled = scale >= maxScale
  }

  function start() {
    canvas.scrollTop = 0
    const dot = stage.querySelector(".start")?.getBoundingClientRect()
    canvas.scrollLeft = dot ? canvas.scrollLeft + dot.left + dot.width / 2
      - canvas.getBoundingClientRect().left - canvas.clientWidth / 2 : 0
    entryOffset = canvas.scrollLeft
    panned = false
  }

  function show(flow: HTMLElement) {
    link.locally(() => {
      const { scrollLeft, scrollTop } = canvas
      panned ||= !followEntry({ previous: entryOffset, current: scrollLeft })
      stage.replaceChildren(flow)
      flow.classList.remove("measuring")
      canvas.replaceChildren(stage)
      resize()
      if (panned) canvas.scrollTo(scrollLeft, scrollTop)
      else {
        start()
        canvas.scrollTop = scrollTop
      }
    })
  }

  function clear() {
    link.locally(() => {
      stage.replaceChildren()
      canvas.replaceChildren()
      scale = 1
      entryOffset = undefined
      panned = false
    })
  }

  function zoom(requested: number, from: Point, to = from) {
    if (!stage.isConnected) return
    dismiss()
    link.locally(() => {
      const before = stage.getBoundingClientRect()
      const next = Math.min(maxScale, Math.max(minScale, requested))
      const ratio = next / scale
      scale = next
      panned = true
      resize()
      const after = stage.getBoundingClientRect()
      canvas.scrollBy(after.left + (from.x - before.left) * ratio - to.x, after.top + (from.y - before.top) * ratio - to.y)
    })
  }
  const centre = () => {
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + canvas.clientWidth / 2, y: rect.top + canvas.clientHeight / 2 }
  }
  plus.onclick = () => zoom(scale * 1.25, centre())
  out.onclick = () => zoom(scale / 1.25, centre())
  reset.onclick = () => link.locally(() => {
    scale = 1
    resize()
    start()
  })
  canvas.addEventListener("wheel", event => {
    if (!event.deltaY || !stage.isConnected) return
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1
    const rate = event.ctrlKey ? 0.01 : 0.002
    zoom(scale * Math.exp(-event.deltaY * unit * rate), { x: event.clientX, y: event.clientY })
  }, { passive: false, signal })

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
  canvas.addEventListener("pointermove", event => {
    const last = pointers.get(event.pointerId)
    if (!last) return
    if (!dragged && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 5) return
    dragged = true
    canvas.classList.add("dragging")
    canvas.setPointerCapture(event.pointerId)
    const before = gesture()
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const after = gesture()
    if (pointers.size === 2) zoom(scale * after.distance / Math.max(1, before.distance), before.point, after.point)
    else canvas.scrollBy(last.x - event.clientX, last.y - event.clientY)
  }, { signal })
  function release(event: PointerEvent) {
    if (event.type === "lostpointercapture" && canvas.hasPointerCapture(event.pointerId)) return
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
  return { controls, show, clear }
}
