import { Array as Arr, Option } from "effect";
import type { ElkPoint } from "elkjs/lib/elk-api";

export interface WirePoint extends ElkPoint {
  /** How the wire gets here from the point before: along a line, over a crossing in an arc, or with a gap under one. */
  via: "line" | "arc" | "gap";
}
export const alongLine = (point: ElkPoint): WirePoint => ({ ...point, via: "line" });
/** An item its caller knows is there. */
const at = <Item>(items: readonly Item[], index: number): Item => Option.getOrThrow(Arr.get(items, index));

interface Section {
  points: ElkPoint[];
}

const radius = 5;
const halfGap = 3;
const spacing = 2 * radius + 2;

type Axis = "x" | "y";
interface Site {
  point: ElkPoint;
  fixed: boolean;
}

interface Segment {
  start: ElkPoint;
  end: ElkPoint;
  axis: Axis;
  sites: Map<number, Site>;
}

function segments({ points }: Section) {
  const result: Segment[] = [];
  for (const end of points.slice(1)) {
    const maybePrevious = Arr.last(result);
    const start = Option.match(maybePrevious, { onNone: () => at(points, 0), onSome: (previous) => previous.end });
    if (start.x === end.x && start.y === end.y) continue;
    const axis = start.x === end.x ? "y" : "x";
    // A redundant collinear bend is still a through stroke.
    const maybeStraight = Option.filter(
      maybePrevious,
      (previous) => previous.axis === axis && (start[axis] - previous.start[axis]) * (end[axis] - start[axis]) > 0,
    );
    if (Option.isSome(maybeStraight)) {
      maybeStraight.value.end = end;
    } else {
      result.push({ start, end, axis, sites: new Map() });
    }
  }
  return result;
}

function contains({ start, end, axis }: Segment, position: number) {
  return position >= Math.min(start[axis], end[axis]) && position <= Math.max(start[axis], end[axis]);
}

// Copies of a shared stem must also agree on where to turn back onto it.
// Index every endpoint and bend before considering through intersections.
function tracks(segments: Segment[], axis: Axis) {
  const other = axis === "x" ? "y" : "x";
  const groups = Map.groupBy(segments, (segment) => segment.start[other]);
  for (const group of groups.values()) {
    const sites = new Map<number, Site>();
    for (const segment of group) {
      segment.sites = sites;
      for (const point of [segment.start, segment.end]) sites.set(point[axis], { point, fixed: true });
    }
  }
  return groups;
}

interface Span {
  axis: Axis;
  start: number;
  end: number;
  crossings: ElkPoint[];
}

function spans({ axis, sites }: Segment) {
  const result: Span[] = [];
  let start = 0;
  let crossings: ElkPoint[] = [];
  for (const [position, site] of [...sites].sort(([a], [b]) => a - b)) {
    if (site.fixed) {
      if (crossings.length) result.push({ axis, start, end: position, crossings });
      start = position;
      crossings = [];
    } else crossings.push(site.point);
  }
  return result;
}

// A gap is centred on the apex, so its clearance extends farther to the right.
const offset = { x: halfGap, y: 0 };
const crowded = ({ start, end, crossings }: Span) => end - start < spacing * crossings.length;

function reserveSpace(runs: Span[]) {
  // If the whole span is shorter than its jumps, route those jumps on a
  // parallel stretch. The perpendicular wire supplies the room for the turn.
  const detours = new Set(runs.filter(crowded).flatMap((run) => run.crossings));
  for (const run of runs) {
    const { axis, start, end, crossings } = run;
    const middle = (start + end) / 2;
    if (crowded(run)) {
      const first = middle - ((crossings.length - 1) * spacing) / 2;
      crossings.forEach((point, i) => {
        point[axis] = first + i * spacing;
      });
      continue;
    }

    // Subtract the space for preceding crossings. The remaining coordinates
    // must be nondecreasing. Pack from each end and share the displacement.
    const min = start + spacing / 2 - offset[axis];
    const max = end - spacing / 2 - offset[axis] - (crossings.length - 1) * spacing;
    const desired = crossings.map((point, i) => {
      const position = point[axis];
      const shift = detours.has(point) ? (position < middle ? spacing : -spacing) : 0;
      return Math.max(min, Math.min(max, position + shift - i * spacing));
    });
    let low = min;
    for (const [i, point] of crossings.entries()) {
      low = Math.max(low, at(desired, i));
      point[axis] = low;
    }
    let high = max;
    for (let i = crossings.length - 1; i >= 0; i--) {
      high = Math.min(high, at(desired, i));
      const point = at(crossings, i);
      point[axis] = (point[axis] + high) / 2 + i * spacing;
    }
  }
}

function appendSegment(points: WirePoint[], segment: Segment) {
  const { start, end, axis, sites } = segment;
  const direction = Math.sign(end[axis] - start[axis]);
  const ordered = [...sites].filter(([value]) => value !== start[axis] && contains(segment, value)).sort(([a], [b]) => direction * (a - b));
  const other = axis === "x" ? "y" : "x";
  let previous = Option.getOrThrow(Option.fromUndefinedOr(sites.get(start[axis])));
  for (const [, site] of ordered) {
    const { point, fixed } = site;
    const { x, y } = point;
    if (previous.point[other] !== point[other]) {
      // Turn outside both jumps. A short span doubles back on a separate
      // stretch so it never paints over its own gap or semicircle.
      const from = previous.point[axis] + (previous.fixed ? 0 : offset[axis] + direction * radius);
      const to = point[axis] + (fixed ? 0 : offset[axis] - direction * radius);
      const turn = direction * (to - from) > 0 ? (from + to) / 2 : fixed ? from + direction : to - direction;
      points.push(alongLine({ ...previous.point, [axis]: turn }), alongLine({ ...point, [axis]: turn }));
    }
    if (fixed) points.push(alongLine(point));
    else if (axis === "y") {
      points.push({ x, y: y - direction * radius, via: "line" }, { x, y: y + direction * radius, via: "arc" });
    } else {
      points.push({ x: x + radius - direction * halfGap, y, via: "line" }, { x: x + radius + direction * halfGap, y, via: "gap" });
    }
    previous = site;
  }
}

function pathData(points: WirePoint[]) {
  return points
    .map(({ x, y, via }, index) => {
      const position = x + " " + y;
      if (!index || via === "gap") return "M" + position;
      if (via !== "arc") return "L" + position;
      const dy = y - at(points, index - 1).y;
      return `A${radius} ${radius} 0 0 ${dy > 0 ? 1 : 0} ${position}`;
    })
    .join(" ");
}

/** Resolve the two coordinates of each crossing once, then draw and hit-test
 * the same routed points, regardless of which way a wire traverses them. */
export function crossingPaths(sections: Section[]) {
  const wires = sections.map(segments);
  const all = wires.flat();
  const horizontal = all.filter((segment) => segment.axis === "x");
  const vertical = all.filter((segment) => segment.axis === "y");
  const rows = tracks(horizontal, "x");
  const columns = tracks(vertical, "y");
  for (const down of vertical) {
    const x = down.start.x;
    for (const across of horizontal) {
      const y = across.start.y;
      if (!contains(down, y) || !contains(across, x)) continue;
      const maybeSite = Option.orElse(Option.fromUndefinedOr(down.sites.get(y)), () => Option.fromUndefinedOr(across.sites.get(x)));
      const site = Option.getOrElse(maybeSite, () => ({ point: { x, y }, fixed: false }));
      down.sites.set(y, site);
      across.sites.set(x, site);
    }
  }
  reserveSpace([...rows.values(), ...columns.values()].flatMap((group) => spans(at(group, 0))));

  return wires.map((wire, index) => {
    const points: WirePoint[] = [alongLine(at(at(sections, index).points, 0))];
    for (const segment of wire) appendSegment(points, segment);
    return { points, d: pathData(points) };
  });
}
