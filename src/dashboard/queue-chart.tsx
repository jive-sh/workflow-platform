'use client';

/**
 * TASKS OVER TIME, small: one status of one workflow as a thin line, always as a percent of that workflow's tasks
 * (`queue-lines.ts`). Each line carries a number at its end and in the key under the chart, where its label reads its
 * tasks over its workflow's total with the percent, so no line is told apart by colour alone. Which lines show is the
 * reader's choice, made in a table (a row per workflow, a column per status) and kept in this browser for each level of
 * the drill-down.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkflowsView, WorkflowView } from '../views/workflows-view';
import { localTime } from '../views/format';
import { lineLabel, percentOf, queueRows } from './queue-lines';

const STORED_CHOICE = 'workflow-platform.queue-chart.lines';
/** Lines shown before the reader chooses: the rows that finished most. */
const SHOWN_AT_FIRST = 3;
const DASHES = ['', '5 3', '1.5 2.5', '7 2 1.5 2', '3 3'];
/** The host page's colours, so a line keeps its contrast in a light theme and a dark one alike. */
const SHADES = ['var(--wp-fg)', 'var(--wp-ok)', 'var(--accent, #5aa9e6)', 'var(--near, #dfa33c)', 'var(--wp-dim)'];
/** The status a workflow's finished tasks stand in. */
const DONE = 'done';

const readChoice = (level: string): ReadonlyArray<string> | null => {
  try {
    const stored = window.localStorage.getItem(`${STORED_CHOICE}:${level}`);
    return stored === null ? null : (JSON.parse(stored) as ReadonlyArray<string>);
  } catch {
    return null;
  }
};

export interface QueueChartProps {
  readonly view: Pick<WorkflowsView, 'at' | 'queueHistory'>;
  /** The table's rows: the workflows of the level being looked at, in its order. */
  readonly workflows: ReadonlyArray<WorkflowView>;
  /** The level, for the reader's choice of lines there. */
  readonly level: string;
  /** What the first column holds: a step of the level, or the workflow itself. */
  readonly rowWord: string;
}

export function QueueChart({ view, workflows, level, rowWord }: QueueChartProps) {
  const rows = queueRows({ workflows, history: view.queueHistory, at: view.at });
  const all = rows.flatMap((r) => r.lines);
  const [chosen, setChosen] = useState<ReadonlyArray<string> | null>(null);
  useEffect(() => setChosen(readChoice(level)), [level]);
  const shownAtFirst = all.filter((l) => l.status === DONE && l.now.tasks > 0).sort((a, b) => b.now.tasks - a.now.tasks).slice(0, SHOWN_AT_FIRST).map((l) => l.key);
  const shownKeys = chosen ?? shownAtFirst;
  const shown = all.filter((l) => shownKeys.includes(l.key));
  const choose = (key: string, on: boolean) => {
    const next = on ? [...shownKeys, key] : shownKeys.filter((k) => k !== key);
    setChosen(next);
    try { window.localStorage.setItem(`${STORED_CHOICE}:${level}`, JSON.stringify(next)); } catch { /* A browser that keeps nothing shows the first lines again. */ }
  };

  // Drawn at the width it is given, so its type stays small and sharp on a phone and a desktop alike.
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    const measure = () => setWidth(Math.max(280, el.clientWidth));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  if (rows.length === 0) return <p className="wp-line wp-mut">Neither it nor any workflow under it, at any depth, records tasks.</p>;
  const statuses = rows[0]!.lines.map((l) => l.status);
  const H = 130;
  const P = { t: 8, r: 18, b: 18, l: 40 };
  const from = Math.min(view.at - 3600, ...shown.flatMap((l) => l.points.map((p) => p.at)));
  const X = (t: number) => P.l + ((t - from) / Math.max(1, view.at - from)) * (width - P.l - P.r);
  const Y = (percent: number) => H - P.b - (percent / 100) * (H - P.t - P.b);
  // Each line's number at its end, moved apart so no two overlap.
  const ends = shown.map((l, i) => ({ l, i, y: Y(percentOf(l.now)) })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < ends.length; k += 1) ends[k]!.y = Math.max(ends[k]!.y, ends[k - 1]!.y + 10);
  const recordedSince = view.queueHistory.length === 0 ? null : view.queueHistory[0]!.at;

  return (
    <section className="wp-chart" aria-label="Tasks over time, as a percent of each workflow's tasks">
      <div className="wp-chart-head">
        <span className="wp-mut">{recordedSince === null ? 'recorded from now on, each time a count moves' : `recorded since ${localTime(recordedSince)}`}</span>
      </div>
      <div ref={box} className="wp-chart-box">
        {shown.length === 0 ? <p className="wp-line wp-mut">No line chosen: tick a count in the table below.</p> : (
          <svg width={width} height={H} role="img" aria-label={`Tasks over time, each line a percent of its workflow's tasks: ${shown.map((l) => lineLabel(l, l.now)).join(', ')}`}>
            {[0, 50, 100].map((percent) => (
              <g key={percent}>
                <line x1={P.l} x2={width - P.r} y1={Y(percent)} y2={Y(percent)} stroke="var(--wp-line)" strokeWidth="1" />
                <text x={P.l - 4} y={Y(percent) + 3} textAnchor="end" fontSize="9" fill="var(--wp-dim)">{percent}%</text>
              </g>
            ))}
            <text x={P.l} y={H - 4} fontSize="9" fill="var(--wp-dim)">{localTime(from)}</text>
            <text x={width - P.r} y={H - 4} fontSize="9" fill="var(--wp-dim)" textAnchor="end">now</text>
            {shown.map((l, i) => (
              <path
                key={l.key}
                d={l.points.map((p, k) => (k === 0 ? `M${X(p.at)},${Y(percentOf(p))}` : `H${X(p.at)}V${Y(percentOf(p))}`)).join('')}
                fill="none" stroke={SHADES[i % SHADES.length]} strokeWidth="1.25" strokeDasharray={DASHES[i % DASHES.length]}
              />
            ))}
            {shown.map((l, i) => <circle key={`now:${l.key}`} cx={X(view.at)} cy={Y(percentOf(l.now))} r="2.2" fill={SHADES[i % SHADES.length]} />)}
            {ends.map(({ l, i, y }) => <text key={l.key} x={width - P.r + 5} y={y + 3} fontSize="9.5" fill="var(--wp-fg)">{i + 1}</text>)}
          </svg>
        )}
      </div>
      <p className="wp-chart-axis wp-mut">Each line: one status, as a percent of all the tasks of its workflow.</p>
      {shown.length === 0 ? null : (
        <ol className="wp-chart-key">
          {shown.map((l, i) => (
            <li key={l.key}>
              <svg width="26" height="8" aria-hidden="true"><line x1="0" x2="26" y1="4" y2="4" stroke={SHADES[i % SHADES.length]} strokeWidth="1.5" strokeDasharray={DASHES[i % DASHES.length]} /></svg>
              {lineLabel(l, l.now)}
            </li>
          ))}
        </ol>
      )}
      <details className="wp-chart-choose">
        <summary>choose lines ({shown.length} of {all.length})</summary>
        <div className="wp-tablewrap">
          <table className="wp-choose">
            <thead>
              <tr><th scope="col">{rowWord}</th>{statuses.map((s) => <th key={s} scope="col" className="wp-r">{s}</th>)}<th scope="col" className="wp-r">total</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.workflow}>
                  <th scope="row">{r.workflow}</th>
                  {r.lines.map((l) => (
                    <td key={l.key} className="wp-r">
                      <label>
                        <input type="checkbox" aria-label={`Show ${l.workflow} ${l.status}`} checked={shownKeys.includes(l.key)} onChange={(e) => choose(l.key, e.target.checked)} />
                        {l.now.tasks.toLocaleString('en-US')}
                      </label>
                    </td>
                  ))}
                  <td className="wp-r">{r.total.toLocaleString('en-US')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
