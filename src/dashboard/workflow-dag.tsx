'use client';

/**
 * THE PROJECT'S WORKFLOWS AS A DAG, laid out by ELK's layered algorithm (`elkjs`, which the host page brings, as it brings
 * React): each workflow one node, in layers in topological order of the forward edges, so every forward arrow points down;
 * each stage's layers kept together (ELK's partitions, one per stage in the project's order) and shown as a band named in
 * a gutter on the left that no edge enters. Edges are routed orthogonally around the nodes, each with its label beside its
 * own line and its arrowhead at its target. A send-back, the only edge against the flow, is routed apart by ELK as a feedback
 * edge, dashed and labelled "sends back". Workflows no work flows to or from are listed under their stages below the map.
 *
 * Chosen over dagre (`@dagrejs/dagre`): ELK routes edges around nodes and places labels beside their own edges, lays out
 * partitions in order and routes feedback edges apart; dagre does none of those, and its edges and labels cross nodes.
 */
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { WorkflowFlow } from '../views/workflow-flows';
import type { WorkflowView, WorkflowsView } from '../views/workflows-view';
import { queueSum } from './queue-table';

/** What starts a workflow's runs, in words. */
const startsLine = (w: WorkflowView): string =>
  w.startsOn.kind === 'queue' ? 'runs on its queue'
    : w.startsOn.kind === 'inputs' ? `runs when its inputs change: ${w.startsOn.says}`
      : 'runs on a timer or a request';

/** A queue's progress as a bar: done, running, queued and the rest, each segment lighter or darker than its neighbours. */
function QueueBar({ queue }: { readonly queue: NonNullable<WorkflowView['queue']> }) {
  const rest = queue.waiting + queue.stuck + queue.held;
  const total = Math.max(1, queue.done + queue.running + queue.queued + rest);
  const segments = [
    { n: queue.done, cls: 'wp-seg-done' },
    { n: queue.running, cls: 'wp-seg-running' },
    { n: queue.queued, cls: 'wp-seg-queued' },
    { n: rest, cls: 'wp-seg-rest' },
  ];
  const words = [
    `${queue.queued.toLocaleString('en-US')} queued`,
    `${queue.running.toLocaleString('en-US')} running`,
    `${queue.done.toLocaleString('en-US')} done`,
    ...(['waiting', 'stuck', 'held'] as const).filter((b) => queue[b] > 0).map((b) => `${queue[b].toLocaleString('en-US')} ${b}`),
  ];
  const sum = queueSum(queue);
  return (
    <div className="wp-queue">
      <div className="wp-bar" role="img" aria-label={words.join(', ')}>
        {segments.map((s) => (s.n === 0 ? null : <span key={s.cls} className={s.cls} style={{ width: `${(100 * s.n) / total}%` }} />))}
      </div>
      {/* Its tasks as a column addition (`queue-table.ts`): every category, one plus sign beside the last, a rule, the total. */}
      <table className="wp-sum">
        <tbody>
          {sum.addends.map((a, i) => (
            <tr key={a.category}>
              <td className="wp-sum-plus">{i === sum.addends.length - 1 ? '+' : ''}</td>
              <td className="wp-sum-n">{a.text}</td>
              <td className="wp-sum-label">{a.category}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="wp-sum-total">
            <td className="wp-sum-plus" />
            <td className="wp-sum-n">{sum.totalText}</td>
            <td className="wp-sum-label">total</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** An edge's label: what it is, and along a wait how many wait. */
const flowLabel = (f: WorkflowFlow): string => (f.kind === 'waits on' ? `${f.waiting.toLocaleString('en-US')} wait on it` : f.kind);
/** An edge's line: solid feeds, dashed sends back, dotted gives input, dash-dot waits on. */
const DASH: Readonly<Record<WorkflowFlow['kind'], string | undefined>> = { feeds: undefined, 'sends back': '7 4', 'gives input': '1.5 3.5', 'waits on': '7 3 1.5 3' };

/** The node's width; its height is measured from what it shows. */
const NODE_WIDTH = 250;
/** The left gutter the stages are named in. */
const GUTTER = 150;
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
  /** A stage's figures, beside its name. */
  readonly phaseLine: (phase: string) => ReactNode;
  /** A node's runs and agents now, with its limit controls. */
  readonly nodeStatus: (w: WorkflowView) => ReactNode;
  /** A node's link to its definition. */
  readonly nodeHref: (w: WorkflowView) => string;
  /** The open node's steps, graph and costs. */
  readonly detail: (w: WorkflowView) => ReactNode;
}

function Node({ w, flows, open, setOpen, nodeStatus, nodeHref, style }: { readonly w: WorkflowView; readonly flows: ReadonlyArray<WorkflowFlow>; readonly open: boolean; readonly setOpen: (open: boolean) => void; readonly nodeStatus: (w: WorkflowView) => ReactNode; readonly nodeHref: (w: WorkflowView) => string; readonly style?: CSSProperties }) {
  const into = flows.filter((f) => f.to === w.name);
  const out = flows.filter((f) => f.from === w.name);
  const word = (f: WorkflowFlow) => (f.kind === 'feeds' ? '' : f.kind === 'waits on' ? ` (${f.waiting.toLocaleString('en-US')} waiting)` : ` (${f.kind})`);
  return (
    <div data-workflow={w.name} className={open ? 'wp-node wp-node-open' : 'wp-node'} style={style}>
      <div className="wp-node-head">
        <button type="button" className="wp-node-name" aria-expanded={open} onClick={() => setOpen(!open)} title={w.description}>{open ? '▾' : '▸'} {w.name}</button>
        <a className="wp-mut" href={nodeHref(w)} title="Its definition">source</a>
      </div>
      <div className="wp-node-what" title={w.description}>{w.description}</div>
      <div className="wp-node-starts wp-mut" title={startsLine(w)}>{startsLine(w)}</div>
      {into.length === 0 && out.length === 0 ? null : (
        <div className="wp-node-flows wp-mut">
          {into.length === 0 ? null : <span>from {into.map((f) => `${f.from}${word(f)}`).join(', ')}</span>}
          {out.length === 0 ? null : <span>to {out.map((f) => `${f.to}${word(f)}`).join(', ')}</span>}
        </div>
      )}
      {w.queue === null ? null : <QueueBar queue={w.queue} />}
      <div className="wp-node-status">{nodeStatus(w)}</div>
    </div>
  );
}

export function WorkflowDag({ view, phaseLabel, phaseLine, nodeStatus, nodeHref, detail }: WorkflowDagProps) {
  const [open, setOpenName] = useState<string | null>(null);
  const all = view.groups.flatMap((g) => g.workflows);
  const linkedNames = new Set(view.flows.flatMap((f) => [f.from, f.to]));
  const linked = all.filter((w) => linkedNames.has(w.name));
  const stageOf = new Map(view.groups.map((g, i) => [g.phase, i]));
  const openWorkflow = all.find((w) => w.name === open) ?? null;
  const panel = useRef<HTMLDivElement>(null);
  const setOpen = (name: string) => (on: boolean) => setOpenName(on ? name : null);
  useEffect(() => { if (open !== null) panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [open]);

  // Each node's height, measured as drawn, then the layout from them; laid out again whenever a height or the flows change.
  const map = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<string>('');
  const [laid, setLaid] = useState<Laid | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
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

  // Each stage's band: from the top of its first node to the bottom of its last.
  const bands = laid === null ? [] : view.groups.flatMap((g) => {
    const ys = linked.filter((w) => w.phase === g.phase).flatMap((w) => { const n = laid.nodes.get(w.name); return n === undefined ? [] : [{ top: n.y, bottom: n.y + n.h }]; });
    return ys.length === 0 ? [] : [{ phase: g.phase, top: Math.min(...ys.map((y) => y.top)) - 24, bottom: Math.max(...ys.map((y) => y.bottom)) + 14 }];
  });
  const unlinked = view.groups.map((g) => ({ phase: g.phase, workflows: g.workflows.filter((w) => !linkedNames.has(w.name)) })).filter((g) => g.workflows.length > 0);

  return (
    <div className="wp-dag-wrap">
      <p className="wp-line wp-mut">
        Each box is one workflow; open one for its steps. Arrows point the way work goes, down the page: a solid arrow feeds the next
        workflow&apos;s tasks; dashed, &ldquo;sends back&rdquo;, returns work to an earlier one. Each stage is a band, named on the left.
      </p>
      {failed === null ? null : <p className="wp-line wp-bad">The map could not be laid out: {failed}</p>}
      <div className="wp-dag-scroll">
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
                    <div className="wp-band-name">{phaseLabel(b.phase)}<span className="wp-mut"> · {phaseLine(b.phase)}</span></div>
                  </foreignObject>
                </g>
              ))}
              {laid.edges.map(({ flow, points }) => (
                <polyline key={`${flow.from}>${flow.to}`} points={points.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="var(--wp-edge)"
                  strokeWidth={flow.kind === 'feeds' ? 1.8 : 1.5} strokeDasharray={DASH[flow.kind]} markerEnd="url(#wp-arrow)" />
              ))}
              {laid.edges.map(({ flow, label }) => (label === null ? null : (
                <g key={`label:${flow.from}>${flow.to}`}>
                  <rect x={label.x} y={label.y} width={label.w} height={LABEL_HEIGHT} rx={3} fill="var(--wp-bg)" stroke="var(--wp-edge)" strokeWidth="0.7" />
                  <text x={label.x + 5} y={label.y + 11} fontSize="10.5" fill="var(--wp-fg)">{flowLabel(flow)}{flow.why === null ? null : <title>{flow.why}</title>}</text>
                </g>
              )))}
            </svg>
          )}
          {linked.map((w) => {
            const at = laid?.nodes.get(w.name);
            return (
              <Node key={w.name} w={w} flows={view.flows} open={open === w.name} setOpen={setOpen(w.name)} nodeStatus={nodeStatus} nodeHref={nodeHref}
                style={at === undefined ? { position: 'absolute', left: 0, top: 0, visibility: 'hidden' } : { position: 'absolute', left: at.x, top: at.y }} />
            );
          })}
        </div>
      </div>
      {openWorkflow === null || !linkedNames.has(openWorkflow.name) ? null : <div ref={panel} className="wp-node-detail">{detail(openWorkflow)}</div>}
      {unlinked.map((g) => (
        <section key={g.phase} className="wp-stage">
          <h2 className="wp-h2">{phaseLabel(g.phase)}: workflows no work flows to or from<span className="wp-mut"> · {phaseLine(g.phase)}</span></h2>
          <div className="wp-nodes">
            {g.workflows.map((w) => <Node key={w.name} w={w} flows={view.flows} open={open === w.name} setOpen={setOpen(w.name)} nodeStatus={nodeStatus} nodeHref={nodeHref} />)}
          </div>
          {openWorkflow !== null && openWorkflow.phase === g.phase && !linkedNames.has(openWorkflow.name) ? <div ref={panel} className="wp-node-detail">{detail(openWorkflow)}</div> : null}
        </section>
      ))}
    </div>
  );
}
