import type { Point } from "./activity-transform";

/** `vertical` picks above or below the element when the tooltip opens. */
export type TooltipSide = "vertical" | "left";

export interface Size {
  readonly width: number;
  readonly height: number;
}
export interface Box extends Point, Size {}

export interface TooltipPlacement {
  readonly side: "above" | "below" | "left";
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
  if (placement.side === "left") {
    const { start, pointer } = along(target.y + target.height / 2, size.height);
    return { x: target.x - gap - size.width, y: start, pointer };
  }
  const { start, pointer } = along(target.x + target.width / 2, size.width);
  return { x: start, y: placement.side === "above" ? target.y - gap - size.height : target.y + target.height + gap, pointer };
}

/** Keep the panel still unless the new reading needs room or its triangle would miss the inspected chip. */
export function positionStackTooltip({
  stack,
  chip,
  size,
  placement,
}: {
  stack: Box;
  chip: Box;
  size: Size;
  placement: TooltipPlacement & { openingHeight: number; roomBelow: number };
}) {
  const { x, y: top } = positionTooltip({ target: stack, size: { width: size.width, height: placement.openingHeight }, placement });
  const inset = Math.min(corner, size.height / 2);
  const center = chip.y + chip.height / 2;
  const latest = stack.y + placement.roomBelow - tooltipMargin - size.height;
  const y = Math.max(center - size.height + inset, Math.min(top, latest, center - inset));
  return { x, y, pointer: center - y };
}

/** Choose once, on opening, from the part of the diagram in view. */
export function placeTooltip({ target, size, view, side }: { target: Box; size: Size; view: Box; side: TooltipSide }): TooltipPlacement {
  if (side === "left") {
    return { side, shift: slide({ center: target.y + target.height / 2, length: size.height, from: view.y, to: view.y + view.height }) };
  }
  const shift = slide({ center: target.x + target.width / 2, length: size.width, from: view.x, to: view.x + view.width });
  const hidden = (choice: "above" | "below") =>
    overflow(positionTooltip({ target, size, placement: { side: choice, shift } }).y, size.height, view.y, view.y + view.height);
  return { side: hidden("above") <= hidden("below") ? "above" : "below", shift };
}
