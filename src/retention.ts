/**
 * RETENTION: A RUN'S RECORDS GO ONCE THE RUN HAS BEEN OVER LONGER THAN ITS STEPS KEEP THEM, AND IS NOT ONE OF EACH STEP'S
 * NEWEST. Alex, 2026-11-21: "time based retention is a good idea. it should be configurable at the highest level with
 * allowed step level overrides ... i think 7 days sounds reasonable." Then, 2026-11-22: "a project might complete or stall
 * but we shouldn't lose run data in that case", and "10k runs". How long, and how many runs at least, is each step's own
 * setting, else its workflow's, from the top down, else the app's (`settings.ts`), stored while the app runs or in code; 7
 * days and 10,000 runs where nothing sets them. There is no most a step keeps.
 *
 * What goes: each step record and its per-item parts (`step_runs`, `step_functions`), once every record of its run has
 * ended that long ago, the engine has the run finished, and the run is none of that step's newest kept at least; and, for a
 * workflow whose tasks are its runs (`steps.ts` `tasksAreRuns`), each run's task with its notes, as its workflow keeps them,
 * its newest kept at least the same way. An item's task (a function Decompile works on: queued, in progress, blocked or done)
 * is the work's state, not its history, and never goes. Records of a step no longer declared go as its workflow keeps them,
 * and those of a workflow no longer declared as the app keeps them.
 *
 * No app runs it: the platform's own workflow Retention does, on a schedule (`system-workflows.ts`), so each pass is
 * measured and recorded like any other step's work.
 */
import { Effect } from 'effect';
import { appSetting, stepSetting, workflowSetting, type InheritedSettings, type SettingName, type SettingsTree, type StoredSetting } from './settings';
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
export type RetentionDeclared = Pick<WorkflowDeclaration<unknown>, 'name' | 'item' | SettingName> & {
  readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'workflow' | 'runsOnItsOwnTrigger' | SettingName>>;
};

export const makeRetention = (deps: {
  /** Every workflow declared now. */
  readonly declared: () => ReadonlyArray<RetentionDeclared>;
  /** What the app sets above every workflow (`WorkflowProject.settings`). */
  readonly app: InheritedSettings;
  /** The retention settings set while the app runs, read at each pass (`LimitStore.storedSettings`). */
  readonly stored: () => Effect.Effect<ReadonlyArray<StoredSetting>, StorageError>;
  readonly records: Pick<StepRecords, 'deleteRecordsOfRunsEndedBefore'>;
  readonly tasks: Pick<TaskStore, 'deleteRunTasksEndedBefore'>;
  readonly engine: Pick<EngineRecords, 'unfinishedRuns'>;
  /** A workflow's queue changed: its tasks that were runs went, so its counts are taken again (`queue-counts.ts`). */
  readonly queueChanged: (workflow: string) => void;
}) => {
  /** One pass at `now`, unix seconds: what each record's step keeps, applied to every declared workflow and the rest. */
  const prune = (now: number): Effect.Effect<RetentionPass, StorageError> => Effect.gen(function* () {
    const declared = deps.declared();
    const tree: SettingsTree = { declared, app: deps.app, stored: yield* deps.stored() };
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
        const at = { workflow: d.name, step: s.name };
        add(yield* deps.records.deleteRecordsOfRunsEndedBefore({
          select: at, before: before(stepSetting(tree, { ...at, name: 'retentionDays' }).value), keepRuns, keepNewest: stepSetting(tree, { ...at, name: 'keepAtLeastRuns' }).value,
        }));
      }
      const workflowKeeps = { days: workflowSetting(tree, { workflow: d.name, name: 'retentionDays' }).value, atLeastRuns: workflowSetting(tree, { workflow: d.name, name: 'keepAtLeastRuns' }).value };
      add(yield* deps.records.deleteRecordsOfRunsEndedBefore({ select: { workflow: d.name, stepsOtherThan: steps.map((s) => s.name) }, before: before(workflowKeeps.days), keepRuns, keepNewest: workflowKeeps.atLeastRuns }));
      if (tasksAreRuns(d, declared)) {
        const gone = yield* deps.tasks.deleteRunTasksEndedBefore({ workflow: d.name, before: before(workflowKeeps.days), keepItems: keepRuns, keepNewest: workflowKeeps.atLeastRuns });
        add({ runTasks: gone.tasks, runTaskNotes: gone.notes });
        if (gone.tasks > 0) deps.queueChanged(d.name);
      }
    }
    add(yield* deps.records.deleteRecordsOfRunsEndedBefore({
      select: { workflowsOtherThan: declared.map((d) => d.name) }, before: before(appSetting(tree, 'retentionDays').value), keepRuns, keepNewest: appSetting(tree, 'keepAtLeastRuns').value,
    }));
    return pass;
  });
  return { prune };
};

export type Retention = ReturnType<typeof makeRetention>;
