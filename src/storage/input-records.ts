/**
 * WHAT EACH RUN RAN ON: the fingerprint of the inputs a workflow declares (`steps.ts` `inputs`), taken when its trigger
 * started the run, and how the run ended. A trigger starts a run only when the fingerprint differs from the last successful
 * run's, and that run's result stands for the inputs it ran on (`resultFor`). Stored by the store beside the step records.
 */
import type { Effect } from 'effect';
import type { StorageError } from './storage-error';

export type InputRunOutcome = 'running' | 'success' | 'failure' | 'interrupted';

export interface InputRun {
  readonly workflow: string;
  /** The inputs' fingerprint. */
  readonly inputs: string;
  readonly run: string;
  /** When it started, unix seconds. */
  readonly at: number;
  readonly outcome: InputRunOutcome;
  /** Its result, JSON, once it succeeded. */
  readonly result: string | null;
}

export interface InputRecords {
  /** A run the trigger started on these inputs. */
  readonly recordStart: (r: { readonly workflow: string; readonly inputs: string; readonly run: string }) => Effect.Effect<void, StorageError>;
  /** How a run with recorded inputs ended; a run with none recorded is no input run, and nothing is written. */
  readonly recordEnd: (r: { readonly run: string; readonly outcome: Exclude<InputRunOutcome, 'running'>; readonly result: string | null }) => Effect.Effect<void, StorageError>;
  /** A workflow's newest successful run: what its inputs were and what it gave. */
  readonly lastSuccess: (workflow: string) => Effect.Effect<InputRun | null, StorageError>;
  /** Every input run since a time, oldest first: what the test of unchanged re-runs reads. */
  readonly runsSince: (since: number) => Effect.Effect<ReadonlyArray<InputRun>, StorageError>;
}

/** Runs that succeeded on the same inputs as the workflow's success before them: work done twice. Pure. */
export const rerunsOnUnchangedInputs = (runs: ReadonlyArray<InputRun>): ReadonlyArray<InputRun> => {
  const last = new Map<string, string>();
  return runs.filter((r) => {
    if (r.outcome !== 'success') return false;
    const again = last.get(r.workflow) === r.inputs;
    last.set(r.workflow, r.inputs);
    return again;
  });
};
