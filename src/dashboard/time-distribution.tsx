'use client';

/**
 * ONE STEP'S TIME DISTRIBUTION, AS A CONTINUOUS BAR GRAPH (`step-times.ts`). Alex, 2026-11-21: "one point is (time taken,
 * number of tasks with that time taken). a distribution is a continuous bar graph"; the axis "linear".
 *
 * x is time taken, linear from 0 to the slowest task's time; y is how many tasks took that time. One bar per pixel column of
 * the chart, edge to edge: the finest the screen can show, so nothing visible is lost; no smoothing and no fitted curve. n,
 * the median and the 90th percentile are said in words, computed from every value, and the median and the 90th percentile
 * are marked on the x axis by shapes the words name (▲ and ◆), never by colour.
 */
import { duration } from '../views/format';

/** The chart's width in px: a step box's inner width (`dashboard.css` `.wp-node`), one bar per pixel column of it. */
export const CHART_WIDTH = 230;
const BARS_HEIGHT = 44;

/** A time in words, to a tenth of a second under 10 s: "0.4 s", "42 s", "3 min 5 s". */
export const timeWords = (seconds: number): string => (seconds < 10 ? `${(Math.round(seconds * 10) / 10).toFixed(1)} s` : duration(seconds));

/** The value at fraction `q` of sorted `values` (the nearest rank: no value is invented between two). Pure. */
export const quantile = (sorted: ReadonlyArray<number>, q: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;

/**
 * THE BARS: how many values fall in each of `columns` equal slices of 0 to the largest value, the slowest in the last. Every
 * value is counted in exactly one. Pure.
 */
export const barCounts = (values: ReadonlyArray<number>, columns: number): ReadonlyArray<number> => {
  const counts = new Array<number>(columns).fill(0);
  const slowest = values.reduce((m, v) => Math.max(m, v), 0);
  for (const v of values) counts[slowest === 0 ? 0 : Math.min(columns - 1, Math.floor((v / slowest) * columns))]! += 1;
  return counts;
};

export function TimeDistribution({ values }: { readonly values: ReadonlyArray<number> }) {
  const sorted = [...values].sort((a, b) => a - b);
  const slowest = sorted[sorted.length - 1] ?? 0;
  const counts = barCounts(sorted, CHART_WIDTH);
  const most = Math.max(1, ...counts);
  const median = quantile(sorted, 0.5);
  const p90 = quantile(sorted, 0.9);
  const x = (v: number) => (slowest === 0 ? 0 : Math.min(CHART_WIDTH - 1, Math.floor((v / slowest) * CHART_WIDTH)) + 0.5);
  const said = `${sorted.length.toLocaleString('en-US')} tasks, median ${timeWords(median)}, 90th percentile ${timeWords(p90)}, slowest ${timeWords(slowest)}`;
  return (
    <figure className="wp-times" aria-label={`Time taken: ${said}`}>
      <p className="wp-times-words">n {sorted.length.toLocaleString('en-US')} · ▲ median {timeWords(median)}</p>
      <p className="wp-times-words">◆ p90 {timeWords(p90)}</p>
      <svg width={CHART_WIDTH} height={BARS_HEIGHT + 26} role="img" aria-hidden="true">
        {counts.map((n, i) => (n === 0 ? null : <rect key={i} x={i} y={BARS_HEIGHT - (n / most) * BARS_HEIGHT} width={1} height={(n / most) * BARS_HEIGHT} fill="var(--wp-fg)" />))}
        <line x1={0} x2={CHART_WIDTH} y1={BARS_HEIGHT + 0.5} y2={BARS_HEIGHT + 0.5} stroke="var(--wp-dim)" strokeWidth="1" />
        <path d={`M${x(median)},${BARS_HEIGHT + 2} l4,7 h-8 z`} fill="var(--wp-fg)" />
        <path d={`M${x(p90)},${BARS_HEIGHT + 2} l4,4 l-4,4 l-4,-4 z`} fill="none" stroke="var(--wp-fg)" strokeWidth="1.2" />
        <text x={0} y={BARS_HEIGHT + 22} fontSize="9.5" fill="var(--wp-dim)">0</text>
        <text x={CHART_WIDTH / 2} y={BARS_HEIGHT + 22} fontSize="9.5" fill="var(--wp-dim)" textAnchor="middle">{timeWords(slowest / 2)}</text>
        <text x={CHART_WIDTH} y={BARS_HEIGHT + 22} fontSize="9.5" fill="var(--wp-dim)" textAnchor="end">{timeWords(slowest)}</text>
      </svg>
      <figcaption className="wp-times-axis">across: time taken · up: tasks</figcaption>
    </figure>
  );
}
