/**
 * RETENTION: A RUN'S RECORDS GO ONCE THE RUN HAS BEEN OVER LONGER THAN ITS STEPS KEEP THEM. Alex, 2026-11-21: "time based
 * retention is a good idea. it should be configurable at the highest level with allowed step level overrides ... i think 7
 * days sounds reasonable." How long is each step's own setting, else its workflow's, from the top down (`settings.ts`),
 * 7 days where nothing sets it.
 *
 * What goes: each step record and its per-item parts (`step_runs`, `step_functions`), once every record of its run has
 * ended that long ago and the engine has the run finished; and, for a workflow whose tasks are its runs (`steps.ts`
 * `tasksAreRuns`), each run's task with its notes, as its workflow keeps them. An item's task (a function Decompile works
 * on: queued, in progress, blocked or done) is the work's state, not its history, and never goes. Records of a step no longer
 * declared go as its workflow keeps them, and those of a workflow no longer declared after the platform's default.
 *
 * A project runs `prune` as a step of one of its workflows, so each pass is measured and recorded like any other step's work.
 */
import { Effect } from 'effect';
import { PLATFORM_DEFAULTS, stepSetting, workflowSetting } from './settings';
import { tasksAreRuns, type StepDeclaration, type WorkflowDeclaration } from './steps';
import type { EngineRecords } from './storage/engine-records';
import type { StepRecords } from './storage/step-records';
import type { StorageError } from './storage/storage-error';
import type { TaskStore } from './storage/task-store';

/** What one pass deleted: step records, their per-item parts, and the tasks that were runs, with their notes. */
export interface RetentionPass {
  readonly records: number;
  readonly parts: number;
  readonly runTasks: number;
  readonly runTaskNotes: number;
}

const SECONDS_A_DAY = 86_400;

/** What retention reads of each declared workflow: its name, its item, its settings and its steps'. */
export type RetentionDeclared = Pick<WorkflowDeclaration<unknown>, 'name' | 'item' | 'retentionDays' | 'model'> & {
  readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'workflow' | 'runsOnItsOwnTrigger' | 'retentionDays' | 'model'>>;
};

export const makeRetention = (deps: {
  /** Every workflow declared now. */
  readonly declared: () => ReadonlyArray<RetentionDeclared>;
  readonly records: Pick<StepRecords, 'deleteRecordsOfRunsEndedBefore'>;
  readonly tasks: Pick<TaskStore, 'deleteRunTasksEndedBefore'>;
  readonly engine: Pick<EngineRecords, 'unfinishedRuns'>;
  /** A workflow's queue changed: its tasks that were runs went, so its counts are taken again (`queue-counts.ts`). */
  readonly queueChanged: (workflow: string) => void;
}) => {
  /** One pass at `now`, unix seconds: what each record's step keeps, applied to every declared workflow and the rest. */
  const prune = (now: number): Effect.Effect<RetentionPass, StorageError> => Effect.gen(function* () {
    const declared = deps.declared();
    // A run the engine has not finished keeps every record and its task, however old: its next step reads them.
    const keepRuns = (yield* deps.engine.unfinishedRuns()).map((u) => u.run);
    const before = (days: number) => now - days * SECONDS_A_DAY;
    let pass: RetentionPass = { records: 0, parts: 0, runTasks: 0, runTaskNotes: 0 };
    const add = (more: Partial<RetentionPass>) => {
      pass = { records: pass.records + (more.records ?? 0), parts: pass.parts + (more.parts ?? 0), runTasks: pass.runTasks + (more.runTasks ?? 0), runTaskNotes: pass.runTaskNotes + (more.runTaskNotes ?? 0) };
    };
    for (const d of declared) {
      const steps = d.steps();
      for (const s of steps) {
        const kept = stepSetting(declared, { workflow: d.name, step: s.name, name: 'retentionDays' }).value;
        add(yield* deps.records.deleteRecordsOfRunsEndedBefore({ select: { workflow: d.name, step: s.name }, before: before(kept), keepRuns }));
      }
      const workflowKeeps = workflowSetting(declared, { workflow: d.name, name: 'retentionDays' }).value;
      add(yield* deps.records.deleteRecordsOfRunsEndedBefore({ select: { workflow: d.name, stepsOtherThan: steps.map((s) => s.name) }, before: before(workflowKeeps), keepRuns }));
      if (tasksAreRuns(d, declared)) {
        const gone = yield* deps.tasks.deleteRunTasksEndedBefore({ workflow: d.name, before: before(workflowKeeps), keepItems: keepRuns });
        add({ runTasks: gone.tasks, runTaskNotes: gone.notes });
        if (gone.tasks > 0) deps.queueChanged(d.name);
      }
    }
    add(yield* deps.records.deleteRecordsOfRunsEndedBefore({ select: { workflowsOtherThan: declared.map((d) => d.name) }, before: before(PLATFORM_DEFAULTS.retentionDays), keepRuns }));
    return pass;
  });
  return { prune };
};

export type Retention = ReturnType<typeof makeRetention>;
