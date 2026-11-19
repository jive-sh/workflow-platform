'use client';

/**
 * ONE WORKFLOW'S DECLARED STEP GRAPH, DRAWN SMALL: its steps one under another in the order a run takes them, a step that
 * does not run deterministically marked with how it runs, in words, a sub-workflow step a link to its workflow's own level, and every edge an arrow with a number. The numbers' list below says each edge's condition and
 * how many runs took it in the window. An edge to the next row goes straight down; any other runs in a lane of its own on
 * the right, so it crosses no step.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { A_STEP_FAILS, RUN_ENDS, RUN_STARTS } from '../graph';
import type { WorkflowGraph } from '../views/step-graph';

/**
 * Each step's row, in the order the workflow declares its steps, which is the order a run takes them: the run's start (and
 * "a step fails", where an edge leaves it) first, then each step on a row of its own, then the run's end. Pure.
 */
export const stepRows = (graph: WorkflowGraph): ReadonlyArray<ReadonlyArray<string>> => [
  [RUN_STARTS, ...(graph.edges.some((e) => e.from === A_STEP_FAILS) ? [A_STEP_FAILS] : [])],
  ...graph.steps.map((s) => [s.name]),
  [RUN_ENDS],
];

export function StepGraph({ graph, hrefOfWorkflow }: { readonly graph: WorkflowGraph; readonly hrefOfWorkflow?: (workflow: string) => string }) {
  const box = useRef<HTMLDivElement>(null);
  const [paths, setPaths] = useState<ReadonlyArray<{ readonly key: string; readonly n: number; readonly d: string; readonly at: { readonly x: number; readonly y: number } }>>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const rows = stepRows(graph);
  const declared = new Map(graph.steps.map((s) => [s.name, s]));
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    const draw = () => {
      const at = el.getBoundingClientRect();
      const rect = (name: string) => el.querySelector(`[data-step="${CSS.escape(name)}"]`)?.getBoundingClientRect() ?? null;
      const right = Math.max(0, ...[...el.querySelectorAll('[data-step]')].map((s) => s.getBoundingClientRect().right - at.left));
      let lanes = 0;
      setSize({ w: el.scrollWidth, h: el.scrollHeight });
      setPaths(graph.edges.flatMap((e, i) => {
        const a = rect(e.from), b = rect(e.to);
        if (a === null || b === null) return [];
        const ax = a.left + a.width / 2 - at.left, bx = b.left + b.width / 2 - at.left;
        const nextRow = b.top >= a.bottom - 1 && b.top - a.bottom < 40;
        if (nextRow) {
          const y1 = a.bottom - at.top, y2 = b.top - at.top;
          return [{ key: `${e.from}>${e.to}`, n: i + 1, d: `M${ax},${y1} C${ax},${(y1 + y2) / 2} ${bx},${(y1 + y2) / 2} ${bx},${y2 - 5}`, at: { x: (ax + bx) / 2, y: (y1 + y2) / 2 } }];
        }
        // Back up, along its own row, or past a row: in a lane on the right.
        const lane = right + 12 + 10 * lanes++;
        const ay = a.top + a.height / 2 - at.top, by = b.top + b.height / 2 - at.top;
        return [{ key: `${e.from}>${e.to}`, n: i + 1, d: `M${a.right - at.left},${ay} H${lane} V${by} H${b.right - at.left + 5}`, at: { x: lane, y: (ay + by) / 2 } }];
      }));
    };
    draw();
    const watch = new ResizeObserver(draw);
    watch.observe(el);
    return () => watch.disconnect();
  }, [graph]);

  if (!graph.declared) return <p className="wp-line wp-bad">No step graph declared yet.</p>;
  return (
    <div className="wp-steps">
      <div ref={box} className="wp-steps-box">
        <svg className="wp-steps-edges" width={size.w} height={size.h} aria-hidden="true">
          <defs>
            <marker id="wp-step-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 z" fill="var(--wp-edge)" />
            </marker>
          </defs>
          {paths.map((p) => <path key={p.key} d={p.d} fill="none" stroke="var(--wp-edge)" strokeWidth="1.1" markerEnd="url(#wp-step-arrow)" />)}
          {paths.map((p) => (
            <g key={`n:${p.key}`}>
              <circle cx={p.at.x} cy={p.at.y} r="7" fill="var(--wp-bg)" stroke="var(--wp-edge)" strokeWidth="0.8" />
              <text x={p.at.x} y={p.at.y + 3} fontSize="8.5" textAnchor="middle" fill="var(--wp-fg)">{p.n}</text>
            </g>
          ))}
        </svg>
        {rows.map((row) => (
          <div key={row.join('|')} className="wp-steps-row">
            {row.map((name) => {
              const step = declared.get(name);
              const className = name === RUN_STARTS || name === RUN_ENDS || name === A_STEP_FAILS ? 'wp-step wp-step-end' : 'wp-step';
              const title = step?.description ?? name;
              // A sub-workflow step opens its workflow's own level, as its row in the list of steps does.
              if (step !== undefined && step.workflow !== null && hrefOfWorkflow !== undefined) {
                return <a key={name} data-step={name} className={`${className} wp-step-link`} href={hrefOfWorkflow(step.workflow)} title={title}>{name}<em> · sub-workflow, open ›</em></a>;
              }
              return (
                <span key={name} data-step={name} className={className} title={title}>
                  {name}{step === undefined || step.runs === null || step.runs === 'deterministic' ? null : <em> · {step.runs}</em>}
                </span>
              );
            })}
          </div>
        ))}
      </div>
      <ol className="wp-steps-when">
        {graph.edges.map((e) => (
          <li key={`${e.from}>${e.to}`}>{e.from} → {e.to}: {e.when}{e.runs === 0 ? '' : ` (${e.runs.toLocaleString('en-US')} run${e.runs === 1 ? '' : 's'})`}</li>
        ))}
      </ol>
      {graph.undeclared.length === 0 ? null : (
        <p className="wp-line wp-bad">Taken but not declared: {graph.undeclared.map((e) => `${e.from} → ${e.to} (${e.runs})`).join('; ')}</p>
      )}
    </div>
  );
}
