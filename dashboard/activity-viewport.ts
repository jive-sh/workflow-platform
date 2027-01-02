import { Array as Arr, Option } from "effect";
import type { VisibleRange } from "./activity";
import { tooltipMargin, type Box } from "./activity-tooltip";
import {
  centerOnSymbol,
  entryView,
  gridOrigin,
  gridSpacing,
  maxScale,
  minScale,
  panView,
  revealBox,
  steerDestination,
  visibleCanvas,
  zoomView,
  type Destination,
  type DestinationAction,
  type DestinationEvent,
  type Mover,
  type Point,
  type Span,
} from "./activity-transform";
import { element } from "./activity-legend";
import { findIn, isOn, isSame, targetOf } from "./dom";
import { type DiagramPanGroup, linkDiagramPanning } from "./linked-panning";

type Visible = Pick<DOMRectReadOnly, "top" | "bottom" | "left" | "right">;

export function activityViewport({
  canvas,
  signal,
  group,
  maybeVisibleRange,
}: {
  canvas: HTMLElement;
  signal: AbortSignal;
  group: DiagramPanGroup;
  maybeVisibleRange: Option.Option<VisibleRange>;
}) {
  const stage = element("div", "stage");
  const controls = element("div", "viewport-controls");
  const zoomControls = element("div", "segmented zoom");
  zoomControls.setAttribute("role", "group");
  zoomControls.setAttribute("aria-label", "Diagram zoom");
  const out = element("button", "", "−");
  const reset = element("button");
  const plus = element("button", "", "+");
  out.setAttribute("aria-label", "Zoom out");
  reset.setAttribute("aria-label", "Reset zoom");
  reset.title = "Reset zoom and return to start";
  plus.setAttribute("aria-label", "Zoom in");
  zoomControls.append(out, reset, plus);
  controls.append(zoomControls);
  const destinations = (["start", "end"] as const).map((kind) => {
    const button = element("button", "next-" + kind);
    button.title = "Next " + kind;
    button.setAttribute("aria-label", button.title);
    button.disabled = true;
    controls.append(button);
    return { button, selector: "." + kind, next: 0 };
  });
  canvas.tabIndex = 0;
  canvas.style.setProperty("--tile", gridSpacing + "px");
  canvas.setAttribute(
    "aria-description",
    "Drag or use arrow keys to pan. Scroll or pinch to zoom. Next start and Next end center each symbol at the current zoom. Press Home or 0 to return to the start at 100% zoom.",
  );
  let entry = 0;
  /** The first step's card, with the icons and buttons that stand out past its sides. */
  let maybeEntryCard = Option.none<Span>();
  let stageTop = 0;
  let view = entryView({ width: 0, entry, maybeCard: maybeEntryCard, maybePrevious: Option.none() });
  /** Counts the reader's moves and requests to move, so that the newest one wins over a reveal still waiting for the host. */
  let moves = 0;
  /** Counts the requests to measure the part in view, so that only the newest one is used. */
  let measures = 0;
  let questions = 0;
  let centering: Destination<Element> = { kind: "none" };
  let notify = () => {};
  showScale(view.scale);

  const link = linkDiagramPanning({
    group,
    viewport: () => view,
    scroll: pan,
    onViewportChange(listener) {
      notify = listener;
      return () => {
        notify = () => {};
      };
    },
  });
  signal.addEventListener("abort", link.destroy);

  function showScale(scale: number) {
    const text = Math.round(scale * 100) + "%";
    canvas.style.setProperty("--grid-scale", String(scale));
    reset.textContent = text;
    reset.setAttribute("aria-description", text);
    out.disabled = scale <= minScale;
    plus.disabled = scale >= maxScale;
  }

  function apply(next: typeof view, mover: Mover) {
    if (mover === "reader") moves++;
    steer({ kind: "move", mover });
    const { x, y, scale } = next;
    const grid = gridOrigin({ x, y: y + stageTop, scale });
    stage.style.transform = "translate(" + x + "px," + y + "px) scale(" + scale + ")";
    canvas.style.setProperty("--grid-position", "translate(" + grid.x + "px," + grid.y + "px)");
    if (scale !== view.scale) showScale(scale);
    view = next;
    notify();
  }

  function pan({ dx, dy }: { dx: number; dy: number }) {
    if (stage.isConnected) apply(panView({ view, dx, dy }), "reader");
  }

  function start() {
    for (const destination of destinations) destination.next = 0;
    link.locally(() => apply(entryView({ width: canvas.clientWidth, entry, maybeCard: maybeEntryCard, maybePrevious: Option.none() }), "reader"));
  }

  /** Next start and Next end: asks the host for the part of the page in view, and centers the symbol with the newest answer. */
  function steer(event: DestinationEvent<Element>): DestinationAction<Element>["kind"] {
    const { destination, action } = steerDestination({ destination: centering, event });
    centering = destination;
    if (action.kind === "ask")
      whenVisible(action.target, ({ target, ...boxes }) => {
        if (steer({ kind: "answer", question: action.question }) === "center")
          link.locally(() => apply(centerOnSymbol({ view, symbol: target, ...boxes }), "view"));
      });
    return action.kind;
  }

  const isChild = (child: Element, parent: Element) => isSame(Option.fromNullOr(child.parentElement), parent);
  const removeFlow = () => {
    for (const flow of Option.toArray(findIn(stage, ":scope > .flow"))) flow.remove();
  };

  /** Keep the reader's view. Only one that has never moved follows the start to its new position. */
  function show(flow: HTMLElement) {
    const bounds = flow.getBoundingClientRect();
    // A layout updated in place already has the current zoom. A new one is still at its natural size.
    const scale = bounds.width / flow.offsetWidth || 1;
    const maybeDot = Option.map(findIn(flow, ".start"), (start) => start.getBoundingClientRect());
    for (const { button, selector } of destinations) button.disabled = Option.isNone(findIn(flow, selector));
    entry = Option.match(maybeDot, { onNone: () => bounds.width / 2, onSome: (dot) => dot.left + dot.width / 2 - bounds.left }) / scale;
    // The kind icon, model stack and comment button sit half outside the card, and its count past its right side.
    maybeEntryCard = Option.map(findIn(flow, ".activity"), (card) => {
      const box = card.getBoundingClientRect();
      const parts = Array.from(card.querySelectorAll(":scope > .badges, :scope > .comment, :scope > .step-count"), (part) => part.getBoundingClientRect());
      return {
        left: (parts.reduce((left, part) => Math.min(left, part.left), box.left) - bounds.left) / scale,
        right: (parts.reduce((right, part) => Math.max(right, part.right), box.right) - bounds.left) / scale,
      };
    });
    if (!isChild(flow, stage)) {
      removeFlow();
      stage.prepend(flow);
    }
    flow.classList.remove("measuring");
    if (!isChild(stage, canvas)) canvas.replaceChildren(stage);
    stageTop = stage.offsetTop;
    const next = entryView({ width: canvas.clientWidth, entry, maybeCard: maybeEntryCard, maybePrevious: Option.some(view) });
    if (next.x !== view.x || next.y !== view.y || !stage.style.transform) link.locally(() => apply(next, "view"));
    steer({ kind: "layout", question: ++questions });
  }

  /** Change the layout around an element, which stays where it is on the canvas. */
  function hold({ maybeTarget, change }: { maybeTarget: Option.Option<Element>; change: () => void }) {
    const place = (element: Element) => {
      const box = element.getBoundingClientRect();
      const frame = canvas.getBoundingClientRect();
      return { x: box.left - frame.left, y: box.top - frame.top };
    };
    const maybeHeld = Option.map(maybeTarget, (target) => ({ target, before: place(target) }));
    change();
    if (Option.isNone(maybeHeld) || !maybeHeld.value.target.isConnected) return;
    const { target, before } = maybeHeld.value;
    const after = place(target);
    if (Math.hypot(before.x - after.x, before.y - after.y) < 0.5) return;
    // The view's own move: a reveal or a press still waiting for the host applies after it.
    link.locally(() => apply(panView({ view, dx: before.x - after.x, dy: before.y - after.y }), "view"));
  }

  /** The part of the canvas in view, in the diagram's own coordinates. */
  function canvasRegion(): Box {
    const { left, top, right, bottom } = canvas.getBoundingClientRect();
    const start = { left: Math.max(0, left), top: Math.max(0, top) };
    return region({ ...start, width: Math.min(innerWidth, right) - start.left, height: Math.min(innerHeight, bottom) - start.top });
  }

  /** Where a box on screen sits in the diagram's own coordinates. */
  function region(box: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">): Box {
    const origin = stage.getBoundingClientRect();
    return {
      x: (box.left - origin.left) / view.scale,
      y: (box.top - origin.top) / view.scale,
      width: box.width / view.scale,
      height: box.height / view.scale,
    };
  }

  function clear() {
    for (const { button } of destinations) button.disabled = true;
    removeFlow();
    canvas.replaceChildren();
    entry = 0;
    maybeEntryCard = Option.none();
    start();
  }

  /** Zooms about a point, which a pinch may move at the same time. */
  function zoom({ requested, from, to }: { requested: number; from: Point; to: Point }) {
    if (!stage.isConnected) return;
    const bounds = canvas.getBoundingClientRect();
    const top = bounds.top + stageTop;
    const local = (point: Point) => ({ x: point.x - bounds.left, y: point.y - top });
    link.locally(() => apply(zoomView({ view, requested, from: local(from), to: local(to) }), "reader"));
  }
  const zoomAt = (requested: number, point: Point) => zoom({ requested, from: point, to: point });
  const centre = () => {
    const rect = canvas.getBoundingClientRect();
    return { x: rect.left + canvas.clientWidth / 2, y: rect.top + canvas.clientHeight / 2 };
  };
  const zoomIn = () => zoomAt(view.scale * 1.25, centre());
  const zoomOut = () => zoomAt(view.scale / 1.25, centre());
  plus.onclick = zoomIn;
  out.onclick = zoomOut;
  reset.onclick = start;
  /** Measures the target once the host says which part of the page shows. Each caller drops an answer a newer request supersedes. */
  function whenVisible(target: Element, use: (boxes: { canvas: DOMRect; target: DOMRect; visible: Visible }) => void) {
    const settle = (visible: Visible) => {
      if (signal.aborted || !target.isConnected) return;
      use({ canvas: canvas.getBoundingClientRect(), target: target.getBoundingClientRect(), visible });
    };
    if (Option.isSome(maybeVisibleRange)) {
      const settleIn = (maybeRange: Option.Option<{ readonly top: number; readonly bottom: number }>) =>
        settle(
          Option.match(maybeRange, { onNone: () => canvas.getBoundingClientRect(), onSome: (range) => ({ ...range, left: 0, right: window.innerWidth }) }),
        );
      // A host that fails to answer says no more than one with no answer: the canvas's own box is what shows.
      maybeVisibleRange.value(window.innerHeight).then(settleIn, () => settleIn(Option.none()));
      return;
    }
    // The page may clip the canvas inside a nested scroll container.
    const observer = new IntersectionObserver((entries) => {
      observer.disconnect();
      settle(Option.getOrThrow(Arr.head(entries)).intersectionRect);
    });
    observer.observe(canvas);
  }
  /** Only a newer measurement supersedes one: the region is worked out from the view when the answer comes. */
  function inspectRegion(use: (box: Box) => void) {
    const request = ++measures;
    whenVisible(stage, (boxes) => {
      if (request !== measures) return;
      const { left, top, right, bottom } = visibleCanvas(boxes);
      use(region({ left, top, width: right - left, height: bottom - top }));
    });
  }
  /** The reader's move or request to move in the meantime supersedes it, and it stops Next start or Next end from following its symbol. */
  function reveal(target: Element) {
    const request = ++moves;
    steer({ kind: "move", mover: "reader" });
    whenVisible(target, ({ target: box, ...boxes }) => {
      if (request !== moves || !box.width) return;
      const next = revealBox({ view, box, margin: tooltipMargin, ...boxes });
      if (next !== view) link.locally(() => apply(next, "reader"));
    });
  }
  for (const destination of destinations) {
    destination.button.onclick = () => {
      // The stage contains only the displayed layout, in workflow order. A merge shares one end symbol.
      const symbols = Array.from(stage.querySelectorAll(destination.selector));
      if (symbols.length === 0) return;
      const index = destination.next % symbols.length;
      destination.next = index + 1;
      // It supersedes a reveal still waiting for the host.
      moves++;
      steer({ kind: "press", target: Option.getOrThrow(Arr.get(symbols, index)), question: ++questions });
    };
  }
  function scrollsUsage(event: Event) {
    const maybeUsage = Option.flatMap(targetOf(event), (target) => Option.fromNullOr(target.closest<HTMLElement>(".subscription-usage")));
    return Option.exists(maybeUsage, (usage) => usage.scrollHeight > usage.clientHeight);
  }
  canvas.addEventListener(
    "wheel",
    (event) => {
      if (!stage.isConnected || (!event.deltaY && !event.deltaX) || (!event.ctrlKey && scrollsUsage(event))) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      if (!event.deltaY) return pan({ dx: -event.deltaX * unit, dy: 0 });
      const rate = event.ctrlKey ? 0.01 : 0.002;
      zoomAt(view.scale * Math.exp(-event.deltaY * unit * rate), { x: event.clientX, y: event.clientY });
    },
    { passive: false, signal },
  );

  canvas.addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !stage.isConnected) return;
      switch (event.key) {
        case "ArrowLeft":
          pan({ dx: 40, dy: 0 });
          break;
        case "ArrowRight":
          pan({ dx: -40, dy: 0 });
          break;
        case "ArrowUp":
          pan({ dx: 0, dy: 40 });
          break;
        case "ArrowDown":
          pan({ dx: 0, dy: -40 });
          break;
        case "PageUp":
          pan({ dx: 0, dy: canvas.clientHeight });
          break;
        case "PageDown":
          pan({ dx: 0, dy: -canvas.clientHeight });
          break;
        case "End":
          link.locally(() => pan({ dx: 0, dy: canvas.clientHeight - stageTop - stage.offsetHeight * view.scale - view.y }));
          break;
        case " ":
          if (!isOn(event, canvas)) return;
          pan({ dx: 0, dy: (event.shiftKey ? 1 : -1) * canvas.clientHeight });
          break;
        case "+":
        case "=":
          zoomIn();
          break;
        case "-":
          zoomOut();
          break;
        case "Home":
        case "0":
          start();
          break;
        default:
          return;
      }
      event.preventDefault();
    },
    { signal },
  );

  // A clipped canvas cannot scroll a newly focused button into view. Reveal it for a keyboard, before its tooltip opens.
  // A tap also focuses what it touches, and moving that away would lose the tap.
  canvas.addEventListener(
    "focus",
    (event) => {
      const maybeFocused = Option.filter(
        targetOf(event),
        (target) => target instanceof HTMLElement && stage.contains(target) && target.matches(":focus-visible:not(.model)"),
      );
      if (Option.isNone(maybeFocused)) return;
      const box = maybeFocused.value.getBoundingClientRect();
      const bounds = canvas.getBoundingClientRect();
      const dx = box.left < bounds.left || box.right > bounds.right ? (bounds.left + bounds.right - box.left - box.right) / 2 : 0;
      const dy = box.top < bounds.top || box.bottom > bounds.bottom ? (bounds.top + bounds.bottom - box.top - box.bottom) / 2 : 0;
      if (dx || dy) link.locally(() => pan({ dx, dy }));
    },
    { capture: true, signal },
  );

  const pointers = new Map<number, Point>();
  let dragged = false;
  function gesture() {
    const [maybeFirst, maybeSecond] = [Arr.get([...pointers.values()], 0), Arr.get([...pointers.values()], 1)];
    const first = Option.getOrThrow(maybeFirst);
    return Option.match(maybeSecond, {
      onNone: () => ({ point: first, distance: 0 }),
      onSome: (second) => ({
        point: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
        distance: Math.hypot(first.x - second.x, first.y - second.y),
      }),
    });
  }
  canvas.addEventListener(
    "pointerdown",
    (event) => {
      const maybeTarget = targetOf(event);
      if (event.button !== 0 || pointers.size >= 2 || Option.isNone(maybeTarget)) return;
      if (event.pointerType === "touch" && scrollsUsage(event)) return;
      if (!pointers.size) dragged = false;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      maybeTarget.value.setPointerCapture(event.pointerId);
      if (pointers.size === 2) dragged = true;
    },
    { signal },
  );
  function move(event: PointerEvent) {
    const maybeLast = Option.fromUndefinedOr(pointers.get(event.pointerId));
    if (Option.isNone(maybeLast) || (event.clientX === maybeLast.value.x && event.clientY === maybeLast.value.y)) return;
    const last = maybeLast.value;
    if (!dragged && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 5) return;
    dragged = true;
    canvas.classList.add("dragging");
    if (event.type === "pointermove") canvas.setPointerCapture(event.pointerId);
    const before = gesture();
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = gesture();
    if (pointers.size === 2) {
      const ratio = before.distance && after.distance ? after.distance / before.distance : 1;
      zoom({ requested: view.scale * ratio, from: before.point, to: after.point });
    } else pan({ dx: event.clientX - last.x, dy: event.clientY - last.y });
  }
  canvas.addEventListener("pointermove", move, { signal });
  function release(event: PointerEvent) {
    if (event.type === "lostpointercapture" && canvas.hasPointerCapture(event.pointerId)) return;
    // Android can coalesce several moves into the lift. Finish the pan before resolving a possible click.
    if (event.type === "pointerup") move(event);
    pointers.delete(event.pointerId);
    if (!pointers.size) canvas.classList.remove("dragging");
  }
  canvas.addEventListener("pointerup", release, { signal });
  canvas.addEventListener("pointercancel", release, { signal });
  canvas.addEventListener("lostpointercapture", release, { signal });
  canvas.addEventListener(
    "click",
    (event) => {
      if (!dragged || !event.detail) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { capture: true, signal },
  );
  return { controls, stage, region, canvasRegion, inspectRegion, reveal, show, hold, clear };
}
