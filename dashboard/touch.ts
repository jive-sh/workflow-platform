// Pinch and pan on a touch screen, through the diagram's own zoom and viewbox: bpmn-js redraws the SVG at the new
// scale, so names stay sharp at any zoom instead of being a stretched bitmap. At the fitted scale one finger scrolls
// the page as usual; once zoomed in, one finger moves the diagram, and "Fit" (or a double tap when zoomed) goes back.

/** The part of diagram-js's canvas the gestures use. `center` is a point in the canvas element's own pixels. */
export interface ZoomableCanvas {
  readonly zoom: (scale?: number, center?: { readonly x: number; readonly y: number }) => number
  readonly scroll: (delta: { readonly dx: number; readonly dy: number }) => void
}

/** The most a pinch zooms in, as a multiple of the fitted scale. */
const MOST_ZOOM = 6
/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300
const DOUBLE_TAP_PX = 30

export interface TouchZoom {
  /** Whether the diagram is zoomed in past its fitted scale. */
  readonly zoomed: () => boolean
  /** Sets the canvas element's touch-action for the scale it is at now; call it after zooming from outside, such as Fit. */
  readonly settle: () => void
  readonly destroy: () => void
}

/** The scale after a pinch from `startDistance` to `distance`, kept between the fitted scale and `MOST_ZOOM` times it. */
export const pinchedScale = (input: { readonly startScale: number; readonly startDistance: number; readonly distance: number; readonly fittedScale: number }): number =>
  Math.min(input.fittedScale * MOST_ZOOM, Math.max(input.fittedScale, input.startScale * (input.distance / Math.max(1, input.startDistance))))

/**
 * Follows touch pointers on `element` (the canvas's element) and zooms and pans `canvas`. `fit` puts the diagram back at
 * its fitted scale and frame, and `fittedScale` says what that scale is now.
 */
export const attachTouchZoom = (input: {
  readonly element: HTMLElement
  readonly canvas: ZoomableCanvas
  readonly fittedScale: () => number
  readonly fit: () => void
}): TouchZoom => {
  const { element, canvas } = input
  const pointers = new Map<number, { x: number; y: number }>()
  let pinch: { readonly startScale: number; readonly startDistance: number; lastMiddle: { x: number; y: number } } | null = null
  let lastTap: { readonly at: number; readonly x: number; readonly y: number } | null = null
  let downAt = 0
  let moved = 0

  const zoomed = () => canvas.zoom() > input.fittedScale() * 1.01
  /** At the fitted scale the page keeps its vertical scroll; zoomed in, every gesture is the diagram's. */
  const settle = () => {
    element.style.touchAction = zoomed() ? "none" : "pan-y"
  }
  const local = (event: PointerEvent) => {
    const rect = element.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  const twoPoints = () => {
    const [a, b] = [...pointers.values()]
    return { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), middle: { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 } }
  }

  const onDown = (event: PointerEvent) => {
    if (event.pointerType !== "touch") return
    pointers.set(event.pointerId, local(event))
    if (pointers.size === 1) {
      downAt = event.timeStamp
      moved = 0
    }
    if (pointers.size === 2) {
      const { distance, middle } = twoPoints()
      pinch = { startScale: canvas.zoom(), startDistance: distance, lastMiddle: middle }
      // A second finger means a pinch, whatever the page would have done with the first.
      element.style.touchAction = "none"
    }
  }
  const onMove = (event: PointerEvent) => {
    const before = pointers.get(event.pointerId)
    if (event.pointerType !== "touch" || before === undefined) return
    const now = local(event)
    pointers.set(event.pointerId, now)
    moved += Math.hypot(now.x - before.x, now.y - before.y)
    if (pinch !== null && pointers.size >= 2) {
      const { distance, middle } = twoPoints()
      canvas.zoom(pinchedScale({ startScale: pinch.startScale, startDistance: pinch.startDistance, distance, fittedScale: input.fittedScale() }), middle)
      canvas.scroll({ dx: middle.x - pinch.lastMiddle.x, dy: middle.y - pinch.lastMiddle.y })
      pinch.lastMiddle = middle
      event.preventDefault()
    } else if (pointers.size === 1 && zoomed()) {
      canvas.scroll({ dx: now.x - before.x, dy: now.y - before.y })
      event.preventDefault()
    }
  }
  const onUp = (event: PointerEvent) => {
    if (event.pointerType !== "touch" || !pointers.has(event.pointerId)) return
    const at = pointers.get(event.pointerId)!
    pointers.delete(event.pointerId)
    if (pointers.size < 2) pinch = null
    const tapped = event.type === "pointerup" && pointers.size === 0 && moved < 10 && event.timeStamp - downAt < 300
    if (tapped) {
      const double = lastTap !== null && event.timeStamp - lastTap.at < DOUBLE_TAP_MS && Math.hypot(at.x - lastTap.x, at.y - lastTap.y) < DOUBLE_TAP_PX
      lastTap = double ? null : { at: event.timeStamp, x: at.x, y: at.y }
      if (double) {
        if (zoomed()) input.fit()
        else canvas.zoom(input.fittedScale() * 2, at)
      }
    }
    if (pointers.size === 0) settle()
  }

  element.addEventListener("pointerdown", onDown)
  element.addEventListener("pointermove", onMove, { passive: false })
  element.addEventListener("pointerup", onUp)
  element.addEventListener("pointercancel", onUp)
  settle()
  return {
    zoomed,
    settle,
    destroy: () => {
      element.removeEventListener("pointerdown", onDown)
      element.removeEventListener("pointermove", onMove)
      element.removeEventListener("pointerup", onUp)
      element.removeEventListener("pointercancel", onUp)
    },
  }
}
