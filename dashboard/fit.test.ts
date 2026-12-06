import { expect, test } from "bun:test"
import { fittedBox } from "./fit"

test("the fitted box holds a badge past the drawing's edge, with the margin round it", () => {
  const drawn = { x: 0, y: 0, width: 500, height: 300 }
  expect(fittedBox({ drawn, badges: [], margin: 40 })).toEqual({ x: -40, y: -40, width: 580, height: 380 })
  // "0 ended here" after the name of an end state at the right edge, and one above the top.
  expect(fittedBox({ drawn, badges: [{ x: 480, y: 140, width: 90, height: 20 }, { x: 10, y: -30, width: 60, height: 20 }], margin: 40 })).toEqual({
    x: -40,
    y: -70,
    width: 650,
    height: 410,
  })
})
