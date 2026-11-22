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
import { keptRunningByItsBudget, makeSteps, runLimitOf, tasksAreRuns } from './steps';
import { blockedReasons, makeTasks, needsAgentReasons } from './tasks';
import { buildWorkflowFigures, buildWorkflowsView, type WorkflowFigures, type WorkflowsView, type WorkflowView } from './views/workflows-view';
import { makeQueueCounts } from './queue-counts';
import { makeStepTimes } from './step-times';
import { makeSpendingLimit } from './spending-limit';
import { makeRetention } from './retention';
import { checkedSettings, RUNTIME_SETTINGS, settingValueRefusal, stepSetting, workflowSetting, type Effective, type SettingLevel, type SettingName, type SettingsTree, type SettingValues } from './settings';

/** Every setting as resolved at one moment (`platform.settings.now`). */
export interface SettingsNow {
  readonly ofStep: <N extends SettingName>(r: { readonly workflow: string; readonly step: string; readonly name: N }) => Effective<SettingValues[N]>;
  readonly ofWorkflow: <N extends SettingName>(r: { readonly workflow: string; readonly name: N }) => Effective<SettingValues[N]>;
}
import { makeSystemWorkflows } from './system-workflows';
import { sqliteBudgets, type LimitStore } from './storage/budgets';
import { sqliteEngineRecords, type EngineRecords } from './storage/engine-records';
import { sqliteStore } from './storage/sqlite-store';
import type { StepRecords } from './storage/step-records';
import type { TaskStore } from './storage/task-store';
import type { InputRecords } from './storage/input-records';
import type { AgentClaims } from './storage/agent-claims';

export * from './failure';
export * from './outside-failure';
export * from './project';
export * from './budget-states';
export * from './keep-running';
export * from './pick-wakes';
export * from './queue-counts';
export * from './spending-limit';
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
export * from './storage/agent-claims';
export * from './storage/storage-error';
export * from './storage/move-store';
export * from './storage/engine-storage';
export * from './graph';
export * from './reasons';
export * from './views/runs-now';
export * from './views/step-funnel';
export * from './views/step-graph';
export * from './step-times';
export * from './settings';
export * from './retention';
export * from './system-workflows';
export * from './views/workflows-view';
export type { NewNote, TaskStore, TextChange } from './storage/task-store';
export type { AgentUsage, UsageLimit } from './dashboard/agent-usage';

/** Where a project's records live: each store an interface, so another database can stand behind any of them. */
export interface WorkflowStorage {
  readonly stepRecords: StepRecords;
  readonly tasks: TaskStore;
  readonly inputs: InputRecords;
  readonly engine: EngineRecords;
  readonly budgets: LimitStore;
  /** Each run's claim on its top workflow's agents (`storage/agent-claims.ts`). */
  readonly claims: AgentClaims;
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
    claims: store.claims,
    engine: sqliteEngineRecords({ file: options.engineFile }),
    budgets: sqliteBudgets({ file: options.budgetsFile }),
  };
};

/**
 * ONE PROJECT'S PLATFORM. `R` is what its workflows' lists of work run under.
 */
export const createWorkflowPlatform = <R>(input: {
  readonly project: WorkflowProject;
  readonly storage: WorkflowStorage;
}) => {
  const { project, storage } = input;
  const wakes = makePickWakes();
  const stepFiles = makeStepFiles({ tree: project.tree, runLightNow: project.runLightNow });
  const stepUsage = makeStepUsage({ variable: project.stepRecordVariable, addStepCompile: (record) => { Effect.runFork(Effect.catchTag(storage.stepRecords.addStepCompile(record), 'StorageError', (e) => Effect.logError(`[step-runs] a compile of step record ${record}: ${e.reason}`))); } });
  const tasks = makeTasks({ store: storage.tasks, engine: storage.engine, stepRecords: storage.stepRecords, wakes, texts: project.texts });
  const spending = makeSpendingLimit({ store: storage.budgets, usage: project.weekUsage === undefined ? null : project.weekUsage, wakes });
  // The app's platform-wide settings, checked where they enter: what every workflow and step inherits (`settings.ts`).
  const appSettings = checkedSettings({ what: "the app's settings", ...(project.settings ?? {}) });
  const { oneStepSystemWorkflow, ...steps } = makeSteps<R>({
    sourceRoot: project.sourceRoot, stepRecords: storage.stepRecords, engine: storage.engine, tasks, wakes, budgets: storage.budgets, stepFiles,
    CurrentStepUsage: stepUsage.CurrentStepUsage, isTransientFailure: project.isTransientFailure, thisProcess: project.processes.thisProcess, inputs: storage.inputs,
    queueChanged: (workflow) => queueCounts.changed(workflow),
    spendingHoldsAgents: spending.holdsAgents,
    claims: storage.claims,
    appSettings,
  });
  /** Whether a workflow's tasks are its runs (`steps.ts` `tasksAreRuns`), among the workflows declared now. */
  const runsAreTasks = (workflow: string): boolean => {
    const declared = steps.declaredWorkflows();
    const d = declared.find((x) => x.name === workflow);
    return d !== undefined && tasksAreRuns(d, declared);
  };
  const queueCounts = makeQueueCounts({
    store: storage.tasks, tasks, wakes,
    withQueues: () => steps.declaredWorkflows().filter((d) => d.item !== null || runsAreTasks(d.name)).map((d) => d.name),
  });
  /**
   * Every workflow's limits now, by name, in one read: what a page's controls show. Every workflow has a run limit
   * (`steps.ts` `runLimitOf`), none meaning no limit; only one its budget keeps going has an agents' limit. Empty where no
   * store is read (a test).
   */
  const limitsNow = (): Effect.Effect<Readonly<Record<string, NonNullable<WorkflowView['limits']>>>, StorageError> =>
    Effect.map(storage.budgets.storedLimits(), (stored) => (stored === null ? {} : Object.fromEntries(steps.declaredWorkflows().map((d) => {
      const limits = stored.get(d.name) ?? { agents: 0, runs: null };
      return [d.name, { agents: keptRunningByItsBudget(d) ? limits.agents : null, runs: runLimitOf(d, limits), runsSet: limits.runs !== null, agentsSet: stored.has(d.name) }] as const;
    }))));

  /** Each source file's text, read again only when the file changed: a page's links name the line a definition is on now. */
  const texts = new Map<string, { readonly changed: number; readonly text: string } | null>();
  const locate = (s: { readonly path: string; readonly anchor: string }): number | null => {
    const file = path.join(project.sourceRoot, s.path);
    try {
      const changed = fs.statSync(file).mtimeMs;
      if (texts.get(s.path)?.changed !== changed) texts.set(s.path, { changed, text: fs.readFileSync(file, 'utf8') });
    } catch {
      texts.set(s.path, null);
    }
    const text = texts.get(s.path)?.text;
    const at = text === undefined ? -1 : text.indexOf(s.anchor);
    return text === undefined || at < 0 ? null : text.slice(0, at).split('\n').length;
  };

  /**
   * Every workflow as a dashboard shows it before one is opened, read now (`views/workflows-view.ts` `buildWorkflowsView`).
   */
  const view = (r: { readonly now: number; readonly top: string }): Effect.Effect<WorkflowsView, StorageError> => Effect.gen(function* () {
    const limits = yield* limitsNow();
    return yield* buildWorkflowsView({ declared: steps.declaredWorkflows(), app: appSettings, stored: yield* storage.budgets.storedSettings(), top: r.top, now: r.now, taskStore: storage.tasks, locate, limitsOf: (name) => limits[name] ?? null, spending: yield* spending.state(r.now) });
  });

  /** One workflow's figures over the `hours` before `now`, read from its own records (`buildWorkflowFigures`); none for one not declared. */
  const figures = (r: { readonly workflow: string; readonly now: number; readonly hours: number }): Effect.Effect<WorkflowFigures | null, StorageError> => {
    const declaration = steps.declaredWorkflows().find((d) => d.name === r.workflow);
    // The workflows whose runs start it as a step (`defineSubWorkflow`), and the step's name in each: their tasks pass through it.
    const asAStepOf = steps.declaredWorkflows().flatMap((p) => p.steps().flatMap((s) => (s.workflow === r.workflow && s.runsOnItsOwnTrigger !== true ? [{ workflow: p.name, step: s.name }] : [])));
    return declaration === undefined ? Effect.succeed(null) : buildWorkflowFigures({
      declaration, now: r.now, hours: r.hours, records: storage.stepRecords, engine: storage.engine, locate, asAStepOf,
      reasons: declaration.item === null && !runsAreTasks(r.workflow)
        ? Effect.succeed({ blocked: [], needingAnAgent: { reasons: [], passedOverBecause: null } })
        : Effect.map(Effect.all({ summaries: tasks.taskSummaries({ workflow: r.workflow }), noAgentFree: steps.whyNoAgentIsFree(r.workflow) }), ({ summaries, noAgentFree }) => ({
          blocked: blockedReasons(summaries),
          needingAnAgent: { reasons: needsAgentReasons(summaries), passedOverBecause: noAgentFree },
        })),
    });
  };
  /** Each step's time distribution over the current version of its workflow, held in memory (`step-times.ts`). */
  const stepTimes = makeStepTimes({
    records: storage.stepRecords, engine: storage.engine, versionOf: steps.versionOf,
    stepsOf: (workflow) => steps.declaredWorkflows().find((d) => d.name === workflow)?.steps().map((s) => s.name) ?? [],
  });
  /** Retention (`retention.ts`): what the platform's own workflow Retention runs to delete the records its workflows keep no longer. */
  const retention = makeRetention({
    declared: steps.declaredWorkflows, app: appSettings, stored: storage.budgets.storedSettings, records: storage.stepRecords, tasks: storage.tasks, engine: storage.engine,
    queueChanged: (workflow) => queueCounts.changed(workflow),
  });
  /**
   * THE PLATFORM'S OWN WORKFLOWS (`system-workflows.ts`), defined here, before the app defines any of its own: the app's
   * engine runs `system.layer`, and its scheduler starts each of `system.workflows` on its schedule.
   */
  const system = makeSystemWorkflows<R>({ define: oneStepSystemWorkflow, retention, schedules: project.systemSchedules });
  /** The settings every workflow and step inherits (`settings.ts`), over every workflow declared now and the app's. */
  const settings = {
    /** An agent step's model and where it is set: set in code alone, so read at once. */
    model: (r: { readonly workflow: string; readonly step: string }): Effective<string | null> =>
      stepSetting({ declared: steps.declaredWorkflows(), app: appSettings, stored: [] }, { ...r, name: 'model' }),
    /** Every setting now, the retention settings set while the app runs read from the store first. */
    now: (): Effect.Effect<SettingsNow, StorageError> => Effect.map(storage.budgets.storedSettings(), (stored): SettingsNow => {
      const tree: SettingsTree = { declared: steps.declaredWorkflows(), app: appSettings, stored };
      return { ofStep: (r) => stepSetting(tree, r), ofWorkflow: (r) => workflowSetting(tree, r) };
    }),
    /**
     * WHY A CHANGE A PAGE ASKS FOR IS REFUSED, none where the project may store it (`storage/budgets.ts`
     * `SET_WORKFLOW_SETTING_SQL`): a retention setting, at a level declared now, to a good value or none (the code's).
     */
    changeRefusal: (c: { readonly level: SettingLevel; readonly name: string; readonly value: number | null }): string | null => {
      const name = RUNTIME_SETTINGS.find((n) => n === c.name);
      if (name === undefined) return `${c.name} is no setting a page sets: only ${RUNTIME_SETTINGS.join(' and ')}`;
      if (c.level.kind !== 'app') {
        const { level } = c;
        const d = steps.declaredWorkflows().find((x) => x.name === level.workflow);
        if (d === undefined) return `no workflow ${level.workflow} is declared`;
        if (level.kind === 'step' && !d.steps().some((s) => s.name === level.step)) return `${d.name} has no step ${level.step}`;
      }
      return c.value === null ? null : settingValueRefusal(name, c.value);
    },
  };
  return { project, storage, wakes, stepFiles, stepUsage, tasks, steps, view, figures, limitsNow, queueCounts, spending, stepTimes, retention, system, settings };
};

export type WorkflowPlatform<R> = ReturnType<typeof createWorkflowPlatform<R>>;
