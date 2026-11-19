'use client';

/**
 * A QUEUE'S PROGRESS AS A BAR, with its tasks as a column addition under it (`queue-table.ts`): every category, one plus
 * sign beside the last, a rule, the total. The bar's segments differ in lightness, and every count is also in words.
 */
import type { WorkflowView } from '../views/workflows-view';
import { queueSum } from './queue-table';

export function QueueBar({ queue }: { readonly queue: NonNullable<WorkflowView['queue']> }) {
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
