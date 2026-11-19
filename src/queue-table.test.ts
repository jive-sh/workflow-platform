/**
 * A QUEUE'S TASKS AS A COLUMN ADDITION (`dashboard/queue-table.ts`): every category the platform defines is an addend, in
 * its order, a zero as much as any other, and the total is their sum.
 */
import { expect, test } from 'bun:test';
import { queueSum } from './dashboard/queue-table';
import { TASK_STATUSES, type TaskStatus } from './tasks';
import { queuesNow } from './views/workflows-view';

test('the total is the addends added up, for any counts', () => {
  // Counts from a fixed sequence, so a failure names the same queue each time.
  let seed = 20261118;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let i = 0; i < 500; i += 1) {
    const queue = Object.fromEntries(TASK_STATUSES.map((b) => [b, next() % (i % 7 === 0 ? 3 : 2_000_000)])) as Record<TaskStatus, number>;
    const sum = queueSum(queue);
    expect(sum.total).toBe(TASK_STATUSES.reduce((n, b) => n + queue[b], 0));
    expect(sum.addends.map((a) => a.tasks)).toEqual(TASK_STATUSES.map((b) => queue[b]));
    expect(sum.totalText).toBe(sum.total.toLocaleString('en-US'));
  }
});

test('every category is a row, in the platform\'s order, a zero written as 0, and thousands separated', () => {
  const sum = queueSum({ queued: 4803, 'in progress': 2, blocked: 65, done: 2402 });
  expect(sum.addends.map((a) => `${a.text} ${a.category}`)).toEqual(['4,803 queued', '2 in progress', '65 blocked', '2,402 done']);
  expect(sum.totalText).toBe('7,272');
});

test('a queue as the view gives it has all of the categories, so one counted in a single category still shows the rest as 0', () => {
  // What a page reads for a workflow whose only recorded count is its done tasks (`queuesNow`).
  const queue = queuesNow([{ at: 10, workflow: 'A', bucket: 'done', tasks: 12 }]).get('A')!;
  const sum = queueSum(queue);
  expect(sum.addends.map((a) => a.category)).toEqual([...TASK_STATUSES]);
  expect(sum.addends.map((a) => a.text)).toEqual(['0', '0', '0', '12']);
  expect(sum.totalText).toBe('12');
});
