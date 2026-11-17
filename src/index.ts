/**
 * @jive-sh/workflow-platform: durable workflows on effect/workflow, measured step by step.
 *
 * A project builds one platform with `createWorkflowPlatform(project, storage)`: its facts (`project.ts`) and where its
 * records live (`storage/`). The platform gives it the one way to define workflows and steps, the task queue, waiting
 * Picks and the trigger's plan.
 */
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import type { StorageError } from './storage/storage-error';
import type { WorkflowProject } from './project';
import { makePickWakes } from './pick-wakes';
import { makeStepFiles } from './step-files';
import { makeStepUsage } from './step-usage';
import { keptRunningByItsBudget, makeSteps, runLimitOf } from './steps';
import { makeTasks, type TaskRules } from './tasks';
import { buildWorkflowsView, type WorkflowsView, type WorkflowView } from './views/workflows-view';
import { sqliteBudgets, type LimitStore } from './storage/budgets';
import { sqliteEngineRecords, type EngineRecords } from './storage/engine-records';
import { sqliteStore } from './storage/sqlite-store';
import type { StepRecords } from './storage/step-records';
import type { TaskStore } from './storage/task-store';
import type { InputRecords } from './storage/input-records';

export * from './failure';
export * from './project';
export * from './budget-states';
export * from './keep-running';
export * from './pick-wakes';
export * from './step-files';
export * from './step-meter';
export * from './steps';
export * from './tasks';
export * from './cpu-limit/use';
export * from './cpu-limit/limiter';
export * from './storage/budgets';
export * from './storage/engine-records';
export * from './storage/sqlite-store';
export * from './storage/step-records';
export * from './storage/input-records';
export * from './storage/storage-error';
export * from './storage/move-store';
export * from './storage/engine-storage';
export * from './graph';
export * from './reasons';
export * from './views/runs-now';
export * from './views/step-funnel';
export * from './views/step-graph';
export * from './views/workflows-view';
export * from './views/workflow-flows';
export type { NewNote, TaskStore, TextChange } from './storage/task-store';

/** Where a project's records live: each store an interface, so another database can stand behind any of them. */
export interface WorkflowStorage {
  readonly stepRecords: StepRecords;
  readonly tasks: TaskStore;
  readonly inputs: InputRecords;
  readonly engine: EngineRecords;
  readonly budgets: LimitStore;
}

/**
 * The storage as SQLite files: the platform's one database (step records, tasks, input runs, the limits, and the schema the
 * project declares beside them), and the engine's own (`STORAGE.md` says why the engine keeps a file of its own). A test
 * may name other files for each.
 */
export const sqliteStorage = (options: {
  readonly stepRecordsFile: () => string | null;
  readonly engineFile: () => string;
  readonly budgetsFile: () => string;
  readonly processes: WorkflowProject['processes'];
  /** The file the step records had of their own, read until they have moved (`storage/move-store.ts`). */
  readonly movedFrom?: () => string | null;
  /** Whether the store makes a missing file; the project's boot makes its own database (`sqliteStore` `creates`). */
  readonly creates?: (file: string) => boolean;
}): WorkflowStorage => {
  const store = sqliteStore({ file: options.stepRecordsFile, processes: options.processes, ...(options.movedFrom === undefined ? {} : { movedFrom: options.movedFrom }), ...(options.creates === undefined ? {} : { creates: options.creates }) });
  return {
    stepRecords: store.stepRecords,
    tasks: store.tasks,
    inputs: store.inputs,
    engine: sqliteEngineRecords({ file: options.engineFile }),
    budgets: sqliteBudgets({ file: options.budgetsFile }),
  };
};

/**
 * ONE PROJECT'S PLATFORM. `Phase` is where the project shows a workflow; `R` what its workflows' lists of work run under.
 * `rules` adds the project's own queue rules (`TaskRules`).
 */
export const createWorkflowPlatform = <Phase extends string, R>(input: {
  readonly project: WorkflowProject;
  readonly storage: WorkflowStorage;
  readonly rules: TaskRules;
}) => {
  const { project, storage } = input;
  const wakes = makePickWakes();
  const stepFiles = makeStepFiles({ tree: project.tree, runLightNow: project.runLightNow });
  const stepUsage = makeStepUsage({ variable: project.stepRecordVariable, addStepCompile: (record) => { Effect.runFork(Effect.catchTag(storage.stepRecords.addStepCompile(record), 'StorageError', (e) => Effect.logError(`[step-runs] a compile of step record ${record}: ${e.reason}`))); } });
  const tasks = makeTasks({ store: storage.tasks, engine: storage.engine, stepRecords: storage.stepRecords, wakes, texts: project.texts, rules: input.rules });
  const steps = makeSteps<Phase, R>({
    sourceRoot: project.sourceRoot, stepRecords: storage.stepRecords, engine: storage.engine, tasks, wakes, budgets: storage.budgets, stepFiles,
    CurrentStepUsage: stepUsage.CurrentStepUsage, isTransientFailure: project.isTransientFailure, thisProcess: project.processes.thisProcess, inputs: storage.inputs,
  });
  /**
   * Every workflow as a dashboard shows it, over the `hours` before `now` (`views/workflows-view.ts`). `phases` is the order the
   * project's page shows them in; `pausedOf`, why a workflow is paused, none while it is not.
   */
  /**
   * A workflow's limits now, as stored. Every workflow has a run limit (`steps.ts` `runLimitOf`), none meaning no limit;
   * only one its budget keeps going has an agents' limit. None where no store is read (a test).
   */
  const limitsOf = (name: string): Effect.Effect<WorkflowView['limits'], StorageError> => {
    const d = steps.declaredWorkflows().find((w) => w.name === name);
    if (d === undefined) return Effect.succeed(null);
    return Effect.map(storage.budgets.limitsOf(name), (limits) => (limits === null ? null : {
      agents: keptRunningByItsBudget(d) ? limits.agents : null, runs: runLimitOf(d, limits), runsSet: limits.runs !== null,
    }));
  };

  /** Every limited workflow's two limits now, by name: what a page's controls show, read at each request. */
  const limitsNow = (): Effect.Effect<Readonly<Record<string, NonNullable<WorkflowView['limits']>>>, StorageError> =>
    Effect.map(
      Effect.forEach(steps.declaredWorkflows(), (d) => Effect.map(limitsOf(d.name), (limits) => ({ name: d.name, limits }))),
      (all) => Object.fromEntries(all.flatMap((w) => (w.limits === null ? [] : [[w.name, w.limits] as const]))),
    );

  const view = (r: { readonly now: number; readonly hours: number; readonly phases: ReadonlyArray<string>; readonly pausedOf: (workflow: string) => string | null }): Effect.Effect<WorkflowsView, StorageError> => Effect.gen(function* () {
    const limits = yield* limitsNow();
    const declared = steps.declaredWorkflows();
    // Each file read once for the whole view.
    const texts = new Map<string, string | null>();
    const textOf = (file: string): string | null => {
      if (!texts.has(file)) {
        try { texts.set(file, fs.readFileSync(path.join(project.sourceRoot, file), 'utf8')); } catch { texts.set(file, null); }
      }
      return texts.get(file) ?? null;
    };
    const built = yield* buildWorkflowsView({
      declared, phases: r.phases, now: r.now, hours: r.hours,
      records: storage.stepRecords, engine: storage.engine, tasks, taskStore: storage.tasks,
      locate: (s) => {
        const text = textOf(s.path);
        const at = text === null ? -1 : text.indexOf(s.anchor);
        return text === null || at < 0 ? null : text.slice(0, at).split('\n').length;
      },
      limitsOf: (name) => limits[name] ?? null,
      pausedOf: r.pausedOf,
    });
    // EACH QUEUE'S HISTORY, recorded here since the view counts every queue anyway: a row only where a count moved.
    yield* storage.tasks.recordQueueCounts({
      at: r.now,
      counts: built.groups.flatMap((g) => g.workflows.flatMap((w) => (w.queue === null ? [] : Object.entries(w.queue).map(([bucket, n]) => ({ workflow: w.name, bucket, tasks: n }))))),
    });
    return built;
  });
  return { project, storage, wakes, stepFiles, stepUsage, tasks, steps, view, limitsNow };
};

export type WorkflowPlatform<Phase extends string, R> = ReturnType<typeof createWorkflowPlatform<Phase, R>>;
