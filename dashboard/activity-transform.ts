import { Option } from "effect";

export interface Point {
  readonly x: number;
  readonly y: number;
}

interface View extends Point {
  readonly scale: number;
  readonly followStart: boolean;
}

export const minScale = 0.2;
export const maxScale = 4;
export const gridSpacing = 20;

/** Keep one extra tile at the leading edge while the graph can travel arbitrarily far. */
export function gridOrigin({ x, y, scale }: Point & { scale: number }): Point {
  const pitch = gridSpacing * scale;
  const offset = (position: number) => ((position % pitch) - pitch) % pitch;
  return { x: offset(x), y: offset(y) };
}

/** How far the first step's card stays from the canvas's sides when the opening view moves it into sight. */
export const entryMargin = 8;

/** Where a box starts and ends across the diagram, at its natural size. */
export interface Span {
  readonly left: number;
  readonly right: number;
}

/**
 * Layout may move the entry when the first snapshot arrives. Only follow it until the reader moves.
 * The start is centered unless that cuts off the first step's card: one that fits is moved just into view,
 * and one wider than the canvas shows its left edge, and the reader pans to read the rest.
 */
export function entryView({
  width,
  entry,
  maybeCard,
  maybePrevious,
}: {
  width: number;
  entry: number;
  maybeCard: Option.Option<Span>;
  maybePrevious: Option.Option<View>;
}): View {
  const centered = width / 2 - entry;
  const x = Option.match(maybeCard, {
    onNone: () => centered,
    onSome: ({ left, right }) => {
      const showsLeft = entryMargin - left;
      if (right - left > width - 2 * entryMargin) return showsLeft;
      return Math.min(width - entryMargin - right, Math.max(showsLeft, centered));
    },
  });
  return Option.getOrElse(
    Option.filter(maybePrevious, (previous) => !previous.followStart),
    () => ({ x, y: 0, scale: 1, followStart: true }),
  );
}

export function panView({ view, dx, dy }: { view: View; dx: number; dy: number }): View {
  return { x: view.x + dx, y: view.y + dy, scale: view.scale, followStart: false };
}

type Bounds = Pick<DOMRectReadOnly, "top" | "right" | "bottom" | "left">;

export function visibleCanvas({ canvas, visible }: { canvas: Bounds; visible: Bounds }): Bounds {
  const left = Math.max(canvas.left, visible.left);
  const right = Math.min(canvas.right, visible.right);
  const top = Math.max(canvas.top, visible.top);
  const bottom = Math.min(canvas.bottom, visible.bottom);
  // A keyboard user may activate the toolbar while the entire canvas is off screen.
  return right > left && bottom > top ? { left, right, top, bottom } : canvas;
}

export function centerOnSymbol({
  view,
  canvas,
  symbol,
  visible,
}: {
  view: View;
  canvas: Bounds;
  symbol: Pick<DOMRectReadOnly, "top" | "left" | "width" | "height">;
  visible: Bounds;
}): View {
  const target = visibleCanvas({ canvas, visible });
  return panView({
    view,
    dx: (target.left + target.right - symbol.width) / 2 - symbol.left,
    dy: (target.top + target.bottom - symbol.height) / 2 - symbol.top,
  });
}

/** The smallest pan that shows a box. One too large to fit fills the view from its nearest edge. */
export function revealBox({ view, canvas, box, visible, margin }: { view: View; canvas: Bounds; box: Bounds; visible: Bounds; margin: number }): View {
  const target = visibleCanvas({ canvas, visible });
  const move = ({ start, end, from, to }: { start: number; end: number; from: number; to: number }) => {
    const before = from + margin - start;
    const after = to - margin - end;
    const fits = end - start <= to - from - 2 * margin;
    if (fits) return before > 0 ? before : Math.min(0, after);
    return before < 0 ? before : Math.max(0, after);
  };
  const dx = move({ start: box.left, end: box.right, from: target.left, to: target.right });
  const dy = move({ start: box.top, end: box.bottom, from: target.top, to: target.bottom });
  return dx || dy ? panView({ view, dx, dy }) : view;
}

/** Map the graph point under the cursor (or old pinch midpoint) to the new midpoint. */
export function zoomView({ view, requested, from, to }: { view: View; requested: number; from: Point; to: Point }): View {
  const scale = Math.max(minScale, Math.min(maxScale, requested));
  const ratio = scale / view.scale;
  return {
    x: to.x + (view.x - from.x) * ratio,
    y: to.y + (view.y - from.y) * ratio,
    scale,
    followStart: false,
  };
}

/**
 * What Next start or Next end still does for the symbol last pressed. A press asks the host which part of the page shows and centers
 * the symbol when the answer comes. Steps laid out again can move it, so each layout asks again until the reader moves the view.
 * Only the newest question's answer counts, and the view's own moves (following the start, holding a tooltip) don't stop it.
 */
export type Destination<Target> =
  | { readonly kind: "none" }
  | { readonly kind: "asking"; readonly target: Target; readonly question: number }
  | { readonly kind: "centered"; readonly target: Target };

/** Who moved the view: the reader (a pan, zoom, reset or a revealed tooltip, here or in a linked diagram), or the view itself. */
export type Mover = "reader" | "view";

export type DestinationEvent<Target> =
  | { readonly kind: "press"; readonly target: Target; readonly question: number }
  | { readonly kind: "move"; readonly mover: Mover }
  | { readonly kind: "layout"; readonly question: number }
  | { readonly kind: "answer"; readonly question: number };

export type DestinationAction<Target> =
  | { readonly kind: "none" }
  | { readonly kind: "ask"; readonly target: Target; readonly question: number }
  | { readonly kind: "center"; readonly target: Target };

export function steerDestination<Target>({ destination, event }: { destination: Destination<Target>; event: DestinationEvent<Target> }): {
  destination: Destination<Target>;
  action: DestinationAction<Target>;
} {
  const ask = (target: Target, question: number) => ({
    destination: { kind: "asking", target, question } as const,
    action: { kind: "ask", target, question } as const,
  });
  const none = { kind: "none" } as const;
  switch (event.kind) {
    case "press":
      return ask(event.target, event.question);
    case "move":
      return event.mover === "reader" ? { destination: none, action: none } : { destination, action: none };
    case "layout":
      return destination.kind === "none" ? { destination, action: none } : ask(destination.target, event.question);
    case "answer":
      return destination.kind === "asking" && destination.question === event.question
        ? { destination: { kind: "centered", target: destination.target }, action: { kind: "center", target: destination.target } }
        : { destination, action: none };
  }
}
