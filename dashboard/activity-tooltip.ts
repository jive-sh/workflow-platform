import { Option } from "effect";
import type { Point } from "./activity-transform";

export interface Size {
  readonly width: number;
  readonly height: number;
}
export interface Box extends Point, Size {}

export interface TooltipPlacement {
  readonly side: "above" | "below";
  /** How far the panel slides along its element's edge from the centered position. */
  readonly shift: number;
}

/** Room for the triangle between the element and the panel, then between the triangle and a rounded corner. */
const gap = 10;
const corner = 14;
export const tooltipMargin = 8;

const overflow = (start: number, length: number, from: number, to: number) =>
  Math.max(0, from + tooltipMargin - start) + Math.max(0, start + length - (to - tooltipMargin));

function slide({ center, length, from, to }: { center: number; length: number; from: number; to: number }) {
  const start = Math.max(from + tooltipMargin, Math.min(center - length / 2, to - tooltipMargin - length));
  return start + length / 2 - center;
}

/** Every box is in diagram coordinates, so panning and zooming never change a placement. */
export function positionTooltip({ target, size, placement }: { target: Box; size: Size; placement: TooltipPlacement }) {
  const along = (center: number, length: number) => {
    const reach = Math.max(0, length / 2 - corner);
    const shift = Math.max(-reach, Math.min(placement.shift, reach));
    return { start: center - length / 2 + shift, pointer: length / 2 - shift };
  };
  const { start, pointer } = along(target.x + target.width / 2, size.width);
  return { x: start, y: placement.side === "above" ? target.y - gap - size.height : target.y + target.height + gap, pointer };
}

/**
 * Prefer the side of the stack that leaves every choice exposed. On a narrow canvas use the space above or below:
 * the side the panel is on while it fits there whole, or else the side with more room, where it scrolls.
 */
export function positionStackTooltip({
  stack,
  labelTop,
  chip,
  size,
  openingHeight,
  view,
  maybeSide,
}: {
  stack: Box;
  labelTop: number;
  chip: Box;
  size: Size;
  openingHeight: number;
  view: Box;
  maybeSide: Option.Option<"above" | "below">;
}) {
  const left = view.x + tooltipMargin;
  const right = view.x + view.width - tooltipMargin;
  const top = view.y + tooltipMargin;
  const bottom = view.y + view.height - tooltipMargin;
  const before = stack.x - gap - size.width;
  const after = stack.x + stack.width + gap;
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
  if (before >= left || after + size.width <= right) {
    const side = before >= left ? "left" : "right";
    const maxHeight = Math.max(0, bottom - top);
    const height = Math.min(size.height, maxHeight);
    const inset = Math.min(corner, height / 2);
    const center = chip.y + chip.height / 2;
    // Changing subscriptions can resize the panel. Keep its top still while its pointer can reach the inspected chip.
    const initial = stack.y + (stack.height - openingHeight) / 2;
    const y = clamp(clamp(initial, center - height + inset, center - inset), top, bottom - height);
    const x = clamp(side === "left" ? before : after, left, right - size.width);
    return { side, x, y, pointer: clamp(center - y, inset, height - inset), maxHeight };
  }
  const above = labelTop - gap - top;
  const below = bottom - stack.y - stack.height - gap;
  const roomOn = (one: "above" | "below") => (one === "above" ? above : below);
  const maybeKept = Option.filter(maybeSide, (kept) => roomOn(kept) >= size.height);
  const side = Option.match(maybeKept, { onNone: (): "above" | "below" => (above >= below ? "above" : "below"), onSome: (kept) => kept });
  const maxHeight = clamp(roomOn(side), 0, bottom - top);
  const center = chip.x + chip.width / 2;
  const x = clamp(center - size.width / 2, left, right - size.width);
  const height = Math.min(size.height, maxHeight);
  const y = clamp(side === "above" ? labelTop - gap - height : stack.y + stack.height + gap, top, bottom - height);
  return { side, x, y, pointer: clamp(center - x, corner, size.width - corner), maxHeight };
}

/**
 * When the canvas changes size, update an open model panel's vertical view only while its stack and inspected chip
 * sit inside the visible area. If the reader panned away from the stack, keep its opening view so the panel stays
 * anchored to its stack instead of clamping into the off-stack viewport.
 */
export function refitStackView({
  relativeView,
  stack,
  labelTop,
  chip,
  view,
}: {
  readonly relativeView: Box;
  readonly stack: Box;
  readonly labelTop: number;
  readonly chip: Box;
  readonly view: Box;
}): Box {
  const top = view.y + tooltipMargin;
  const bottom = view.y + view.height - tooltipMargin;
  const chipCenter = chip.y + chip.height / 2;
  const inViewX = view.width > 0 && stack.x + stack.width > view.x && stack.x < view.x + view.width;
  const stackInViewY = labelTop >= view.y && stack.y + stack.height <= view.y + view.height;
  const chipInViewY = chipCenter >= top + corner && chipCenter <= bottom - corner;
  const hasRoomY = labelTop - gap >= top || stack.y + stack.height + gap <= bottom;
  if (!inViewX || !stackInViewY || !chipInViewY || !hasRoomY) return relativeView;
  return { ...relativeView, y: view.y - stack.y, height: view.height };
}

/** Choose once, on opening, from the part of the diagram in view. */
export function placeTooltip({ target, size, view }: { target: Box; size: Size; view: Box }): TooltipPlacement {
  const shift = slide({ center: target.x + target.width / 2, length: size.width, from: view.x, to: view.x + view.width });
  const hidden = (choice: "above" | "below") =>
    overflow(positionTooltip({ target, size, placement: { side: choice, shift } }).y, size.height, view.y, view.y + view.height);
  return { side: hidden("above") <= hidden("below") ? "above" : "below", shift };
}
