/**
 * A QUEUE'S TASKS AS A COLUMN ADDITION: one addend per task category, in the order the platform defines them, a zero as
 * much as any other count, and their total. Alex, 2026-11-18: "the different task categories shown as a math equation so
 * it's easier to read like a stacked addition table with the total at the bottom".
 *
 * The total is the addends added up here, never a count read apart from them, so the two cannot disagree. The categories
 * and their order are the queue's own keys: the view gives every queue all of the platform's categories, in its order
 * (`views/workflows-view.ts` `queuesNow`). Pure, with no React and no JSX, so a test reads it without a page.
 *
 * THE QUEUED ROW SAYS HOW MANY OF ITS TASKS NEED AN AGENT, in parentheses: "804 queued (12 need agent)". Alex,
 * 2026-11-20: "there can be in parens the number in the queue marked for needing an agent". Like every figure of the
 * table it is shown at 0 too, for a workflow with an agent step; one with none can mark no task, and shows none.
 */
export interface QueueSum {
  readonly addends: ReadonlyArray<{ readonly category: string; readonly tasks: number; readonly text: string; readonly note: string | null }>;
  readonly total: number;
  readonly totalText: string;
}

/** A count as the table writes it: thousands separated, as every figure on the page is. */
const written = (tasks: number): string => tasks.toLocaleString('en-US');

/** "12 need agent", "1 needs agent": Alex, 2026-11-20: "(12 need agent) is fine. no 'an'". */
const needWords = (tasks: number): string => `${written(tasks)} ${tasks === 1 ? 'needs' : 'need'} agent`;

/** `queuedNeedingAnAgent`: how many queued tasks are marked as needing an agent; none where none can be (`WorkflowView`). */
export const queueSum = (queue: Readonly<Record<string, number>>, queuedNeedingAnAgent: number | null = null): QueueSum => {
  const addends = Object.entries(queue).map(([category, tasks]) => ({
    category, tasks, text: written(tasks),
    note: category === 'queued' && queuedNeedingAnAgent !== null ? needWords(queuedNeedingAnAgent) : null,
  }));
  const total = addends.reduce((sum, a) => sum + a.tasks, 0);
  return { addends, total, totalText: written(total) };
};

/** An addend's label as the table and its one-line form write it: "queued (12 need agent)". */
export const addendLabel = (a: QueueSum['addends'][number]): string => (a.note === null ? a.category : `${a.category} (${a.note})`);
