import type { ElkPoint } from "elkjs/lib/elk-api"

export interface WirePoint extends ElkPoint {
  via?: "arc" | "gap"
}

interface Section {
  points: ElkPoint[]
  arrow?: boolean
}

interface Crossing extends ElkPoint {
  radius: number
}

interface Segment {
  start: ElkPoint
  end: ElkPoint
  axis: "x" | "y"
  arrow: boolean
  crossings: Map<number, Crossing>
}

function segments({ points, arrow }: Section) {
  const result: Segment[] = []
  for (const end of points.slice(1)) {
    const previous = result.at(-1)
    const start = previous?.end ?? points[0]!
    if (start.x === end.x && start.y === end.y) continue
    const axis = start.x === end.x ? "y" : "x"
    // A redundant collinear bend is still a through stroke.
    if (previous?.axis === axis && (start[axis] - previous.start[axis]) * (end[axis] - start[axis]) > 0) {
      previous.end = end
    } else {
      result.push({ start, end, axis, arrow: false, crossings: new Map() })
    }
  }
  if (arrow && result.length) result.at(-1)!.arrow = true
  return result
}

function contains({ start, end, axis }: Segment, position: number) {
  return position >= Math.min(start[axis], end[axis]) && position <= Math.max(start[axis], end[axis])
}

function sizeCrossings({ start, end, axis, arrow, crossings }: Segment) {
  const direction = Math.sign(end[axis] - start[axis])
  const ordered = [...crossings.values()].sort((a, b) => direction * (a[axis] - b[axis]))
  for (const [index, crossing] of ordered.entries()) {
    const before = ordered[index - 1]?.[axis] ?? start[axis]
    const after = ordered[index + 1]?.[axis] ?? end[axis]
    // The arrow extends six units back from its reference point, plus its stroke.
    const remaining = Math.abs(end[axis] - crossing[axis]) - (arrow ? 7 : 0)
    const room = Math.min(Math.abs(crossing[axis] - before), Math.abs(after - crossing[axis]), remaining)
    // Leave a straight stretch between jumps. An endpoint at the intersection
    // cancels the jump for every copy of the stem, including at a fork or join.
    crossing.radius = Math.min(crossing.radius, room * 0.4)
  }
  return { end, axis, direction, crossings: ordered }
}

function pathData(points: WirePoint[]) {
  return points.map(({ x, y, via }, index) => {
    const position = x + " " + y
    if (!index || via === "gap") return "M" + position
    if (via !== "arc") return "L" + position
    const dy = y - points[index - 1]!.y
    const radius = Math.abs(dy) / 2
    return `A${radius} ${radius} 0 0 ${dy > 0 ? 1 : 0} ${position}`
  }).join(" ")
}

/** Resolve intersections once per layout. Coincident strokes share the same
 * bend and gap even if they travel in opposite directions or split nearby. */
export function crossingPaths(sections: Section[]) {
  const wires = sections.map(segments)
  const all = wires.flat()
  const horizontal = all.filter(segment => segment.axis === "x")
  for (const vertical of all) {
    if (vertical.axis !== "y") continue
    const x = vertical.start.x
    for (const across of horizontal) {
      const y = across.start.y
      if (!contains(vertical, y) || !contains(across, x)) continue
      const crossing = vertical.crossings.get(y) ?? across.crossings.get(x) ?? { x, y, radius: 5 }
      vertical.crossings.set(y, crossing)
      across.crossings.set(x, crossing)
    }
  }

  const ordered = wires.map(wire => wire.map(sizeCrossings))
  return ordered.map((wire, index) => {
    const points: WirePoint[] = [sections[index]!.points[0]!]
    for (const { end, axis, direction, crossings } of wire) {
      for (const { x, y, radius } of crossings) {
        if (radius <= 0) continue
        if (axis === "y") {
          points.push({ x, y: y - direction * radius }, { x, y: y + direction * radius, via: "arc" })
        } else {
          const gap = direction * Math.min(3, radius)
          points.push({ x: x + radius - gap, y }, { x: x + radius + gap, y, via: "gap" })
        }
      }
      points.push(end)
    }
    return { points, d: pathData(points) }
  })
}
