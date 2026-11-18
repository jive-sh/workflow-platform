/**
 * A QUEUE'S TASKS AS A COLUMN ADDITION: one addend per task category, in the order the platform defines them, a zero as
 * much as any other count, and their total. Alex, 2026-11-18: "the different task categories shown as a math equation so
 * it's easier to read like a stacked addition table with the total at the bottom".
 *
 * The total is the addends added up here, never a count read apart from them, so the two cannot disagree. The categories
 * and their order are the queue's own keys: the view gives every queue all of the platform's categories, in its order
 * (`views/workflows-view.ts` `queuesNow`). Pure, with no React and no JSX, so a test reads it without a page.
 */
export interface QueueSum {
  readonly addends: ReadonlyArray<{ readonly category: string; readonly tasks: number; readonly text: string }>;
  readonly total: number;
  readonly totalText: string;
}

/** A count as the table writes it: thousands separated, as every figure on the page is. */
const written = (tasks: number): string => tasks.toLocaleString('en-US');

export const queueSum = (queue: Readonly<Record<string, number>>): QueueSum => {
  const addends = Object.entries(queue).map(([category, tasks]) => ({ category, tasks, text: written(tasks) }));
  const total = addends.reduce((sum, a) => sum + a.tasks, 0);
  return { addends, total, totalText: written(total) };
};
