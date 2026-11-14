/**
 * @jive-sh/workflow-platform: durable workflows on effect/workflow, measured step by step.
 *
 * A project builds one platform with `createWorkflowPlatform(project, storage)`: its facts (`project.ts`) and where its
 * records live (`storage/`). The platform gives it the one way to define workflows and steps, the task queue, waiting
 * Picks and the trigger's plan.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowProject } from './project';
import { makePickWakes } from './pick-wakes';
import { makeStepFiles } from './step-files';
import { makeStepUsage } from './step-usage';
import { keptRunningByItsBudget, makeSteps, runsKept } from './steps';
import { makeTasks, type TaskRules } from './tasks';
import { buildWorkflowsView, type WorkflowsView } from './views/workflows-view';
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
export * from './storage/budgets';
export * from './storage/engine-records';
export * from './storage/sqlite-store';
export * from './storage/step-records';
export * from './storage/input-records';
export * from './graph';
export * from './reasons';
export * from './views/runs-now';
export * from './views/step-funnel';
export * from './views/step-graph';
export * from './views/workflows-view';
export type { NewNote, TaskStore, TextChange } from './storage/task-store';

/** Where a project's records live: each store an interface, so another database can stand behind any of them. */
export interface WorkflowStorage {
  readonly stepRecords: StepRecords;
  readonly tasks: TaskStore;
  readonly inputs: InputRecords;
  readonly engine: EngineRecords;
  readonly budgets: LimitStore;
}

/** The storage as SQLite files: step records and tasks in one, the engine's own, and the file holding the budgets. */
export const sqliteStorage = (options: {
  readonly stepRecordsFile: () => string | null;
  readonly engineFile: () => string;
  readonly budgetsFile: () => string;
  readonly processes: WorkflowProject['processes'];
}): WorkflowStorage => {
  const store = sqliteStore({ file: options.stepRecordsFile, processes: options.processes });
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
  const stepUsage = makeStepUsage({ variable: project.stepRecordVariable, addStepCompile: storage.stepRecords.addStepCompile });
  const tasks = makeTasks({ store: storage.tasks, engine: storage.engine, stepRecords: storage.stepRecords, wakes, texts: project.texts, rules: input.rules });
  const steps = makeSteps<Phase, R>({
    sourceRoot: project.sourceRoot, stepRecords: storage.stepRecords, engine: storage.engine, tasks, wakes, budgets: storage.budgets, stepFiles,
    CurrentStepUsage: stepUsage.CurrentStepUsage, isTransientFailure: project.isTransientFailure, thisProcess: project.processes.thisProcess, inputs: storage.inputs,
  });
  /**
   * Every workflow as a dashboard shows it, over the `hours` before `now` (`views/workflows-view.ts`). `phases` is the order the
   * project's page shows them in; `pausedOf`, why a workflow is paused, none while it is not.
   */
  const view = (r: { readonly now: number; readonly hours: number; readonly phases: ReadonlyArray<string>; readonly pausedOf: (workflow: string) => string | null }): WorkflowsView => {
    const declared = steps.declaredWorkflows();
    const budgeted = new Map(declared.filter(keptRunningByItsBudget).map((d) => [d.name, d]));
    // Each file read once for the whole view.
    const texts = new Map<string, string | null>();
    const textOf = (file: string): string | null => {
      if (!texts.has(file)) {
        try { texts.set(file, fs.readFileSync(path.join(project.sourceRoot, file), 'utf8')); } catch { texts.set(file, null); }
      }
      return texts.get(file) ?? null;
    };
    return buildWorkflowsView({
      declared, phases: r.phases, now: r.now, hours: r.hours,
      records: storage.stepRecords, engine: storage.engine, tasks,
      locate: (s) => {
        const text = textOf(s.path);
        const at = text === null ? -1 : text.indexOf(s.anchor);
        return text === null || at < 0 ? null : text.slice(0, at).split('\n').length;
      },
      limitsOf: (name) => {
        const d = budgeted.get(name);
        const limits = d === undefined ? null : storage.budgets.limitsOf(name);
        return d === undefined || limits === null ? null : { agents: limits.agents, runs: runsKept({ declaration: d, limits }), runsSet: limits.runs !== null };
      },
      pausedOf: r.pausedOf,
    });
  };
  return { project, storage, wakes, stepFiles, stepUsage, tasks, steps, view };
};

export type WorkflowPlatform<Phase extends string, R> = ReturnType<typeof createWorkflowPlatform<Phase, R>>;
