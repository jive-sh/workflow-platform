'use client';

/**
 * A WORKFLOW'S TASKS AS A BAR, with the addition under it (`queue-table.ts`): queued + in progress + blocked + done, a
 * rule, the total. The bar's segments differ in lightness, and every count is also in words.
 */
import type { WorkflowView } from '../views/workflows-view';
import { addendLabel, queueSum } from './queue-table';

export function QueueBar({ queue, queuedNeedingAnAgent }: { readonly queue: NonNullable<WorkflowView['queue']>; readonly queuedNeedingAnAgent: WorkflowView['queuedNeedingAnAgent'] }) {
  const sum = queueSum(queue, queuedNeedingAnAgent);
  const segments = [
    { n: queue.done, cls: 'wp-seg-done' },
    { n: queue['in progress'], cls: 'wp-seg-running' },
    { n: queue.queued, cls: 'wp-seg-queued' },
    { n: queue.blocked, cls: 'wp-seg-rest' },
  ];
  return (
    <div className="wp-queue">
      <div className="wp-bar" role="img" aria-label={sum.addends.map((a) => `${a.text} ${addendLabel(a)}`).join(', ')}>
        {segments.map((s) => (s.n === 0 ? null : <span key={s.cls} className={s.cls} style={{ width: `${(100 * s.n) / Math.max(1, sum.total)}%` }} />))}
      </div>
      <table className="wp-sum">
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
            <td className="wp-sum-label">total</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
