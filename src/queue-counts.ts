/**
 * EACH QUEUE'S COUNTS, RECORDED WHEN ITS QUEUE MAY HAVE CHANGED (`queue_counts`), so a page reads the newest row and never
 * counts. A workflow's tasks by bucket are worked out from every task's notes (`tasks.ts` `summarize`): 0.7 s for a
 * project's 20,000 tasks on a busy machine, too long for a page load, and until 2026-11-17 a job did it every 5 minutes for
 * a stored page. Here it is done once per change, in the one process that runs the project's workflows, which is also the
 * one that has read each task's inputs as its Pick reads them, so the page and the Pick put a task in the same bucket.
 *
 * WHAT COUNTS AS A CHANGE: every wake of a workflow's Picks (`pick-wakes.ts`: a note on one of its tasks, an item new to
 * its list, one of its runs ending, a limit set), and a Pick claiming an item (`changed`). Every change within
 * `COUNT_AFTER_MS` of the first is one count, taken at its end, so 25 short runs ending a minute cost 12 counts and each
 * change shows within 5 seconds. A row is written only where a count moved.
 */
import { Effect } from 'effect';
import type { PickWakes } from './pick-wakes';
import type { StorageError } from './storage/storage-error';
import type { TaskStore } from './storage/task-store';
import { bucketCounts, type Tasks } from './tasks';

/** How long after a queue's first change it is counted: every change in that time is in the one count. */
export const COUNT_AFTER_MS = 5_000;

export const makeQueueCounts = <R>(deps: {
  readonly store: Pick<TaskStore, 'recordQueueCounts'>;
  readonly tasks: Pick<Tasks, 'taskSummaries'>;
  readonly wakes: Pick<PickWakes, 'onWake'>;
  /** The workflows that have a queue, now. */
  readonly withQueues: () => ReadonlyArray<string>;
  /** Reads a workflow's tasks' inputs where it declares them (`steps.ts` `readTaskInputs`), as its Pick does before it reads its queue. */
  readonly readTaskInputs: (workflow: string) => Effect.Effect<unknown, unknown, R>;
  /** `COUNT_AFTER_MS` where absent; a test names a shorter one. */
  readonly countAfterMs?: number;
}) => {
  /** Counts one workflow's queue now and records it. Its inputs unread, it is counted with those last read, and that is said. */
  const count = (workflow: string): Effect.Effect<void, StorageError, R> => Effect.gen(function* () {
    yield* Effect.catch(deps.readTaskInputs(workflow), (e) => Effect.logError(`[queue counts] ${workflow}: its tasks' inputs could not be read, so it is counted with those last read: ${String(e)}`));
    const counts = bucketCounts(yield* deps.tasks.taskSummaries({ workflow }));
    yield* deps.store.recordQueueCounts({ at: Date.now() / 1000, counts: Object.entries(counts).map(([bucket, tasks]) => ({ workflow, bucket, tasks })) });
  });

  let countSoon: (workflow: string) => void = () => undefined;

  /**
   * Starts recording: for the one process that runs the project's workflows, which gives `run`, how it runs an effect of
   * theirs. Every queue is counted once at the start, then each on its changes.
   */
  const record = (run: (count: Effect.Effect<void, StorageError, R>) => Promise<void>): void => {
    const due = new Set<string>();
    countSoon = (workflow) => {
      if (due.has(workflow) || !deps.withQueues().includes(workflow)) return;
      due.add(workflow);
      setTimeout(() => {
        due.delete(workflow);
        void run(count(workflow)).catch((e: unknown) => console.error(`[queue counts] ${workflow}: not counted: ${e instanceof Error ? e.message : String(e)}`));
      }, deps.countAfterMs ?? COUNT_AFTER_MS).unref?.();
    };
    deps.wakes.onWake((wake) => { for (const workflow of wake.workflow === null ? deps.withQueues() : [wake.workflow]) countSoon(workflow); });
    for (const workflow of deps.withQueues()) countSoon(workflow);
  };

  return { count, record, changed: (workflow: string): void => countSoon(workflow) };
};
