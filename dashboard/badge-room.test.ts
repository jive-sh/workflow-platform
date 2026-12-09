import { describe, expect, test } from "bun:test"
import { clearBadge } from "./badge-room"

describe("making room for metric badges", () => {
  const badge = { x: 160, y: 88, width: 84, height: 18 }

  test("keeps a clear badge beside its end state's name", () => {
    expect(clearBadge(badge, [{ x: 100, y: 88, width: 52, height: 18 }])).toBe(badge)
  })

  test("fits an end-state badge between its label and a neighbouring route", () => {
    const layout = [
      { x: 95, y: 88, width: 52, height: 18 },
      { x: 242, y: 40, width: 0, height: 150 },
    ]
    expect(clearBadge(badge, layout)).toEqual({ ...badge, x: 153 })
  })

  test("skips consecutive occupied slots, including another badge", () => {
    const layout = [
      { x: 20, y: 88, width: 125, height: 18 },
      { x: 175, y: 20, width: 0, height: 100 },
      { x: 220, y: 88, width: 90, height: 18 },
    ]
    expect(clearBadge(badge, layout)).toEqual({ ...badge, x: 315 })
  })
})
