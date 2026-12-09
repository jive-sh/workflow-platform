import type { Box } from "./fit"

/** Space ELK keeps free beside each step and end state, in diagram units. */
export const BADGE_ROOM = 120

const GAP = 5

/**
 * Keeps the badge on its owner's row. Nearby routes, labels or unusually wide badges can use up the preferred space.
 * In that case, take the nearest free slot on the same row, preferring the right on a tie.
 */
export const clearBadge = (badge: Box, obstacles: ReadonlyArray<Box>): Box => {
  const blocked = obstacles
    .filter((box) => box.y < badge.y + badge.height + GAP && box.y + box.height > badge.y - GAP)
    .map((box) => ({ start: box.x - badge.width - GAP, end: box.x + box.width + GAP }))
    .sort((one, other) => one.start - other.start)

  let right = badge.x
  for (const { start, end } of blocked) {
    if (start >= right) break
    if (end > right) right = end
  }
  if (right === badge.x) return badge

  let left = badge.x
  for (const { start, end } of blocked.toReversed()) {
    if (start < left && end > left) left = start
  }
  return { ...badge, x: badge.x - left < right - badge.x ? left : right }
}
