/**
 * A WORKFLOW'S TASKS OVER TIME, AS SHARES OF ITS TOTAL: one row per workflow, one line per status, each point that status's
 * tasks over every task the workflow had at that moment. Alex, 2026-11-19: "this should really be a table where row is
 * workflow step and column is status. the y axis should always be a percent of the total tasks assigned to the workflow",
 * and of a line's label: "the line label gets the numerator and denominator with percent in parens".
 *
 * Read from the view's history of counts (a row where a count moved, `queue-counts.ts`) and each queue's count now. Pure,
 * with no React and no JSX, so a test reads it without a page.
 */
import type { QueueCount } from '../storage/task-store';

/** One status of one workflow at one moment: its tasks, and every task the workflow had then. */
export interface QueuePoint {
  /** Unix seconds. */
  readonly at: number;
  readonly tasks: number;
  readonly total: number;
}

/** A line: one status of one workflow over time, its last point the count now. */
export interface QueueLine {
  readonly key: string;
  readonly workflow: string;
  readonly status: string;
  readonly points: ReadonlyArray<QueuePoint>;
  readonly now: QueuePoint;
}

/** A row of the table: a workflow, its total now, and its line for each status, in the platform's order of statuses. */
export interface QueueRow {
  readonly workflow: string;
  readonly total: number;
  readonly lines: ReadonlyArray<QueueLine>;
}

/** A point's share of its workflow's tasks, 0 to 100; 0 for a workflow with no task. */
export const percentOf = (p: Pick<QueuePoint, 'tasks' | 'total'>): number => (p.total === 0 ? 0 : (100 * p.tasks) / p.total);

/** A share as a label writes it: a whole percent, and "under 1%" for a share that is not zero and rounds to it. */
export const percentText = (p: Pick<QueuePoint, 'tasks' | 'total'>): string => {
  const percent = percentOf(p);
  return percent > 0 && percent < 0.5 ? 'under 1%' : `${Math.round(percent)}%`;
};

const written = (n: number): string => n.toLocaleString('en-US');

/** A line's label: its status's tasks over its workflow's total, then the percent: `Decompile done 2,510 / 7,273 (35%)`. */
export const lineLabel = (line: Pick<QueueLine, 'workflow' | 'status'>, at: Pick<QueuePoint, 'tasks' | 'total'>): string =>
  `${line.workflow} ${line.status} ${written(at.tasks)} / ${written(at.total)} (${percentText(at)})`;

const keyOf = (workflow: string, status: string) => `${workflow} · ${status}`;

/**
 * Each workflow's row. A point is made at each moment a count of the workflow was recorded, from the first at which every
 * status the history holds has a count: before it the total would leave tasks out.
 */
export const queueRows = (input: {
  /** Each with its tasks by status now, in the platform's order of statuses; none for a workflow with no tasks. */
  readonly workflows: ReadonlyArray<{ readonly name: string; readonly queue: Readonly<Record<string, number>> | null }>;
  /** Oldest first. */
  readonly history: ReadonlyArray<QueueCount>;
  /** When the counts now were read, unix seconds. */
  readonly at: number;
}): ReadonlyArray<QueueRow> => input.workflows.flatMap((w) => {
  if (w.queue === null) return [];
  const queue = w.queue;
  const statuses = Object.keys(queue);
  const recorded = input.history.filter((r) => r.workflow === w.name && statuses.includes(r.bucket));
  const firstSeen = new Map<string, number>();
  for (const r of recorded) if (!firstSeen.has(r.bucket)) firstSeen.set(r.bucket, r.at);
  const complete = Math.max(-Infinity, ...firstSeen.values());
  const counts = new Map<string, number>(statuses.map((s) => [s, 0]));
  const moments: Array<{ readonly at: number; readonly counts: ReadonlyMap<string, number>; readonly total: number }> = [];
  recorded.forEach((r, i) => {
    counts.set(r.bucket, r.tasks);
    const last = i === recorded.length - 1 || recorded[i + 1]!.at !== r.at;
    if (last && r.at >= complete) moments.push({ at: r.at, counts: new Map(counts), total: [...counts.values()].reduce((a, b) => a + b, 0) });
  });
  const total = statuses.reduce((sum, s) => sum + queue[s]!, 0);
  return [{
    workflow: w.name, total,
    lines: statuses.map((status) => {
      const now = { at: input.at, tasks: queue[status]!, total };
      return { key: keyOf(w.name, status), workflow: w.name, status, now, points: [...moments.map((m) => ({ at: m.at, tasks: m.counts.get(status)!, total: m.total })), now] };
    }),
  }];
});
