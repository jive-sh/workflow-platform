'use client';

/**
 * THE PROJECT'S WORKFLOWS AS A DAG, laid out by ELK's layered algorithm (`elkjs`, which the host page brings, as it brings
 * React): each workflow one node, in layers in topological order of the forward edges, so every forward arrow points down;
 * each stage's layers kept together (ELK's partitions, one per stage in the project's order) and shown as a band named in
 * a gutter on the left that no edge enters. Edges are routed orthogonally around the nodes, each with its label beside its
 * own line and its arrowhead at its target. A send-back, the only edge against the flow, is routed apart by ELK as a feedback
 * edge, dashed and labelled "sends back". A box's name opens that workflow's own level. Workflows no work flows to or from are not drawn: the list of steps under the map has them.
 *
 * Chosen over dagre (`@dagrejs/dagre`): ELK routes edges around nodes and places labels beside their own edges, lays out
 * partitions in order and routes feedback edges apart; dagre does none of those, and its edges and labels cross nodes.
 */
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { WorkflowFlow } from '../views/workflow-flows';
import type { WorkflowView, WorkflowsView } from '../views/workflows-view';
import { QueueBar } from './queue-bar';

/** An edge's label: what it is, and along a wait how many wait. */
const flowLabel = (f: WorkflowFlow): string => (f.kind === 'waits on' ? `${f.waiting.toLocaleString('en-US')} wait on it` : f.kind);
/** An edge's line: solid feeds, dashed sends back, dotted gives input, dash-dot waits on. */
const DASH: Readonly<Record<WorkflowFlow['kind'], string | undefined>> = { feeds: undefined, 'sends back': '7 4', 'gives input': '1.5 3.5', 'waits on': '7 3 1.5 3' };

/** The node's width; its height is measured from what it shows. */
const NODE_WIDTH = 250;
/** The left gutter the stages are named in. */
const GUTTER = 104;
const LABEL_HEIGHT = 15;
const labelWidth = (text: string) => Math.ceil(text.length * 6.3) + 10;

interface Laid {
  readonly nodes: ReadonlyMap<string, { readonly x: number; readonly y: number; readonly h: number }>;
  readonly edges: ReadonlyArray<{ readonly flow: WorkflowFlow; readonly points: ReadonlyArray<{ readonly x: number; readonly y: number }>; readonly label: { readonly x: number; readonly y: number; readonly w: number } | null }>;
  readonly width: number;
  readonly height: number;
}

const elk = new ELK();

/** The layout of the linked workflows, given each node's height. */
const layOut = async (input: {
  /** In pipeline order: by stage, then by depth through forward edges within it. */
  readonly workflows: ReadonlyArray<{ readonly name: string; readonly stage: number; readonly height: number }>;
  readonly flows: ReadonlyArray<WorkflowFlow>;
}): Promise<Laid> => {
  const asked: ElkNode = {
    id: 'workflows',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.partitioning.activate': 'true',
      // One layering for all, so every stage's layers come before the next stage's; laid out apart, unconnected groups sat side by side.
      'elk.separateConnectedComponents': 'false',
      'elk.layered.feedbackEdges': 'true',
      // The platform's pipeline order decides which edges go against the flow: only one to a workflow earlier in it, a
      // send-back. Left to itself, ELK kept Retry near-misses' send-back as forward and drew Decompile's feed going up.
      'elk.layered.cycleBreaking.strategy': 'MODEL_ORDER',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.spacing.nodeNodeBetweenLayers': '64',
      'elk.spacing.nodeNode': '36',
      'elk.spacing.edgeNode': '18',
      'elk.spacing.edgeEdge': '12',
      'elk.spacing.edgeLabel': '4',
      'elk.layered.edgeLabels.sideSelection': 'SMART_DOWN',
      'elk.padding': `[top=34,left=${GUTTER},bottom=16,right=16]`,
    },
    children: input.workflows.map((w) => ({ id: w.name, width: NODE_WIDTH, height: w.height, layoutOptions: { 'elk.partitioning.partition': String(w.stage) } })),
    edges: input.flows.map((f, i) => ({ id: `edge-${i}`, sources: [f.from], targets: [f.to], labels: [{ id: `label-${i}`, text: flowLabel(f), width: labelWidth(flowLabel(f)), height: LABEL_HEIGHT }] })),
  };
  const graph = await elk.layout(asked);
  const nodes = new Map((graph.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0, h: c.height ?? 0 }]));
  const edges = (graph.edges ?? []).map((e, i) => {
    const s = e.sections?.[0];
    const label = e.labels?.[0];
    return {
      flow: input.flows[i]!,
      points: s === undefined ? [] : [s.startPoint, ...(s.bendPoints ?? []), s.endPoint],
      label: label === undefined || label.x === undefined || label.y === undefined ? null : { x: label.x, y: label.y, w: label.width ?? 0 },
    };
  });
  return { nodes, edges, width: graph.width ?? 0, height: graph.height ?? 0 };
};

export interface WorkflowDagProps {
  readonly view: WorkflowsView;
  readonly phaseLabel: (phase: string) => string;
  /** A box's runs and agents now, with its limit controls. */
  readonly nodeStatus: (w: WorkflowView) => ReactNode;
  /** The address of a workflow's own level, which its box's name opens. */
  readonly hrefOfWorkflow: (workflow: string) => string;
}

function Node({ w, nodeStatus, href, style }: { readonly w: WorkflowView; readonly nodeStatus: (w: WorkflowView) => ReactNode; readonly href: string; readonly style?: CSSProperties }) {
  return (
    <div data-workflow={w.name} className="wp-node" style={style}>
      <a className="wp-node-name" href={href} title={`Open ${w.name}: ${w.description}`}>{w.name} ›</a>
      {w.queue === null ? null : <QueueBar queue={w.queue} queuedNeedingAnAgent={w.queuedNeedingAnAgent} />}
      <div className="wp-node-status">{nodeStatus(w)}</div>
    </div>
  );
}

export function WorkflowDag({ view, phaseLabel, nodeStatus, hrefOfWorkflow }: WorkflowDagProps) {
  const all = view.groups.flatMap((g) => g.workflows);
  const linkedNames = new Set(view.flows.flatMap((f) => [f.from, f.to]));
  const linked = all.filter((w) => linkedNames.has(w.name));
  const stageOf = new Map(view.groups.map((g, i) => [g.phase, i]));

  // Each box's height, measured as drawn, then the layout from them; laid out again whenever a height or the flows change.
  const map = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<string>('');
  const [laid, setLaid] = useState<Laid | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // Opened at its first box: on a phone the box shows one box across, and a map opened at its left edge showed none.
  const scrollBox = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (laid === null || opened.current || scrollBox.current === null) return;
    const first = [...laid.nodes.values()].sort((a, b) => a.y - b.y || a.x - b.x)[0];
    if (first === undefined) return;
    opened.current = true;
    if (scrollBox.current.clientWidth < laid.width) scrollBox.current.scrollLeft = Math.max(0, first.x - 12);
  }, [laid]);
  useLayoutEffect(() => {
    const el = map.current;
    if (el === null) return;
    const measure = () => setHeights(JSON.stringify([...el.querySelectorAll('[data-workflow]')].map((n) => [n.getAttribute('data-workflow'), Math.ceil(n.getBoundingClientRect().height)])));
    measure();
    const watch = new ResizeObserver(measure);
    for (const n of el.querySelectorAll('[data-workflow]')) watch.observe(n);
    return () => watch.disconnect();
  }, [view.at, linked.length]);
  const flowsKey = JSON.stringify(view.flows.map((f) => [f.from, f.to, f.kind, flowLabel(f)]));
  useEffect(() => {
    if (heights === '') return;
    const h = new Map(JSON.parse(heights) as Array<[string, number]>);
    let current = true;
    const inOrder = [...linked].sort((a, b) => a.place.stage - b.place.stage || a.place.depth - b.place.depth || a.name.localeCompare(b.name));
    layOut({ workflows: inOrder.map((w) => ({ name: w.name, stage: stageOf.get(w.phase) ?? 0, height: h.get(w.name) ?? 120 })), flows: view.flows })
      .then((l) => { if (current) { setLaid(l); setFailed(null); } })
      .catch((e: unknown) => { if (current) setFailed(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `linked` and `stageOf` follow `heights` and `flowsKey`.
  }, [heights, flowsKey]);

  // Each stage's band: from the top of its first box to the bottom of its last.
  const bands = laid === null ? [] : view.groups.flatMap((g) => {
    const ys = linked.filter((w) => w.phase === g.phase).flatMap((w) => { const n = laid.nodes.get(w.name); return n === undefined ? [] : [{ top: n.y, bottom: n.y + n.h }]; });
    return ys.length === 0 ? [] : [{ phase: g.phase, top: Math.min(...ys.map((y) => y.top)) - 24, bottom: Math.max(...ys.map((y) => y.bottom)) + 14 }];
  });
  if (linked.length === 0) return null;
  const others = all.length - linked.length;

  return (
    <div className="wp-dag-wrap">
      <p className="wp-line wp-mut">
        Each box is one workflow; its name opens it. Arrows point the way work goes, down the page: a solid arrow feeds the next
        workflow&apos;s tasks; dashed, &ldquo;sends back&rdquo;, returns work to an earlier one. Each stage is a band, named on the left.
        {others === 0 ? null : ` The ${others.toLocaleString('en-US')} workflow${others === 1 ? '' : 's'} no work flows to or from ${others === 1 ? 'is' : 'are'} in the list of steps below.`}
      </p>
      {failed === null ? null : <p className="wp-line wp-bad">The map could not be laid out: {failed}</p>}
      <div ref={scrollBox} className="wp-dag-scroll">
        <div ref={map} className="wp-dag" style={{ width: laid === null ? undefined : laid.width, height: laid === null ? undefined : laid.height }}>
          {laid === null ? null : (
            <svg className="wp-dag-edges" width={laid.width} height={laid.height} aria-hidden="true">
              <defs>
                <marker id="wp-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="11" markerHeight="11" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0,0 L10,5 L0,10 z" fill="var(--wp-edge)" />
                </marker>
              </defs>
              {bands.map((b, i) => (
                <g key={b.phase}>
                  <rect x={0} y={b.top} width={laid.width} height={b.bottom - b.top} fill={i % 2 === 0 ? 'var(--wp-band)' : 'transparent'} />
                  <foreignObject x={6} y={b.top + 6} width={GUTTER - 16} height={Math.max(40, b.bottom - b.top - 12)}>
                    <div className="wp-band-name">{phaseLabel(b.phase)}</div>
                  </foreignObject>
                </g>
              ))}
              {laid.edges.map(({ flow, points }) => (
                <polyline key={`${flow.from}>${flow.to}>${flow.kind}`} points={points.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="var(--wp-edge)"
                  strokeWidth={flow.kind === 'feeds' ? 1.8 : 1.5} strokeDasharray={DASH[flow.kind]} markerEnd="url(#wp-arrow)" />
              ))}
              {laid.edges.map(({ flow, label }) => (label === null ? null : (
                <g key={`label:${flow.from}>${flow.to}>${flow.kind}`}>
                  <rect x={label.x} y={label.y} width={label.w} height={LABEL_HEIGHT} rx={3} fill="var(--wp-bg)" stroke="var(--wp-edge)" strokeWidth="0.7" />
                  <text x={label.x + 5} y={label.y + 11} fontSize="10.5" fill="var(--wp-fg)">{flowLabel(flow)}{flow.why === null ? null : <title>{flow.why}</title>}</text>
                </g>
              )))}
            </svg>
          )}
          {linked.map((w) => {
            const at = laid?.nodes.get(w.name);
            return (
              <Node key={w.name} w={w} nodeStatus={nodeStatus} href={hrefOfWorkflow(w.name)}
                style={at === undefined ? { position: 'absolute', left: 0, top: 0, visibility: 'hidden' } : { position: 'absolute', left: at.x, top: at.y }} />
            );
          })}
        </div>
      </div>
    </div>
  );
}
