import { expect, test } from "bun:test"
import { metricClearance } from "./activity-card"

test.each([
  { name: "a short time leaves the arrow on the card border", width: 308, left: 220, annotated: false, expected: 0 },
  { name: "comments below a short time clear the badge", width: 308, left: 220, annotated: true, expected: 11 },
  { name: "a missing measurement on a narrow branch crosses the arrow", width: 132, left: 12, annotated: false, expected: 11 },
  { name: "a badge starting at the arrow moves its origin down", width: 272, left: 136, annotated: false, expected: 11 },
])("$name", ({ width, left, annotated, expected }) => {
  expect(metricClearance({
    card: { clientWidth: width, clientHeight: 100 },
    metric: { offsetLeft: left, offsetTop: 88, offsetHeight: 23 },
    annotated,
  })).toBe(expected)
})

test("wrapped model charges and subscriptions only add their overhang to the measured card", () => {
  for (const height of [72, 164, 280]) {
    expect(metricClearance({
      card: { clientWidth: 138, clientHeight: 90 + height - 10 },
      metric: { offsetLeft: 8, offsetTop: 90, offsetHeight: height },
      annotated: true,
    })).toBe(10)
  }
})
