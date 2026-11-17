'use client';

/**
 * EACH QUEUE OVER TIME, small: the tasks of a workflow in one bucket (queued, done, …) as a thin line, every line named in
 * words at its end and in the key, and told apart by its dash as well as its shade, never by colour alone. Which lines show
 * is the reader's choice, kept in this browser. Reads only the platform's view: its `queueHistory`, a row where a count moved,
 * and each workflow's queue now.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { QueueCount } from '../src/storage/task-store';
import type { WorkflowsView } from '../src/views/workflows-view';
import { localTime } from '../src/views/format';

/** A line: one workflow's tasks in one bucket. */
interface Series {
  readonly key: string;
  readonly workflow: string;
  readonly bucket: string;
  readonly points: ReadonlyArray<{ readonly at: number; readonly tasks: number }>;
  readonly now: number;
}

const STORED_CHOICE = 'workflow-platform.queue-chart.lines';
/** Lines shown before the reader chooses: the queues that finished most. */
const SHOWN_AT_FIRST = 3;
const DASHES = ['', '5 3', '1.5 2.5', '7 2 1.5 2', '3 3'];
/** The host page's colours, so a line keeps its contrast in a light theme and a dark one alike. */
const SHADES = ['var(--wp-fg)', 'var(--wp-ok)', 'var(--accent, #5aa9e6)', 'var(--near, #dfa33c)', 'var(--wp-dim)'];

const keyOf = (workflow: string, bucket: string) => `${workflow} · ${bucket}`;

/** Every queue and bucket as a line: its recorded changes, then its count now. Pure. */
export const queueSeries = (view: WorkflowsView): ReadonlyArray<Series> =>
  view.groups.flatMap((g) => g.workflows).flatMap((w) => (w.queue === null ? [] : Object.entries(w.queue).map(([bucket, now]) => ({
    key: keyOf(w.name, bucket), workflow: w.name, bucket, now,
    points: [...view.queueHistory.filter((r: QueueCount) => r.workflow === w.name && r.bucket === bucket).map((r) => ({ at: r.at, tasks: r.tasks })), { at: view.at, tasks: now }],
  }))));

const readChoice = (): ReadonlyArray<string> | null => {
  try {
    const stored = window.localStorage.getItem(STORED_CHOICE);
    return stored === null ? null : (JSON.parse(stored) as ReadonlyArray<string>);
  } catch {
    return null;
  }
};

export function QueueChart({ view }: { readonly view: WorkflowsView }) {
  const all = queueSeries(view);
  const [chosen, setChosen] = useState<ReadonlyArray<string> | null>(null);
  useEffect(() => setChosen(readChoice()), []);
  const shownAtFirst = [...all].filter((s) => s.bucket === 'done' && s.now > 0).sort((a, b) => b.now - a.now).slice(0, SHOWN_AT_FIRST).map((s) => s.key);
  const shownKeys = chosen ?? shownAtFirst;
  const shown = all.filter((s) => shownKeys.includes(s.key));
  const choose = (key: string, on: boolean) => {
    const next = on ? [...shownKeys, key] : shownKeys.filter((k) => k !== key);
    setChosen(next);
    try { window.localStorage.setItem(STORED_CHOICE, JSON.stringify(next)); } catch { /* A browser that keeps nothing shows the first lines again. */ }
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

  const H = 120;
  const P = { t: 8, r: 200, b: 18, l: 40 };
  const from = Math.min(view.at - 3600, ...shown.flatMap((s) => s.points.map((p) => p.at)));
  const max = Math.max(1, ...shown.flatMap((s) => s.points.map((p) => p.tasks)));
  const X = (t: number) => P.l + ((t - from) / Math.max(1, view.at - from)) * (width - P.l - P.r);
  const Y = (v: number) => H - P.b - (v / max) * (H - P.t - P.b);
  // Each line's name at its end, moved apart so no two overlap.
  const ends = shown.map((s, i) => ({ s, i, y: Y(s.now) })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < ends.length; k += 1) ends[k]!.y = Math.max(ends[k]!.y, ends[k - 1]!.y + 11);
  const recordedSince = view.queueHistory.length === 0 ? null : view.queueHistory[0]!.at;

  return (
    <section className="wp-chart" aria-label="Each queue over time">
      <div className="wp-chart-head">
        <span>Queues over time</span>
        <span className="wp-mut">{recordedSince === null ? 'recorded from now on, each time the figures are built' : `recorded since ${localTime(recordedSince)}`}</span>
        <details className="wp-chart-choose">
          <summary>choose lines ({shown.length} of {all.length})</summary>
          <div className="wp-chart-options">
            {[...new Set(all.map((s) => s.workflow))].map((workflow) => (
              <div key={workflow}>
                <span>{workflow}</span>
                {all.filter((s) => s.workflow === workflow).map((s) => (
                  <label key={s.key}>
                    <input type="checkbox" checked={shownKeys.includes(s.key)} onChange={(e) => choose(s.key, e.target.checked)} />
                    {s.bucket} {s.now.toLocaleString('en-US')}
                  </label>
                ))}
              </div>
            ))}
          </div>
        </details>
      </div>
      <div ref={box} className="wp-chart-box">
        {shown.length === 0 ? <p className="wp-line wp-mut">No line chosen: choose one above.</p> : (
          <svg width={width} height={H} role="img" aria-label={`Queues over time: ${shown.map((s) => `${s.key} ${s.now}`).join(', ')}`}>
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line x1={P.l} x2={width - P.r} y1={Y(max * f)} y2={Y(max * f)} stroke="var(--wp-line)" strokeWidth="1" />
                <text x={P.l - 4} y={Y(max * f) + 3} textAnchor="end" fontSize="9" fill="var(--wp-dim)">{Math.round(max * f).toLocaleString('en-US')}</text>
              </g>
            ))}
            <text x={P.l} y={H - 4} fontSize="9" fill="var(--wp-dim)">{localTime(from)}</text>
            <text x={width - P.r} y={H - 4} fontSize="9" fill="var(--wp-dim)" textAnchor="end">now</text>
            {shown.map((s, i) => (
              <path
                key={s.key}
                d={s.points.map((p, k) => (k === 0 ? `M${X(p.at)},${Y(p.tasks)}` : `H${X(p.at)}V${Y(p.tasks)}`)).join('')}
                fill="none" stroke={SHADES[i % SHADES.length]} strokeWidth="1.25" strokeDasharray={DASHES[i % DASHES.length]}
              />
            ))}
            {shown.map((s, i) => <circle key={`now:${s.key}`} cx={X(view.at)} cy={Y(s.now)} r="2.2" fill={SHADES[i % SHADES.length]} />)}
            {ends.map(({ s, i, y }) => (
              <g key={s.key}>
                <line x1={width - P.r + 4} x2={width - P.r + 18} y1={y} y2={y} stroke={SHADES[i % SHADES.length]} strokeWidth="1.25" strokeDasharray={DASHES[i % DASHES.length]} />
                <text x={width - P.r + 22} y={y + 3} fontSize="9.5" fill="var(--wp-fg)">{s.workflow} {s.bucket} {s.now.toLocaleString('en-US')}</text>
              </g>
            ))}
          </svg>
        )}
      </div>
    </section>
  );
}
