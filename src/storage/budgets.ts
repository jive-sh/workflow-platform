/**
 * EACH WORKFLOW'S TWO LIMITS, for a workflow with an agent step and a list of work (`steps.ts` `keptRunningByItsBudget`):
 *
 *   agents  how many of its runs may be in an agent step at once: its budget, as its owner sets it. 0 is his decision and
 *           no fault: a run then does its no-agent work and stands down before any agent step.
 *   runs    how many runs it keeps going. None stored means the default: the agents' limit, or one for a workflow whose
 *           Pick takes its queue's head, which then tests new input with no agent at budget 0.
 *
 * One number did both until 2026-11-12, when its owner approved separating them. `LimitStore` is what the platform reads;
 * `sqliteBudgets` reads the `workflow_budgets` table of the project's file, which the project writes through the
 * statements below.
 */
import { Database } from 'bun:sqlite';

export const WORKFLOW_BUDGETS_SQL = 'SELECT workflow, budget, runs, changed_at FROM workflow_budgets';
export const WORKFLOW_BUDGET_SQL = 'SELECT budget, runs FROM workflow_budgets WHERE workflow = ?';
/** Sets a workflow's agents' limit, keeping its run limit. */
export const SET_WORKFLOW_BUDGET_SQL =
  'INSERT INTO workflow_budgets(workflow, budget, changed_at) VALUES (?, ?, ?) ON CONFLICT(workflow) DO UPDATE SET budget = excluded.budget, changed_at = excluded.changed_at';
/** Sets a workflow's run limit, none for the default, keeping its agents' limit. */
export const SET_WORKFLOW_RUNS_SQL =
  'INSERT INTO workflow_budgets(workflow, budget, runs, changed_at) VALUES (?, 0, ?, ?) ON CONFLICT(workflow) DO UPDATE SET runs = excluded.runs, changed_at = excluded.changed_at';

export interface WorkflowBudgetRow {
  readonly workflow: string;
  /** The agents' limit. */
  readonly budget: number;
  /** The run limit; none for the default. */
  readonly runs: number | null;
  readonly changed_at: number;
}

/** A workflow's limits as stored: its agents', and its runs', none for the default. */
export interface WorkflowLimits {
  readonly agents: number;
  readonly runs: number | null;
}

export interface LimitStore {
  /** A workflow's limits: 0 agents with none stored, and none where there is no store to read (a test). */
  readonly limitsOf: (workflow: string) => WorkflowLimits | null;
}

/** The run limit in force: the one stored, or the default. Pure. */
export const runLimit = (input: { readonly limits: WorkflowLimits; readonly picksQueueHead: boolean }): number =>
  input.limits.runs !== null ? input.limits.runs : input.picksQueueHead ? Math.max(input.limits.agents, 1) : input.limits.agents;

export const sqliteBudgets = (options: { readonly file: () => string }): LimitStore => ({
  limitsOf: (workflow) => {
    try {
      const db = new Database(options.file(), { readonly: true });
      try {
        const row = db.query(WORKFLOW_BUDGET_SQL).get(workflow) as { budget: number; runs: number | null } | null;
        return row === null ? { agents: 0, runs: null } : { agents: row.budget, runs: row.runs };
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  },
});
