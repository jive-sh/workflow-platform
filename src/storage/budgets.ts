/**
 * EACH WORKFLOW'S TWO LIMITS, for a workflow with an agent step and a list of work (`steps.ts` `keptRunningByItsBudget`):
 *
 *   runs    how many runs it keeps going, and nothing else does. None stored means the default: its agents' limit.
 *   agents  how many of its runs may be in an agent step at once: its budget, as its owner sets it. A run with a task whose
 *           first agent call finds them all in use ends there, its task marked as needing an agent, at the back of its
 *           queue (`steps.ts` `untilAgentSlot`); a run past its first agent call, or with no task, waits for one, no CPU
 *           used. 0 is the owner's decision and no fault: nothing gets past a first agent step, and a run with a task
 *           ends there the same way.
 *
 * Alex, 2026-11-14: "there was supposed to be a number of runs concurrently allowed setting per workflow and also a number
 * of concurrent agents allowed per workflow setting". One number did both until 2026-11-12; until 2026-11-14 the default
 * run limit was one at 0 agents for a workflow whose Pick takes its queue's head, which tested and gave back a task each run. `LimitStore` is what the platform reads;
 * `sqliteBudgets` reads the `workflow_budgets` table of the project's file, which the project writes through the
 * statements below.
 */
import { Database } from 'bun:sqlite';
import type { Effect } from 'effect';
import fs from 'node:fs';
import { storeCall, type StorageError } from './storage-error';

export const WORKFLOW_BUDGETS_SQL = 'SELECT workflow, budget, runs, changed_at FROM workflow_budgets';
export const WORKFLOW_BUDGET_SQL = 'SELECT budget, runs FROM workflow_budgets WHERE workflow = ?';
/** Sets a workflow's agents' limit, keeping its run limit. */
export const SET_WORKFLOW_BUDGET_SQL =
  'INSERT INTO workflow_budgets(workflow, budget, changed_at) VALUES (?, ?, ?) ON CONFLICT(workflow) DO UPDATE SET budget = excluded.budget, changed_at = excluded.changed_at';
/** Sets a workflow's run limit, none for the default, keeping its agents' limit. */
export const SET_WORKFLOW_RUNS_SQL =
  'INSERT INTO workflow_budgets(workflow, budget, runs, changed_at) VALUES (?, 0, ?, ?) ON CONFLICT(workflow) DO UPDATE SET runs = excluded.runs, changed_at = excluded.changed_at';

/**
 * THE ONE SPENDING LIMIT (`spending-limit.ts`): a table of one row beside `workflow_budgets`, since it is the account's and
 * no workflow's: `spending_limit(id INTEGER PRIMARY KEY CHECK (id = 1), week_percent INTEGER NOT NULL, changed_at REAL NOT
 * NULL)`. None stored is the default. As with `workflow_budgets`, the project makes the table and writes it through the
 * statement below.
 */
export const SPENDING_LIMIT_SQL = 'SELECT week_percent, changed_at FROM spending_limit WHERE id = 1';
/** Sets the spending limit: the percent of the week at which agents stop. */
export const SET_SPENDING_LIMIT_SQL =
  'INSERT INTO spending_limit(id, week_percent, changed_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET week_percent = excluded.week_percent, changed_at = excluded.changed_at';

/** The spending limit as stored: the percent of the week at which agents stop, and when it was set, unix seconds. */
export interface StoredSpendingLimit {
  readonly weekPercent: number;
  readonly changedAt: number;
}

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
  readonly limitsOf: (workflow: string) => Effect.Effect<WorkflowLimits | null, StorageError>;
  /** Every stored workflow's limits, by name, in one read: one with none stored is absent. None where there is no store. */
  readonly storedLimits: () => Effect.Effect<ReadonlyMap<string, WorkflowLimits> | null, StorageError>;
  /** The spending limit as set; none where none was set or there is no store, which is the default. */
  readonly spendingLimit: () => Effect.Effect<StoredSpendingLimit | null, StorageError>;
}

/**
 * HOW MANY RUNS OF A WORKFLOW ARE KEPT GOING: its run limit, or with none stored its agents' limit. The run limit alone says
 * how many runs exist; the agents' limit alone says how many of them may be in an agent step (`steps.ts` `agentSlot`). Pure.
 */
export const runLimit = (limits: WorkflowLimits): number => (limits.runs !== null ? limits.runs : limits.agents);

export const sqliteBudgets = (options: { readonly file: () => string }): LimitStore => ({
  limitsOf: (workflow) => storeCall('limits: limitsOf', () => {
    const file = options.file();
    if (!fs.existsSync(file)) return null;
    const db = new Database(file, { readonly: true });
    try {
      if (db.query(`SELECT 1 FROM sqlite_master WHERE name = 'workflow_budgets'`).get() === null) return null;
      const row = db.query(WORKFLOW_BUDGET_SQL).get(workflow) as { budget: number; runs: number | null } | null;
      return row === null ? { agents: 0, runs: null } : { agents: row.budget, runs: row.runs };
    } finally {
      db.close();
    }
  }),
  storedLimits: () => storeCall('limits: storedLimits', () => {
    const file = options.file();
    if (!fs.existsSync(file)) return null;
    const db = new Database(file, { readonly: true });
    try {
      if (db.query(`SELECT 1 FROM sqlite_master WHERE name = 'workflow_budgets'`).get() === null) return null;
      return new Map((db.query(WORKFLOW_BUDGETS_SQL).all() as ReadonlyArray<WorkflowBudgetRow>).map((r) => [r.workflow, { agents: r.budget, runs: r.runs }]));
    } finally {
      db.close();
    }
  }),
  spendingLimit: () => storeCall('limits: spendingLimit', () => {
    const file = options.file();
    if (!fs.existsSync(file)) return null;
    const db = new Database(file, { readonly: true });
    try {
      if (db.query(`SELECT 1 FROM sqlite_master WHERE name = 'spending_limit'`).get() === null) return null;
      const row = db.query(SPENDING_LIMIT_SQL).get() as { week_percent: number; changed_at: number } | null;
      return row === null ? null : { weekPercent: row.week_percent, changedAt: row.changed_at };
    } finally {
      db.close();
    }
  }),
});
