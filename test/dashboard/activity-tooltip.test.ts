import { expect, test } from "bun:test";
import { placeTooltip, positionStackTooltip, positionTooltip } from "../../dashboard/activity-tooltip";

const view = { x: 0, y: 0, width: 390, height: 600 };
const size = { width: 200, height: 80 };
const open = (target: { x: number; y: number }, side: "vertical" | "left" = "vertical") => {
  const box = { ...target, width: 32, height: 32 };
  const placement = placeTooltip({ target: box, size, view, side });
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

test("a model group opens to the left, level with the icons, whatever room it has", () => {
  expect(open({ x: 300, y: 300 }, "left")).toEqual({ side: "left", shift: 0, x: 90, y: 276, pointer: 40 });
  const edge = open({ x: 10, y: 10 }, "left");
  expect(edge).toMatchObject({ side: "left", x: -200, y: 8 });
  expect(edge.y + edge.pointer).toBe(26);
});

test("switching subscriptions keeps the panel still and points to the inspected chip", () => {
  const stack = { x: 300, y: 250, width: 32, height: 45 };
  const placement = { ...placeTooltip({ target: stack, size, view, side: "left" }), openingHeight: size.height, roomBelow: view.height - stack.y };
  const at = (chip: typeof stack, height: number) => positionStackTooltip({ stack, chip, size: { ...size, height }, placement });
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
  const placement = placeTooltip({ target, size, view, side: "vertical" });
  const next = positionTooltip({ target, size: { width: 60, height: 200 }, placement });
  expect(next.y + 200 + 10).toBe(target.y);
  expect(next.x + next.pointer).toBe(36);
  expect(next.pointer).toBeGreaterThanOrEqual(14);
});
