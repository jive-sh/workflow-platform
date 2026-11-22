/**
 * EACH WORKFLOW KEEPS THE RUNS GOING THAT ITS BUDGET SAYS, AND NOTHING ELSE DECIDES IT.
 *
 * Alex, 2026-11-06: "We simply have desire concurrent run rate per phase", then "move the concurrent run controls on the
 * workflow level rather than on the phase level, then you can eliminate any logic that goes into decideing which workflows
 * get the available runs". A workflow with an agent step and a list of work (`keptRunningByItsBudget`) is kept running by
 * one trigger, with no code of its own: each turn it starts as many runs as the workflow's run limit keeps (`runLimit`) above
 * the runs going, as soon as a run ends and otherwise on a fallback timer. There is no sharing between workflows, no order,
 * no cap per item and no check of usage: a run with nothing to pick waits for an item (`steps.ts` `untilPicked`), and the
 * blocking a Pick runs and the queue's order keep a run off what it cannot finish. A run limit of 0 holds one workflow.
 *
 * NO RUN STARTS THAT COULD TAKE NO WORK: while no agent can be had for a workflow and its Pick would pass over every task
 * in its queue (`steps.ts` `whyNoRunCanTakeWork`), it starts none, and a run waiting in its Pick ends. Alex, relayed on 2026-11-20:
 * "if the number of queued tasks that require agents is all of them, and if there is no remaining agentic budget or all
 * agents are in use, then the workflow runner doesn't just continually cycle picking up tasks and moving them to the back
 * of the queue again". The next turn after an agent can be had, a mark clears or new input lands starts runs again. While
 * its agents are only all in use, runs start: a Pick passes over the marked tasks and waits, with nothing it can take,
 * until an agent step ends (`steps.ts` `whyNoAgentIsFree`), so no run cycles through them either.
 */
import { keptRunningByItsBudget, type WorkflowDeclaration } from './steps';
import { runLimit, type WorkflowLimits } from './storage/budgets';

/** With no run ending to wake it, how often the trigger looks. */
export const KEEP_RUNNING_EVERY_SECONDS = 60;
/** How long one turn of the trigger may take, less than its minute; a turn past it is abandoned and the next one runs. */
export const TURN_LIMIT_MS = 50_000;
/** How long one run's start may take. */
export const START_LIMIT_SECONDS = 20;

/** The workflows this trigger keeps running, each with a budget. Pure. */
export const budgetedWorkflows = <D extends Pick<WorkflowDeclaration<unknown>, 'pending' | 'items' | 'steps'>>(declared: ReadonlyArray<D>): ReadonlyArray<D> =>
  declared.filter(keptRunningByItsBudget);

/**
 * How many runs of one workflow to start now: the runs its run limit keeps above the runs going. Its agents' limit plays
 * no part: a run with a task that finds no agent free at its first agent step gives its task back and ends. Pure.
 */
export const runsToStart = (w: { readonly kept: number; readonly running: number }): number => Math.max(w.kept - w.running, 0);

/**
 * One turn's plan: for each budgeted workflow, the runs going and how many to start; none where no run could take work
 * (`noWork`, from `steps.ts` `whyNoRunCanTakeWork`), which says why. Pure but for the reads it is given.
 */
export const planRunStarts = <D extends Pick<WorkflowDeclaration<unknown>, 'name' | 'pending' | 'items' | 'steps'>>(input: {
  readonly declared: ReadonlyArray<D>;
  readonly limitsOf: (workflow: string) => WorkflowLimits;
  readonly runningRuns: (workflow: string) => number;
  readonly noWork: (workflow: string) => string | null;
}): ReadonlyArray<{ readonly declaration: D; readonly running: number; readonly start: number; readonly noWork: string | null }> =>
  budgetedWorkflows(input.declared).map((d) => {
    const running = input.runningRuns(d.name);
    const noWork = input.noWork(d.name);
    return { declaration: d, running, noWork, start: noWork !== null ? 0 : runsToStart({ kept: runLimit(input.limitsOf(d.name)), running }) };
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
