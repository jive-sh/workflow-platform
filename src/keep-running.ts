/**
 * EACH WORKFLOW KEEPS THE RUNS GOING THAT ITS BUDGET SAYS, AND NOTHING ELSE DECIDES IT.
 *
 * Alex, 2026-11-06: "We simply have desire concurrent run rate per phase", then "move the concurrent run controls on the
 * workflow level rather than on the phase level, then you can eliminate any logic that goes into decideing which workflows
 * get the available runs". A workflow with an agent step and a list of work (`keptRunningByItsBudget`) is kept running by
 * one trigger, with no code of its own: each turn it starts as many runs as the workflow's run limit keeps (`runsKept`) above
 * the runs going, as soon as a run ends and otherwise on a fallback timer. There is no sharing between workflows, no order,
 * no cap per item and no check of usage: a run with nothing to pick waits for an item (`steps.ts` `untilPicked`), and the
 * stuck bucket and the queue's order keep a run off what it cannot finish. A pause holds one workflow.
 */
import { keptRunningByItsBudget, runsKept, type WorkflowDeclaration } from './steps';
import type { WorkflowLimits } from './storage/budgets';

/** With no run ending to wake it, how often the trigger looks. */
export const KEEP_RUNNING_EVERY_SECONDS = 60;
/** How long one turn of the trigger may take, less than its minute; a turn past it is abandoned and the next one runs. */
export const TURN_LIMIT_MS = 50_000;
/** How long one run's start may take. */
export const START_LIMIT_SECONDS = 20;

/** The workflows this trigger keeps running, each with a budget. Pure. */
export const budgetedWorkflows = <D extends Pick<WorkflowDeclaration<string, unknown>, 'pending' | 'steps'>>(declared: ReadonlyArray<D>): ReadonlyArray<D> =>
  declared.filter(keptRunningByItsBudget);

/**
 * How many runs of one workflow to start now: the runs its budget keeps above the runs going, and none while it is paused.
 * THE BUDGET LIMITS AGENT CALLS, NOT NO-AGENT WORK: a workflow whose Pick takes its queue's head keeps one run at budget 0,
 * waiting at Pick, so new input is tested at once. Pure.
 */
export const runsToStart = (w: { readonly kept: number; readonly running: number; readonly paused: boolean }): number =>
  w.paused ? 0 : Math.max(w.kept - w.running, 0);

/** One turn's plan: for each budgeted workflow, the runs going and how many to start. Pure but for the reads it is given. */
export const planRunStarts = <D extends Pick<WorkflowDeclaration<string, unknown>, 'name' | 'pending' | 'steps' | 'picksQueueHead'>>(input: {
  readonly declared: ReadonlyArray<D>;
  readonly limitsOf: (workflow: string) => WorkflowLimits;
  readonly paused: (workflow: string) => boolean;
  readonly runningRuns: (workflow: string) => number;
}): ReadonlyArray<{ readonly declaration: D; readonly running: number; readonly start: number }> =>
  budgetedWorkflows(input.declared).map((d) => {
    const running = input.runningRuns(d.name);
    return { declaration: d, running, start: runsToStart({ kept: runsKept({ declaration: d, limits: input.limitsOf(d.name) }), running, paused: input.paused(d.name) }) };
  });

/**
 * ONE TURN AT A TIME, AND NO TURN HOLDS THE NEXT UP FOR LONG. A call during a turn shares its result and asks for one more
 * after it. A turn past `limitMs` fails, so nothing it hung on can leave the trigger shut, and `stillCurrent` turns false
 * for it, so if it wakes later it starts nothing on figures that have gone old.
 */
export const oneTurnAtATime = (turn: (stillCurrent: () => boolean) => Promise<void>, limitMs: number): (() => Promise<void>) => {
  let going: Promise<void> | null = null;
  let again = false;
  let current = 0;
  const trigger = (): Promise<void> => {
    if (going !== null) { again = true; return going; }
    current += 1;
    const mine = current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`a turn of the trigger was abandoned after ${limitMs / 1000} s`)), limitMs);
    });
    going = Promise.race([turn(() => current === mine), limit]).finally(() => {
      clearTimeout(timer);
      current += 1;
      going = null;
      if (again) { again = false; void trigger().catch(() => undefined); }
    });
    return going;
  };
  return trigger;
};

/** A run's id: the time it was made, and a random tail so two made in one millisecond differ. */
export const newRunId = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`;
