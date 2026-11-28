'use client';

/**
 * ONE WORKFLOW'S STEPS AS A DAG, the one drawing of a workflow at every depth, the top included: each step a box with its
 * name as its heading, the run's start and end small boxes of their own, laid out by ELK's layered algorithm (`elkjs`, which
 * the host page brings, as it brings React) so every forward arrow points down. Edges are routed orthogonally around the
 * boxes, each with its condition and the window's runs beside its own line and its arrowhead at its target; an edge back to
 * an earlier step is routed apart by ELK as a feedback edge, dashed. What a box shows under its heading is the page's
 * (`WorkflowsDashboard`): a step that is a workflow, that workflow's tasks, runs and limits; any other, its own calls.
 *
 * The graph is the workflow's declared one, or for a workflow that declares none its steps in their declared order
 * (`views/step-graph.ts` `inOrder`), so every workflow has one.
 *
 * Steps that feed no other step and that no step feeds, two or more whose lines from the run's start and to its end read
 * the same, are drawn in a grid under the graph with those lines said once in words (`standAloneSteps`): Upkeep's 26 such
 * steps drew 52 lines that all said "on its own trigger" and "what it finishes leaves here", in a row 6,146 px wide.
 *
 * Chosen over dagre (`@dagrejs/dagre`): ELK routes edges around nodes and places labels beside their own edges, and routes
 * feedback edges apart; dagre does none of those, and its edges and labels cross nodes.
 */
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS } from '../graph';
import type { GraphEdge, WorkflowGraph } from '../views/step-graph';

/** A step box's width; an end's; each box's height is measured from what it shows. */
const NODE_WIDTH = 250;
const END_WIDTH = 96;
const LABEL_LINE = 13;
/** An edge label's lines are wrapped at this many characters, so a long condition stays beside its own line. */
const LABEL_CHARS = 22;
const charWidth = 6.1;

const isEnd = (name: string) => name === RUN_STARTS || name === RUN_ENDS || name === A_STEP_FAILS;

/** An edge's label: its condition and how many runs took it in the window, wrapped into lines; none with neither. Pure. */
export const edgeLabelLines = (e: Pick<GraphEdge, 'when' | 'runs'>): ReadonlyArray<string> => {
  const text = [e.when, e.runs === 0 ? '' : `${e.runs.toLocaleString('en-US')} run${e.runs === 1 ? '' : 's'}`].filter((t) => t !== '').join(' · ');
  const lines: string[] = [];
  for (const word of text.split(' ').filter((w) => w !== '')) {
    const last = lines[lines.length - 1];
    if (last !== undefined && last.length + 1 + word.length <= LABEL_CHARS) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
};

/**
 * The boxes a graph draws, in the order ELK is given them, which decides which edges go against the flow: the run's start,
 * then each step by how few edges reach it from the start (ties, and steps no edge reaches, in their declared order), then
 * the ends. In declared order alone, Decompile's Pick, declared before the claim step every run takes first, was drawn above
 * the run's start. Pure.
 */
export const graphBoxes = (graph: Pick<WorkflowGraph, 'steps' | 'edges'>): ReadonlyArray<string> => {
  const names = graph.steps.map((s) => s.name);
  const depth = new Map<string, number>([[RUN_STARTS, 0]]);
  for (let frontier = [RUN_STARTS], d = 1; frontier.length > 0; d += 1) {
    frontier = graph.edges.filter((e) => frontier.includes(e.from) && !depth.has(e.to)).map((e) => e.to);
    for (const to of frontier) depth.set(to, d);
  }
  const byFlow = [...names].sort((a, b) => (depth.get(a) ?? Infinity) - (depth.get(b) ?? Infinity) || names.indexOf(a) - names.indexOf(b));
  return [RUN_STARTS, ...(graph.edges.some((e) => e.from === A_STEP_FAILS) ? [A_STEP_FAILS] : []), ...byFlow, RUN_ENDS];
};

/** Steps drawn in a grid without lines: each one's only lines are one from the run's start and one to its end, labelled as given. */
export interface StandAloneSteps {
  readonly steps: ReadonlyArray<string>;
  readonly into: ReadonlyArray<string>;
  readonly outOf: ReadonlyArray<string>;
}

/**
 * A graph's steps that feed no other step and that no step feeds, grouped by the labels of their two lines, each group of
 * two or more to be drawn in a grid; and the graph left to lay out, without them. A step on its own keeps its lines, and so
 * does one whose lines read differently from every other's (Repair names' two steps, each with its own condition). Pure.
 */
export const standAloneSteps = (graph: Pick<WorkflowGraph, 'steps' | 'edges'>): { readonly grids: ReadonlyArray<StandAloneSteps>; readonly drawn: Pick<WorkflowGraph, 'steps' | 'edges'> } => {
  const groups = new Map<string, { readonly steps: string[]; readonly into: ReadonlyArray<string>; readonly outOf: ReadonlyArray<string> }>();
  for (const { name } of graph.steps) {
    const touching = graph.edges.filter((e) => e.from === name || e.to === name);
    const into = touching.find((e) => e.from === RUN_STARTS);
    const outOf = touching.find((e) => e.to === RUN_ENDS);
    if (touching.length !== 2 || into === undefined || outOf === undefined) continue;
    const labels = { into: edgeLabelLines(into), outOf: edgeLabelLines(outOf) };
    const key = JSON.stringify(labels);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { steps: [name], ...labels });
    else group.steps.push(name);
  }
  const grids = [...groups.values()].filter((g) => g.steps.length >= 2);
  const apart = new Set(grids.flatMap((g) => g.steps));
  return {
    grids,
    drawn: { steps: graph.steps.filter((s) => !apart.has(s.name)), edges: graph.edges.filter((e) => !apart.has(e.from) && !apart.has(e.to)) },
  };
};

/** What a grid of steps says in place of their lines: "These 26 steps feed no other step… Into each: on its own trigger." Pure. */
export const standAloneWords = (grid: StandAloneSteps): string => {
  const into = grid.into.join(' ');
  const outOf = grid.outOf.join(' ');
  return [
    `These ${grid.steps.length} steps feed no other step and no step feeds them, so they are drawn without lines.`,
    ...(into === '' ? [] : [`Into each from the run's start: ${into}.`]),
    ...(outOf === '' ? [] : [`Out of each to the run's end: ${outOf}.`]),
  ].join(' ');
};

/** The edges drawn: those whose two ends are boxes. Pure. */
export const graphEdges = (graph: Pick<WorkflowGraph, 'steps' | 'edges'>): ReadonlyArray<GraphEdge> => {
  const boxes = new Set(graphBoxes(graph));
  return graph.edges.filter((e) => boxes.has(e.from) && boxes.has(e.to));
};

/** What ELK is asked to lay out, given each box's measured height. Pure, so a test lays a graph out without a page. */
export const layoutRequest = (input: { readonly graph: Pick<WorkflowGraph, 'steps' | 'edges'>; readonly heightOf: (box: string) => number }): ElkNode => {
  const edges = graphEdges(input.graph);
  return {
    id: 'steps',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.feedbackEdges': 'true',
      // The declared order decides which edges go against the flow: only one to an earlier step.
      'elk.layered.cycleBreaking.strategy': 'MODEL_ORDER',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      // Placed to keep edges short and straight: half the width of the default placement on Decompile's 37 edges (2026-11-21).
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.spacing.nodeNodeBetweenLayers': '56',
      'elk.spacing.nodeNode': '30',
      'elk.spacing.edgeNode': '16',
      'elk.spacing.edgeEdge': '10',
      'elk.spacing.edgeLabel': '4',
      'elk.layered.edgeLabels.sideSelection': 'SMART_DOWN',
      'elk.padding': '[top=12,left=12,bottom=12,right=12]',
    },
    children: graphBoxes(input.graph).map((name) => ({ id: name, width: isEnd(name) ? END_WIDTH : NODE_WIDTH, height: input.heightOf(name) })),
    edges: edges.map((e, i) => {
      const lines = edgeLabelLines(e);
      return {
        id: `edge-${i}`, sources: [e.from], targets: [e.to],
        labels: lines.length === 0 ? [] : [{ id: `label-${i}`, text: lines.join('\n'), width: Math.ceil(Math.max(...lines.map((l) => l.length)) * charWidth) + 10, height: lines.length * LABEL_LINE + 4 }],
      };
    }),
  };
};

export interface Laid {
  readonly boxes: ReadonlyMap<string, { readonly x: number; readonly y: number; readonly h: number }>;
  readonly edges: ReadonlyArray<{ readonly edge: GraphEdge; readonly back: boolean; readonly points: ReadonlyArray<{ readonly x: number; readonly y: number }>; readonly label: { readonly x: number; readonly y: number; readonly w: number; readonly lines: ReadonlyArray<string> } | null }>;
  readonly width: number;
  readonly height: number;
}

const elk = new ELK();

/** The layout of a graph's boxes and edges, given each box's height. */
export const layOut = async (input: { readonly graph: Pick<WorkflowGraph, 'steps' | 'edges'>; readonly heightOf: (box: string) => number }): Promise<Laid> => {
  const drawn = graphEdges(input.graph);
  const laid = await elk.layout(layoutRequest(input));
  const boxes = new Map((laid.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0, h: c.height ?? 0 }]));
  const edges = (laid.edges ?? []).map((e, i) => {
    const s = e.sections?.[0];
    const label = e.labels?.[0];
    const points = s === undefined ? [] : [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    const from = boxes.get(drawn[i]!.from), to = boxes.get(drawn[i]!.to);
    return {
      edge: drawn[i]!,
      back: from !== undefined && to !== undefined && to.y < from.y,
      points,
      label: label === undefined || label.x === undefined || label.y === undefined ? null : { x: label.x, y: label.y, w: label.width ?? 0, lines: edgeLabelLines(drawn[i]!) },
    };
  });
  return { boxes, edges, width: laid.width ?? 0, height: laid.height ?? 0 };
};

/** What one step's box shows: where its heading links (none for a step that is no workflow) and what is under it. */
export interface StepBox {
  readonly href: string | null;
  readonly title: string;
  readonly body: ReactNode;
}

export interface WorkflowDagProps {
  readonly graph: WorkflowGraph;
  /** A step's box, by the step's name. */
  readonly box: (step: string) => StepBox;
}

/** A step's box: its name, a link to its workflow where it is one, and what the page shows under it. */
function StepBoxView({ name, box, style }: { readonly name: string; readonly box: StepBox; readonly style?: CSSProperties }) {
  return (
    <div data-step={name} className="wp-node" style={style}>
      {box.href === null ? <span className="wp-node-name" title={box.title}>{name}</span> : <a className="wp-node-name" href={box.href} title={box.title}>{name} ›</a>}
      {box.body}
    </div>
  );
}

export function WorkflowDag({ graph: whole, box }: WorkflowDagProps) {
  const { grids, drawn: graph } = standAloneSteps(whole);
  const boxes = graphBoxes(graph);
  // Each box's height, measured as drawn, then the layout from them; laid out again whenever a height or the edges change.
  const map = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<string>('');
  const [laid, setLaid] = useState<Laid | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useLayoutEffect(() => {
    const el = map.current;
    if (el === null) return;
    const measure = () => setHeights(JSON.stringify([...el.querySelectorAll('[data-step]')].map((n) => [n.getAttribute('data-step'), Math.ceil(n.getBoundingClientRect().height)])));
    measure();
    const watch = new ResizeObserver(measure);
    for (const n of el.querySelectorAll('[data-step]')) watch.observe(n);
    return () => watch.disconnect();
  }, [boxes.join('\u0000')]);
  const edgesKey = JSON.stringify(graph.edges.map((e) => [e.from, e.to, e.when, e.runs]));
  useEffect(() => {
    if (heights === '') return;
    const h = new Map(JSON.parse(heights) as Array<[string, number]>);
    let current = true;
    layOut({ graph, heightOf: (name) => h.get(name) ?? 60 })
      .then((l) => { if (current) { setLaid(l); setFailed(null); } })
      .catch((e: unknown) => { if (current) setFailed(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `graph` is read through `edgesKey` and `heights`.
  }, [heights, edgesKey]);
  // Opened at the run's start, once: a graph wider than its box opened at its left edge showed nothing on a phone.
  const scrollBox = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    const el = scrollBox.current;
    const start = laid?.boxes.get(RUN_STARTS);
    if (laid === null || opened.current || el === null || start === undefined) return;
    opened.current = true;
    if (el.clientWidth < laid.width) el.scrollLeft = Math.max(0, start.x + END_WIDTH / 2 - el.clientWidth / 2);
  }, [laid]);
  // The frame's width, so a graph wider than it says so in words: Upkeep's 28 steps were 6,146 px wide in a 1,026 px frame.
  // A graph whose every step is in a grid has no frame.
  const framed = graph.steps.length > 0;
  const [frameWidth, setFrameWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = scrollBox.current;
    if (el === null) return;
    const measure = () => setFrameWidth(el.clientWidth);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [framed]);
  const wider = laid !== null && frameWidth !== null && frameWidth < laid.width;
  /**
   * EVERY BOX REACHABLE WITH ANY POINTER: the frame scrolls sideways inside itself, but a mouse wheel scrolls only down and
   * an overlay scrollbar is hidden until one scrolls, so a mouse drag on its background (not on a box, whose text can be
   * selected) scrolls it too. A touch scrolls it natively.
   */
  const drag = useRef<{ readonly pointer: number; readonly x: number; readonly scrollLeft: number } | null>(null);
  const onBackground = (target: EventTarget | null): boolean => target instanceof Element && target.closest('.wp-node') === null;

  return (
    <div className="wp-dag-wrap">
      {failed === null ? null : <p className="wp-line wp-bad">The steps could not be laid out: {failed}</p>}
      {wider ? <p className="wp-line wp-mut">Wider than this frame: scroll it sideways, drag its background, or click it and use the arrow keys.</p> : null}
      {!framed ? null : <div ref={scrollBox} className="wp-dag-scroll" tabIndex={0} role="region" aria-label="The workflow's steps"
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' || e.button !== 0 || !onBackground(e.target)) return;
          drag.current = { pointer: e.pointerId, x: e.clientX, scrollLeft: e.currentTarget.scrollLeft };
          e.currentTarget.setPointerCapture(e.pointerId);
          e.preventDefault();
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d !== null && d.pointer === e.pointerId) e.currentTarget.scrollLeft = d.scrollLeft - (e.clientX - d.x);
        }}
        onPointerUp={(e) => { if (drag.current?.pointer === e.pointerId) drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}>
        <div ref={map} className="wp-dag" style={{ width: laid === null ? undefined : laid.width, height: laid === null ? undefined : laid.height }}>
          {laid === null ? null : (
            <svg className="wp-dag-edges" width={laid.width} height={laid.height} aria-hidden="true">
              <defs>
                <marker id="wp-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0,0 L10,5 L0,10 z" fill="var(--wp-edge)" />
                </marker>
              </defs>
              {laid.edges.map(({ edge, back, points }) => (
                <polyline key={`${edge.from}>${edge.to}`} points={points.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="var(--wp-edge)"
                  strokeWidth={edge.runs === 0 ? 1.1 : 1.6} strokeDasharray={back ? '7 4' : undefined} markerEnd="url(#wp-arrow)" />
              ))}
              {laid.edges.map(({ edge, label }) => (label === null ? null : (
                <g key={`label:${edge.from}>${edge.to}`}>
                  <rect x={label.x} y={label.y} width={label.w} height={label.lines.length * LABEL_LINE + 4} rx={3} fill="var(--wp-bg)" stroke="var(--wp-edge)" strokeWidth="0.6" />
                  <text x={label.x + 5} y={label.y + 12} fontSize="10.5" fill="var(--wp-fg)">
                    {label.lines.map((line, i) => <tspan key={i} x={label.x + 5} dy={i === 0 ? 0 : LABEL_LINE}>{line}</tspan>)}
                    <title>{`${edge.from} → ${edge.to}`}</title>
                  </text>
                </g>
              )))}
            </svg>
          )}
          {boxes.map((name) => {
            const at = laid?.boxes.get(name);
            const style = at === undefined ? { position: 'absolute' as const, left: 0, top: 0, visibility: 'hidden' as const } : { position: 'absolute' as const, left: at.x, top: at.y };
            if (isEnd(name)) return <div key={name} data-step={name} className="wp-node wp-node-end" style={style}>{name}</div>;
            return <StepBoxView key={name} name={name} box={box(name)} style={style} />;
          })}
        </div>
      </div>}
      {grids.map((grid) => (
        <div key={grid.steps.join('\u0000')} data-stand-alone-steps>
          <p className="wp-line wp-mut">{standAloneWords(grid)}</p>
          <div className="wp-dag-grid" role="list" aria-label="Steps that feed no other step">
            {grid.steps.map((name) => <div key={name} role="listitem"><StepBoxView name={name} box={box(name)} /></div>)}
          </div>
        </div>
      ))}
      {whole.undeclared.length === 0 ? null : (
        <p className="wp-line wp-bad">Taken but not declared: {whole.undeclared.map((e) => `${e.from} → ${e.to} (${e.runs})`).join('; ')}</p>
      )}
    </div>
  );
}
