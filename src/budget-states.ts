/** WHAT EACH BUDGETED WORKFLOW'S LIMITS ASK FOR AGAINST WHAT IT HAS, for a dashboard and the route that sets a limit. Pure. */
import { runLimit, type WorkflowBudgetRow } from './storage/budgets';

export interface WorkflowBudgetState {
  readonly workflow: string;
  readonly phase: string;
  /** Its agents' limit. */
  readonly budget: number;
  /** Its run limit in force: the one set, or the default (`runLimit`). */
  readonly runs: number;
  /** When a limit last changed, unix seconds. */
  readonly changedAt: number;
  /** Its unfinished runs, whichever step they are on, a run waiting for an item included. */
  readonly running: number;
  /** Its declared work. */
  readonly items: number;
  /** When its newest unfinished run started; null with none running. */
  readonly newestStart: number | null;
}

export const workflowBudgetStates = (
  workflows: ReadonlyArray<{ readonly name: string; readonly phase: string; readonly picksQueueHead?: true }>,
  budgets: ReadonlyArray<WorkflowBudgetRow>,
  work: ReadonlyArray<{ readonly workflow: string; readonly items: number }>,
  assigned: ReadonlyArray<{ readonly workflow: string; readonly started: number }>,
): ReadonlyArray<WorkflowBudgetState> =>
  workflows.map((w) => {
    const row = budgets.find((b) => b.workflow === w.name);
    const runs = assigned.filter((a) => a.workflow === w.name);
    const limits = { agents: row?.budget ?? 0, runs: row?.runs ?? null };
    return {
      workflow: w.name, phase: w.phase, budget: limits.agents, runs: runLimit({ limits, picksQueueHead: w.picksQueueHead === true }),
      changedAt: row?.changed_at ?? 0, running: runs.length,
      items: work.find((x) => x.workflow === w.name)?.items ?? 0,
      newestStart: runs.length === 0 ? null : Math.max(...runs.map((r) => r.started)),
    };
  });

/** Fewer runs going than its run limit: a run with nothing to pick waits for an item, so work or none, it is a fault. */
export const belowBudget = (w: Pick<WorkflowBudgetState, 'runs' | 'running'>): boolean => w.running < w.runs;

/**
 * Whether the trigger started a run above the run limit. Every run going now had started by the newest one's start, so that
 * many were going then; if the limit was already this one, that start went over it. Runs above a limit lowered after they
 * started are finishing their call, and end before the next.
 */
export const startedAboveBudget = (w: Pick<WorkflowBudgetState, 'runs' | 'running' | 'newestStart' | 'changedAt'>): boolean =>
  w.running > w.runs && w.newestStart !== null && w.newestStart > w.changedAt;

/** Why the route refuses a limit, with its status; null when it takes it. `budgeted` is every workflow with limits. */
export const budgetRefusal = (workflow: string | null, asked: string, budget: unknown, budgeted: ReadonlyArray<string>): { readonly status: number; readonly error: string } | null => {
  if (workflow === null) return { status: 404, error: `no workflow ${asked}` };
  if (!budgeted.includes(workflow)) return { status: 409, error: `${workflow} has no agent step and no list of work, so it has no budget` };
  return typeof budget === 'number' && Number.isInteger(budget) && budget >= 0 ? null : { status: 400, error: 'budget must be a whole number, 0 or more' };
};
