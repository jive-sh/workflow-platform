import { expect, test } from "bun:test";
import { Option } from "effect";
import { placeTooltip, positionStackTooltip, positionTooltip, refitStackView } from "../../dashboard/activity-tooltip";

const view = { x: 0, y: 0, width: 390, height: 600 };
const size = { width: 200, height: 80 };
const open = (target: { x: number; y: number }) => {
  const box = { ...target, width: 32, height: 32 };
  const placement = placeTooltip({ target: box, size, view });
  return { ...placement, ...positionTooltip({ target: box, size, placement }) };
};

test("a tooltip opens above its element, or below when only that side has room", () => {
  expect(open({ x: 180, y: 300 })).toEqual({ side: "above", shift: 0, x: 96, y: 210, pointer: 100 });
  expect(open({ x: 180, y: 40 })).toEqual({ side: "below", shift: 0, x: 96, y: 82, pointer: 100 });
});

test("a tooltip near an edge slides into view while its triangle stays on the element", () => {
  for (const x of [20, 340]) {
    const placed = open({ x, y: 300 });
    expect(placed.x).toBe(x === 20 ? 8 : 182);
    expect(placed.x + placed.pointer).toBe(x + 16);
  }
  // The triangle never leaves the panel, even for an element outside the view.
  expect(open({ x: -300, y: 300 }).pointer).toBe(14);
});

test.each([
  { edge: "right", x: 300, y: 300, side: "left", left: 90, top: 276 },
  { edge: "top left", x: 10, y: 10, side: "right", left: 52, top: 8 },
  { edge: "bottom left", x: 10, y: 560, side: "right", left: 52, top: 512 },
])("the model panel fits at the $edge edge and points at the inspected model", ({ x, y, side, left, top }) => {
  const stack = { x, y, width: 32, height: 32 };
  const panel = positionStackTooltip({ stack, labelTop: y - 25, chip: stack, size, view, openingHeight: size.height, maybeSide: Option.none() });
  expect(panel).toMatchObject({ side, x: left, y: top });
  expect(panel.y + panel.pointer).toBe(y + 16);
});

test.each([
  { y: 40, side: "below", top: 125 },
  { y: 470, side: "above", top: 195 },
])("a four-model stack on a phone leaves every choice visible with the panel $side", ({ y, side, top }) => {
  const stack = { x: 48, y, width: 32, height: 75 };
  const size = { width: 320, height: 240 };
  for (const offset of [2, 17, 38, 53]) {
    const chip = { x: stack.x + 6, y: y + offset, width: 20, height: 20 };
    const panel = positionStackTooltip({ stack, labelTop: y - 25, chip, view, size, openingHeight: size.height, maybeSide: Option.none() });
    expect(panel).toMatchObject({ side, x: 8, y: top, pointer: 56 });
    expect(panel.maxHeight).toBeGreaterThanOrEqual(size.height);
  }
});

test("keyboard focus on a model outside the canvas keeps its tooltip inside the visible area", () => {
  const stack = { x: 760, y: 820, width: 32, height: 75 };
  const panel = positionStackTooltip({ stack, labelTop: stack.y - 25, chip: stack, size, view, openingHeight: size.height, maybeSide: Option.none() });
  expect(panel).toMatchObject({ side: "left", x: 182, y: 512, pointer: 66 });
});

test("a tall subscription is limited to the visible slice of a panned diagram", () => {
  const view = { x: -140, y: 500, width: 320, height: 360 };
  const stack = { x: 40, y: 600, width: 32, height: 75 };
  const size = { width: 304, height: 410 };
  const panel = positionStackTooltip({ stack, labelTop: stack.y - 25, chip: stack, size, view, openingHeight: size.height, maybeSide: Option.none() });
  expect(panel).toEqual({ side: "below", x: -132, y: 685, maxHeight: 167, pointer: 188 });
  expect(panel.y + panel.maxHeight).toBe(852);
});

// App 0.94.0 on a phone 412 wide, in CSS pixels: comment answering's four-model stack, and a model box whose lines need 250.
const phone = { stack: { x: 172, y: 332, width: 34, height: 77 }, labelTop: 298, size: { width: 320, height: 250 } };
test.each([
  { name: "in the slice of the page shown scrolls above", top: 57, height: 590, kept: Option.none(), side: "above", y: 65, room: 223 },
  { name: "in fullscreen then moves below and fits", top: 57, height: 790, kept: Option.some("above" as const), side: "below", y: 419, room: 420 },
  { name: "stays below where it fits", top: -200, height: 1100, kept: Option.some("below" as const), side: "below", y: 419, room: 473 },
  { name: "opens on the larger side", top: -200, height: 1100, kept: Option.none(), side: "above", y: 38, room: 480 },
  { name: "with room for neither scrolls on the larger", top: 250, height: 250, kept: Option.some("above" as const), side: "below", y: 419, room: 73 },
])("a model box $name", ({ top, height, kept, side, y, room }) => {
  const { stack, labelTop, size } = phone;
  const view = { x: 0, y: top, width: 412, height };
  const panel = positionStackTooltip({ stack, labelTop, chip: stack, size, view, openingHeight: size.height, maybeSide: kept });
  expect(panel).toMatchObject({ side, x: 29, y, maxHeight: room });
  // The box is as tall as its lines or its room, and stays inside the room it was given.
  const shown = Math.min(size.height, panel.maxHeight);
  expect(panel.y).toBeGreaterThanOrEqual(top + 8);
  expect(panel.y + shown).toBeLessThanOrEqual(top + height - 8);
  expect(side === "above" ? panel.y + shown + 10 <= labelTop : panel.y >= stack.y + stack.height + 10).toBe(true);
});

test("switching subscriptions keeps the panel still and points to the inspected chip", () => {
  const stack = { x: 300, y: 250, width: 32, height: 45 };
  const at = (chip: typeof stack, height: number) =>
    positionStackTooltip({ stack, labelTop: stack.y - 25, chip, size: { ...size, height }, view, openingHeight: size.height, maybeSide: Option.none() });
  const first = at({ x: 306, y: 252, width: 20, height: 20 }, 80);
  const second = at({ x: 303, y: 267, width: 26, height: 26 }, 120);
  expect(second).toMatchObject({ x: first.x, y: first.y });
  expect(first.pointer + first.y).toBe(262);
  expect(second.pointer + second.y).toBe(280);
  const shorter = at(stack, 40);
  expect(shorter.pointer).toBe(26);
  expect(shorter.y + shorter.pointer).toBe(272.5);
  const taller = at(stack, 380);
  expect(taller.y + 380).toBe(view.height - 8);
  expect(taller.y + taller.pointer).toBe(272.5);
});

test("new readings can resize an open tooltip without changing its side or losing its element", () => {
  const target = { x: 20, y: 300, width: 32, height: 32 };
  const placement = placeTooltip({ target, size, view });
  const next = positionTooltip({ target, size: { width: 60, height: 200 }, placement });
  expect(next.y + 200 + 10).toBe(target.y);
  expect(next.x + next.pointer).toBe(36);
  expect(next.pointer).toBeGreaterThanOrEqual(14);
});

test.each([
  { name: "far below the viewport", currentView: { x: 0, y: 0, width: 390, height: 760 } },
  { name: "far above the viewport", currentView: { x: 0, y: 2400, width: 390, height: 760 } },
  { name: "far right of the viewport", currentView: { x: -900, y: 1200, width: 390, height: 760 } },
  { name: "far left of the viewport", currentView: { x: 900, y: 1200, width: 390, height: 760 } },
  { name: "partially clipped at the bottom edge", currentView: { x: 0, y: 980, width: 390, height: 550 } },
  { name: "in a hidden zero-size viewport", currentView: { x: 0, y: 1200, width: 0, height: 0 } },
])("refit on a narrow canvas keeps an off-screen stack anchored when $name", ({ currentView }) => {
  const stack = { x: 172, y: 1500, width: 34, height: 77 };
  const labelTop = stack.y - 25;
  const chip = { x: stack.x + 4, y: stack.y + 24, width: 26, height: 26 };
  const panelSize = { width: 320, height: 180 };
  const openingView = { x: 0, y: 1200, width: 390, height: 600 };
  const openingRelative = { ...openingView, x: openingView.x - stack.x, y: openingView.y - stack.y };
  const at = (box: typeof openingView, maybeSide: Option.Option<"above" | "below">) =>
    positionStackTooltip({ stack, labelTop, chip, size: panelSize, view: box, openingHeight: panelSize.height, maybeSide });
  const before = at(openingView, Option.none());
  expect(before.side).toBe("above");

  const refittedRelative = refitStackView({ relativeView: openingRelative, stack, labelTop, chip, view: currentView });
  expect(refittedRelative).toBe(openingRelative);
  const afterView = { ...refittedRelative, x: refittedRelative.x + stack.x, y: refittedRelative.y + stack.y };
  const after = at(afterView, Option.some("above"));

  expect(after).toEqual(before);
  const shown = Math.min(panelSize.height, after.maxHeight);
  const panelGap = after.side === "above" ? labelTop - (after.y + shown) : after.y - (stack.y + stack.height);
  expect(panelGap).toBe(10);
});

test.each([
  { name: "far below the viewport", currentView: { x: 0, y: 0, width: 1280, height: 760 } },
  { name: "far above the viewport", currentView: { x: 0, y: 2400, width: 1280, height: 760 } },
  { name: "far right of the viewport", currentView: { x: -1600, y: 1200, width: 1280, height: 760 } },
  { name: "far left of the viewport", currentView: { x: 1600, y: 1200, width: 1280, height: 760 } },
])("refit on a wide canvas keeps an off-screen stack aligned with its chip when $name", ({ currentView }) => {
  const stack = { x: 520, y: 1560, width: 34, height: 77 };
  const labelTop = stack.y - 25;
  const chip = { x: stack.x + 4, y: stack.y + 24, width: 26, height: 26 };
  const panelSize = { width: 320, height: 180 };
  const openingView = { x: 0, y: 1200, width: 1280, height: 800 };
  const openingRelative = { ...openingView, x: openingView.x - stack.x, y: openingView.y - stack.y };
  const at = (box: typeof openingView) =>
    positionStackTooltip({ stack, labelTop, chip, size: panelSize, view: box, openingHeight: panelSize.height, maybeSide: Option.none() });
  const before = at(openingView);
  expect(before.side).toBe("left");

  const refittedRelative = refitStackView({ relativeView: openingRelative, stack, labelTop, chip, view: currentView });
  expect(refittedRelative).toBe(openingRelative);
  const afterView = { ...refittedRelative, x: refittedRelative.x + stack.x, y: refittedRelative.y + stack.y };
  const after = at(afterView);

  expect(after).toEqual(before);
  expect(stack.x - (after.x + panelSize.width)).toBe(10);
  expect(after.y + after.pointer).toBe(chip.y + chip.height / 2);
});

test("refit expands an on-screen scrolling model panel in fullscreen and shrinks it back on exit", () => {
  const { stack, labelTop, size: panelSize } = phone;
  const chip = { x: stack.x + 4, y: stack.y + 24, width: 26, height: 26 };
  const embeddedView = { x: 0, y: 57, width: 412, height: 590 };
  const fullscreenView = { x: 0, y: 57, width: 412, height: 790 };
  const openingRelative = { ...embeddedView, x: embeddedView.x - stack.x, y: embeddedView.y - stack.y };
  const at = (relative: typeof embeddedView, maybeSide: Option.Option<"above" | "below">) =>
    positionStackTooltip({
      stack,
      labelTop,
      chip,
      size: panelSize,
      view: { ...relative, x: relative.x + stack.x, y: relative.y + stack.y },
      openingHeight: panelSize.height,
      maybeSide,
    });

  const embedded = at(openingRelative, Option.none());
  expect(embedded).toMatchObject({ side: "above", y: 65, maxHeight: 223 });

  const expandedRelative = refitStackView({ relativeView: openingRelative, stack, labelTop, chip, view: fullscreenView });
  expect(expandedRelative).toEqual({ ...openingRelative, y: fullscreenView.y - stack.y, height: fullscreenView.height });
  expect(at(expandedRelative, Option.some("above"))).toMatchObject({ side: "below", y: 419, maxHeight: 420 });

  const restoredRelative = refitStackView({ relativeView: expandedRelative, stack, labelTop, chip, view: embeddedView });
  expect(restoredRelative).toEqual({ ...openingRelative, y: embeddedView.y - stack.y, height: embeddedView.height });
  expect(at(restoredRelative, Option.some("below"))).toMatchObject({ side: "above", y: 65, maxHeight: 223 });
});

test("refit keeps an on-screen model panel in place when fullscreen widens a canvas where it already fits", () => {
  const stack = { x: 172, y: 332, width: 34, height: 77 };
  const labelTop = 298;
  const chip = { x: stack.x + 4, y: stack.y + 24, width: 26, height: 26 };
  const panelSize = { width: 320, height: 180 };
  const embeddedView = { x: 0, y: 57, width: 380, height: 590 };
  const fullscreenView = { x: 0, y: 57, width: 412, height: 790 };
  const openingRelative = { ...embeddedView, x: embeddedView.x - stack.x, y: embeddedView.y - stack.y };
  const at = (relative: typeof embeddedView, maybeSide: Option.Option<"above" | "below">) =>
    positionStackTooltip({
      stack,
      labelTop,
      chip,
      size: panelSize,
      view: { ...relative, x: relative.x + stack.x, y: relative.y + stack.y },
      openingHeight: panelSize.height,
      maybeSide,
    });

  const embedded = at(openingRelative, Option.none());
  expect(embedded).toMatchObject({ side: "above", y: 108 });

  const refittedRelative = refitStackView({ relativeView: openingRelative, stack, labelTop, chip, view: fullscreenView });
  expect(refittedRelative.width).toBe(embeddedView.width);
  const expanded = at(refittedRelative, Option.some("above"));
  expect(expanded).toMatchObject({ side: embedded.side, x: embedded.x, y: embedded.y, pointer: embedded.pointer });
});
