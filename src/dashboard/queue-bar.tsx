'use client';

/**
 * COUNTS AS A BAR, with the addition under it (`queue-table.ts`): a workflow's tasks (queued + in progress + blocked + done)
 * or a step's calls (in progress + failed + done), a rule, the total. The bar's segments differ in lightness, and every
 * count is also in words.
 */
import { addendLabel, queueSum } from './queue-table';

/** Each count's segment, in the order the bar draws them; a count named nowhere here is drawn last, as the dimmest. */
const SEGMENTS: ReadonlyArray<{ readonly key: string; readonly cls: string }> = [
  { key: 'done', cls: 'wp-seg-done' },
  { key: 'in progress', cls: 'wp-seg-running' },
  { key: 'queued', cls: 'wp-seg-queued' },
  { key: 'blocked', cls: 'wp-seg-rest' },
  { key: 'failed', cls: 'wp-seg-rest' },
];

export function QueueBar({ queue, queuedNeedingAnAgent, counts = 'tasks', totalLabel = 'total' }: {
  /** Counts by category, in the order the addition lists them. */
  readonly queue: Readonly<Record<string, number>>;
  /** How many queued tasks need an agent; none where no task can be marked (`WorkflowView`). */
  readonly queuedNeedingAnAgent: number | null;
  /** What it counts, written on its table (`data-counts`) for whatever reads the page: a workflow's tasks, or a step's calls. */
  readonly counts?: 'tasks' | 'calls';
  /** What the total counts: "total" for tasks, "calls, 24 h" for a step's calls. */
  readonly totalLabel?: string;
}) {
  const sum = queueSum(queue, queuedNeedingAnAgent);
  const segments = [
    ...SEGMENTS.filter((s) => s.key in queue),
    ...Object.keys(queue).filter((k) => !SEGMENTS.some((s) => s.key === k)).map((key) => ({ key, cls: 'wp-seg-rest' })),
  ];
  return (
    <div className="wp-queue">
      <div className="wp-bar" role="img" aria-label={sum.addends.map((a) => `${a.text} ${addendLabel(a)}`).join(', ')}>
        {segments.map((s) => {
          const n = queue[s.key] ?? 0;
          return n === 0 ? null : <span key={s.key} className={s.cls} style={{ width: `${(100 * n) / Math.max(1, sum.total)}%` }} />;
        })}
      </div>
      <table className="wp-sum" data-counts={counts}>
        <tbody>
          {sum.addends.map((a, i) => (
            <tr key={a.category}>
              <td className="wp-sum-plus">{i === sum.addends.length - 1 ? '+' : ''}</td>
              <td className="wp-sum-n">{a.text}</td>
              <td className="wp-sum-label">{addendLabel(a)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="wp-sum-total">
            <td className="wp-sum-plus" />
            <td className="wp-sum-n">{sum.totalText}</td>
            <td className="wp-sum-label">{totalLabel}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
