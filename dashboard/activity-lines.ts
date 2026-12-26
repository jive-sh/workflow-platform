import { Array as Arr, Option } from "effect";
import type { ElkPoint } from "elkjs/lib/elk-api";
import { crossingPaths, type WirePoint } from "./activity-crossings";
import type { activityGraph, Connection, layoutActivity } from "./activity-graph";
import { findIn, isSame, isWithin, targetOf } from "./dom";

interface Wire {
  link: Connection;
  points: WirePoint[];
  path: SVGPathElement;
}

// ELK segments are orthogonal. Project onto each segment to distinguish shared
// strokes from equally distant parallel lines on opposite sides of the pointer.
const clamp = (value: number, a: number, b: number) => Math.max(Math.min(a, b), Math.min(value, Math.max(a, b)));

export function routesAt(lines: Pick<Wire, "link" | "points">[], routes: Connection[][], point: ElkPoint, scale: number, active: Connection[][]) {
  let nearest = Infinity;
  let maybeHit = Option.none<ElkPoint>();
  const matches = new Set<Connection>();
  for (const { link, points } of lines) {
    // Allow one pixel of jitter while following a single branch through a crossing.
    const selected = active.some((route) => route.includes(link));
    const consider = (x: number, y: number, following: boolean) => {
      const distance = Math.hypot(point.x - x, point.y - y) * scale;
      if (distance > 7) return;
      const score = distance - (following ? 1 : 0);
      if (score < nearest) {
        nearest = score;
        maybeHit = Option.some({ x, y });
        matches.clear();
      }
      if (score === nearest && Option.exists(maybeHit, (hit) => hit.x === x && hit.y === y)) matches.add(link);
    };
    for (const [a, b] of Arr.zip(points, points.slice(1))) {
      const following = selected && (active.length === 1 || b.via !== "line");
      if (b.via === "arc" && point.x > a.x) {
        // Project radially onto the right semicircle. The adjacent straight
        // segments already cover both ends for a pointer to its left.
        const centerY = (a.y + b.y) / 2;
        const dx = point.x - a.x;
        const dy = point.y - centerY;
        const ratio = Math.abs(b.y - a.y) / (2 * Math.hypot(dx, dy));
        consider(a.x + dx * ratio, centerY + dy * ratio, following);
      }
      // A new trace picks the visible stroke. An existing trace can also
      // continue straight through the gap or across the chord of the bend.
      if (b.via === "line" || following) consider(clamp(point.x, a.x, b.x), clamp(point.y, a.y, b.y), following);
    }
  }
  return routes.filter((route) => route.some((link) => matches.has(link)));
}

/** Keep the chosen branch on a shared stem. Entering the stem directly shows every route. */
export const routesToHighlight = (matches: Connection[][], active: Connection[][]) =>
  active.length === 1 && active.every((route) => matches.includes(route)) ? active : matches;

/** Layout rebuilds every connection. An implicit Finished route has no queue, only its source step. */
export function routeSelection() {
  const key = (route: Connection[]) => {
    const { from, to } = Option.getOrThrow(Arr.head(route));
    return to.startsWith("line:") ? to : from;
  };
  let keys = new Set<string>();
  const select = (paths: Connection[][]) => {
    keys = new Set(paths.map(key));
    return paths;
  };
  return { select, restore: (routes: Connection[][]) => select(routes.filter((route) => keys.has(key(route)))) };
}

/** Index whole routes once, including both ends of a retry without duplicating a self-loop. */
export function traceRoutes(routes: Connection[][]) {
  const index = new Map<string, Connection[][]>();
  for (const route of routes) {
    const ids = new Set(route.flatMap((link) => [link.from, link.to]));
    for (const id of ids) {
      const maybePaths = Option.fromUndefinedOr(index.get(id));
      if (Option.isSome(maybePaths)) maybePaths.value.push(route);
      else index.set(id, [route]);
    }
  }
  const at = (id: string) => Option.getOrElse(Option.fromUndefinedOr(index.get(id)), () => []);
  return {
    at,
    outcome({ source, maybeEdge }: { source: string; maybeEdge: Option.Option<string> }) {
      return Option.match(maybeEdge, {
        // A legacy Finished outlet has no queue ID and can share its tail with other tasks.
        onNone: () => at(source).filter((route) => Option.exists(Arr.head(route), ({ from }) => from === source)),
        onSome: (edge) => at("line:" + edge),
      });
    },
  };
}

interface DiagramLines {
  canvas: HTMLElement;
  flow: HTMLElement;
  boxes: Map<string, HTMLElement>;
  layout: Awaited<ReturnType<typeof layoutActivity>>;
  graph: ReturnType<typeof activityGraph>;
  selection: ReturnType<typeof routeSelection>;
  /** Aborted when a new layout redraws the lines over the same cards. */
  signal: AbortSignal;
}

export function drawLines({ canvas, flow, boxes, layout, graph, selection, signal }: DiagramLines) {
  const { connections, routes, nodes } = graph;
  const svg = <K extends keyof SVGElementTagNameMap>(tag: K) => flow.ownerDocument.createElementNS("http://www.w3.org/2000/svg", tag);
  const wires = svg("svg");
  wires.setAttribute("class", "wires");
  wires.setAttribute("aria-hidden", "true");
  const sections = Option.getOrElse(Option.fromUndefinedOr(layout.edges), () => []).flatMap((edge) => {
    const link = Option.getOrThrow(Arr.get(connections, Number(edge.id.slice("path:".length))));
    return Option.getOrElse(Option.fromUndefinedOr(edge.sections), () => []).map((section) => ({
      link,
      points: [section.startPoint, ...Option.getOrElse(Option.fromUndefinedOr(section.bendPoints), () => []), section.endPoint],
    }));
  });
  const lines: Wire[] = Arr.zip(crossingPaths(sections), sections).map(([{ points, d }, { link }]) => {
    const path = svg("path");
    path.setAttribute("d", d);
    path.dataset["from"] = link.from;
    path.dataset["to"] = link.to;
    wires.append(path);
    return { link, points, path };
  });
  Option.map(findIn(flow, ":scope > .wires"), (drawn) => drawn.remove());
  flow.prepend(wires);

  const index = traceRoutes(routes);
  const targets = new Map<Element, { paths: Connection[][]; task: boolean }>();
  for (const [id, box] of boxes) {
    const task = Option.exists(Option.fromUndefinedOr(nodes.get(id)), ({ kind }) => kind === "step");
    targets.set(box, { paths: index.at(id), task });
    if (task)
      box.querySelectorAll<HTMLElement>(".outcome").forEach((outcome) => {
        const paths = index.outcome({ source: id, maybeEdge: Option.fromUndefinedOr(outcome.dataset["outcome"]) });
        targets.set(outcome, { paths, task: false });
      });
  }
  let active: Connection[][] = [];
  let focused: Connection[][] = [];
  let pinned = selection.restore(routes);
  function trace(next: Connection[][]) {
    if (next.length === active.length && next.every((route, i) => isSame(Arr.get(active, i), route))) return;
    active = next;
    const links = new Set(active.flat());
    for (const { link, path } of lines) {
      const selected = links.has(link);
      path.classList.toggle("traced", selected);
      if (selected) wires.append(path);
    }
    const selected = new Set(active);
    for (const [target, { paths }] of targets)
      target.classList.toggle(
        "traced",
        paths.some((path) => selected.has(path)),
      );
  }

  function routesOf(target: Element) {
    const maybeLabel = Option.fromNullOr(target.closest(".outcome, .badge, .comment, .flow > *"));
    const maybeMatch = Option.filter(
      Option.flatMap(maybeLabel, (label) => Option.fromUndefinedOr(targets.get(label))),
      ({ task }) => !task,
    );
    return Option.match(maybeMatch, { onNone: () => [], onSome: ({ paths }) => paths });
  }
  /** The routes under the pointer, on an element of the diagram. */
  function hit(event: MouseEvent, target: Element) {
    if (target !== flow) return routesOf(target);
    // A layout without a width places no line, so none is under the pointer.
    return Option.match(Option.fromUndefinedOr(layout.width), {
      onNone: () => [],
      onSome: (width) => {
        const bounds = flow.getBoundingClientRect();
        const scale = bounds.width / width;
        const point = { x: (event.clientX - bounds.left) / scale, y: (event.clientY - bounds.top) / scale };
        return routesAt(lines, routes, point, scale, active);
      },
    });
  }
  const restore = () => trace(focused.length ? focused : pinned);
  restore();
  // The viewport suppresses clicks after a drag or pinch before they reach this handler.
  canvas.onclick = (event) => {
    const maybeTarget = Option.filter(targetOf(event), (one) => !isWithin(one, "button:not(.outcome)"));
    if (Option.isNone(maybeTarget)) return;
    const target = maybeTarget.value;
    const background = target === canvas || isSame(Option.fromNullOr(flow.parentElement), target) || target === flow;
    if (!background && !isWithin(target, ".outcome, [data-edge], .merge, .line-handle, .final")) return;
    pinned = selection.select(routesToHighlight(hit(event, target), active));
    trace(pinned);
  };
  flow.addEventListener(
    "focusin",
    (event) => {
      focused = Option.match(
        Option.filter(targetOf(event), (target) => target.matches(":focus-visible")),
        { onNone: () => [], onSome: routesOf },
      );
      restore();
    },
    { signal },
  );
  flow.addEventListener(
    "focusout",
    () => {
      focused = [];
      restore();
    },
    { signal },
  );
  flow.onpointerleave = restore;
  flow.onpointermove = (event) => {
    const maybeTarget = targetOf(event);
    if (event.pointerType === "touch" || event.buttons || Option.isNone(maybeTarget)) return;
    const target = maybeTarget.value;
    if (isWithin(target, ".badge, .comment")) return trace(pinned);
    if (isWithin(target, ".traced > .activity") && !isWithin(target, ".outcome")) return;
    const matches = hit(event, target);
    if (matches.length) trace(routesToHighlight(matches, active));
    else restore();
  };
}
