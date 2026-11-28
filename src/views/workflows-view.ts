/**
 * A PROJECT'S WORKFLOWS AS ITS DASHBOARD SHOWS THEM, READ FROM THE RECORDS AT EACH REQUEST, in two readings:
 *
 *   every workflow   what it is, its steps with their kinds, its limits, and its tasks by status with their history
 *                    (`buildWorkflowsView`): what a page shows before a workflow is opened, a few small readings.
 *   one workflow     its steps and their cost over a window, its step graph with the window's runs on it, and where its
 *                    runs stopped and why (`buildWorkflowFigures`): read from its own records when a page opens it.
 *
 * Built whole and stored by a job every 5 minutes, the two were one view: 5.7 s of reading on a busy machine, 4.4 s of it
 * three scans of every step record for figures only an opened workflow shows, and a page up to 5 minutes old (2026-11-17).
 * Built from the declarations and the stores alone, so any project's workflows read the same; a project adds its own
 * panels beside it. Where its runs are now (`runs-now.ts`) is read at each request too.
 */
import { isMadeOfWorkflows, startedAsSteps, stepKindOf, stepUsesAnAgent, tasksAreRuns, type SourceRef, type StepDeclaration, type StepKind, type StepRuns, type WorkflowDeclaration } from '../steps';
import { appSetting, stepSetting, storedAt, workflowSetting, type Effective, type InheritedSettings, type SettingLevel, type SettingName, type SettingsTree, type SettingValues, type StoredSetting } from '../settings';

/** How long records are kept and the fewest runs kept however old, each with where it is set (`settings.ts`). */
export interface RetentionSettings {
  readonly days: Effective<number>;
  readonly atLeastRuns: Effective<number>;
  /** Whether a value of each is set at this level while the app runs, so a page can put it back to the code's. */
  readonly storedHere: { readonly days: boolean; readonly atLeastRuns: boolean };
}

/** A definition's link: its file and text, and the line that text is on now; none when the text is no longer in the file. */
export interface SourceLink extends SourceRef {
  readonly line: number | null;
}
import { Effect } from 'effect';
import type { StorageError } from '../storage/storage-error';
import type { SpendingLimitState } from '../spending-limit';
import { QUEUED_NEEDING_AN_AGENT } from '../queue-counts';
import type { EngineRecords } from '../storage/engine-records';
import type { FunnelStepRecord, RunCost, RunOutcomeRow, StepRecords, StepRunRow } from '../storage/step-records';
import { TASK_STATUSES, type BlockedReason, type TaskStatus } from '../tasks';
import type { QueueCount, TaskStore } from '../storage/task-store';
import { stepFunnel, type StepFunnel } from './step-funnel';
import { workflowGraphs, type WorkflowGraph } from './step-graph';

/**
 * WHAT STARTS ITS RUNS, from its declaration: its queue (a list of work, its runs kept going while it has some), its inputs
 * changing (`inputs`, in its own words), or neither, a timer or a request.
 */
export type StartsOn =
  | { readonly kind: 'queue' }
  | { readonly kind: 'inputs'; readonly says: string }
  | { readonly kind: 'timer or request' }
  /** It runs only as a step of the workflows named (`defineSubWorkflow`). */
  | { readonly kind: 'a step'; readonly of: ReadonlyArray<string> }
  /** Its steps are workflows on their own triggers (`steps.ts` `isMadeOfWorkflows`): it has no runs of its own. */
  | {
    readonly kind: 'its steps';
    /** The workflow of the step that does its main work (`WorkflowDeclaration.mainStep`), whose tasks its box shows; none where it names none. */
    readonly mainStep: string | null;
  };

/** How long the queues' history reaches back. */
export const QUEUE_HISTORY_DAYS = 7;

/** What one step of a workflow cost over the window, from its records: none for a step with no record in it. */
export interface StepCost {
  /** Its records in the window: one per call. */
  readonly calls: number;
  readonly failed: number;
  /** Calls still going. */
  readonly open: number;
  readonly seconds: number;
  /** Input tokens, fresh and cached. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cpuSeconds: number;
  readonly compiles: number;
  /** Items it worked on, by the records' subjects. */
  readonly items: number;
}

export interface StepView {
  readonly name: string;
  /** How it runs (`StepRuns`); none for a sub-workflow step, and for one no longer declared that no agent ran. */
  readonly runs: StepRuns | null;
  readonly description: string;
  readonly source: SourceLink;
  /** Whether its declaration lists it; a step only the records name is no longer declared. */
  readonly declared: boolean;
  readonly cost: StepCost | null;
  /** How its records in the window ended and why (`reasons.ts`), commonest first, the rest added up as one. */
  readonly endings: ReadonlyArray<StepEnding>;
}

/** How many of a step's records ended one way, for one reason. */
export interface StepEnding {
  readonly outcome: string;
  readonly reason: string;
  readonly records: number;
}

/** What a workflow's runs gave over a window: items finished, and per run, per million tokens and per compile. */
export interface Yield {
  readonly runs: number;
  readonly finished: number;
  readonly tokens: number;
  readonly compiles: number;
  /** None where it had no run, token or compile to divide by. */
  readonly perRun: number | null;
  readonly perMillionTokens: number | null;
  readonly perCompile: number | null;
}

/** What a run of a workflow costs, from its ended runs in the window. */
export interface RunCosts {
  /** Its runs that ended in the window. */
  readonly runs: number;
  /** The median run's cost, figure by figure; none with no run. */
  readonly median: { readonly seconds: number; readonly tokens: number; readonly cpuSeconds: number; readonly childCpuSeconds: number; readonly compiles: number } | null;
  /** Its costliest run by CPU, its processes' included. */
  readonly costliest: Pick<RunCost, 'run' | 'started' | 'seconds' | 'tokens' | 'cpuSeconds' | 'compiles'> | null;
}

const medianOf = (xs: ReadonlyArray<number>): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** A workflow's ended runs as their costs: the median run, figure by figure, and the costliest. Pure. */
export const runCostsOf = (costs: ReadonlyArray<RunCost>): RunCosts => {
  const ended = costs.filter((c) => !c.going);
  if (ended.length === 0) return { runs: 0, median: null, costliest: null };
  const costliest = ended.reduce((a, b) => (b.cpuSeconds > a.cpuSeconds ? b : a));
  return {
    runs: ended.length,
    median: {
      seconds: medianOf(ended.map((c) => c.seconds)), tokens: medianOf(ended.map((c) => c.tokens)), cpuSeconds: medianOf(ended.map((c) => c.cpuSeconds)),
      childCpuSeconds: medianOf(ended.map((c) => c.childCpuSeconds)), compiles: medianOf(ended.map((c) => c.compiles)),
    },
    costliest: { run: costliest.run, started: costliest.started, seconds: costliest.seconds, tokens: costliest.tokens, cpuSeconds: costliest.cpuSeconds, compiles: costliest.compiles },
  };
};

/** Endings listed per step; the rest are added up as one. */
export const ENDINGS_LISTED = 4;

/** A step's records as their endings, commonest first. Pure. */
export const endingsOf = (records: ReadonlyArray<Pick<FunnelStepRecord, 'outcome' | 'reason'>>): ReadonlyArray<StepEnding> => {
  const counts = new Map<string, StepEnding>();
  for (const r of records) {
    const outcome = r.outcome ?? 'going';
    const reason = r.reason ?? (r.outcome === null ? 'still going' : 'no reason recorded');
    const key = `${outcome}\u0000${reason}`;
    const was = counts.get(key);
    counts.set(key, { outcome, reason, records: (was?.records ?? 0) + 1 });
  }
  const all = [...counts.values()].sort((a, b) => b.records - a.records || a.reason.localeCompare(b.reason));
  const rest = all.slice(ENDINGS_LISTED).reduce((n, e) => n + e.records, 0);
  return [...all.slice(0, ENDINGS_LISTED), ...(rest === 0 ? [] : [{ outcome: 'other', reason: `${all.length - ENDINGS_LISTED} other endings`, records: rest }])];
};

/** A window's yield from its counts. Pure. */
export const yieldOf = (r: { readonly runs: number; readonly finished: number; readonly tokens: number; readonly compiles: number }): Yield => ({
  ...r,
  perRun: r.runs === 0 ? null : r.finished / r.runs,
  perMillionTokens: r.tokens === 0 ? null : (r.finished * 1_000_000) / r.tokens,
  perCompile: r.compiles === 0 ? null : r.finished / r.compiles,
});

/**
 * A step as a workflow's own view lists it: its kind in words (`steps.ts` `StepKind`), and for a sub-workflow the workflow
 * it opens.
 */
export interface StepSummary {
  readonly name: string;
  readonly kind: StepKind;
  /** How it runs; none for a sub-workflow step, whose own steps say theirs. */
  readonly runs: StepRuns | null;
  readonly description: string;
  /** For a sub-workflow: the workflow it runs, by name; none for any other kind. */
  readonly workflow: string | null;
  /** How many days its records are kept, and where that is set (`settings.ts`); for a sub-workflow, its workflow's. */
  readonly retention: RetentionSettings;
  /** The model it runs on, and where that is set; for a sub-workflow, its workflow's; none for a step that uses no agent. */
  readonly model: Effective<string | null> | null;
}

/**
 * THE TOP OF A PROJECT IS ONE WORKFLOW, declared like any other (Alex, 2026-11-19: "decompiling an entire game is in itself
 * a workflow"): what a page enters at. Its steps are workflows, and each opens that workflow's own view.
 */
export interface TopWorkflowView {
  readonly name: string;
  readonly description: string;
  readonly steps: ReadonlyArray<StepSummary>;
}

/** A workflow as a page shows it before it is opened: what it is, its steps, its limits and its queue. */
export interface WorkflowView {
  readonly name: string;
  /** Its own steps, in order, each with its kind. */
  readonly steps: ReadonlyArray<StepSummary>;
  readonly description: string;
  readonly source: SourceLink;
  /** Its word for one item, none where it works on no single item. */
  readonly item: string | null;
  readonly finishedWord: string | null;
  readonly usesAgents: boolean;
  /**
   * Its limits: how many runs of it may go at once (`runs`, none for no limit; `runsSet` false where that is the default),
   * and, for a workflow its budget keeps going, how many of its runs may be in an agent step at once (`agents`, none for
   * any other). None where no store is read.
   */
  readonly limits: { readonly agents: number | null; readonly runs: number | null; readonly runsSet: boolean; readonly agentsSet: boolean } | null;
  /** Its tasks by status, as last counted (`queue-counts.ts`); none for a workflow with no item whose tasks are not its runs (`steps.ts` `tasksAreRuns`). */
  readonly queue: Readonly<Record<TaskStatus, number>> | null;
  /**
   * How many of its queued tasks are marked as needing an agent, as last counted (`queue-counts.ts`, `QUEUED_NEEDING_AN_AGENT`);
   * none for a workflow with no item or no agent step, where no task can be marked.
   */
  readonly queuedNeedingAnAgent: number | null;
  /** What starts its runs. */
  readonly startsOn: StartsOn;
  /** Whether it is one of the platform's own workflows (`system-workflows.ts`): its settings are the app's, its steps the platform's. */
  readonly system: boolean;
  /** Its own retention settings, as every step under it that sets none inherits them. */
  readonly retention: RetentionSettings;
}

/** Every workflow, read at the request: nothing here is stored for the page. */
export interface WorkflowsView {
  /** When it was read, unix seconds. */
  readonly at: number;
  readonly top: TopWorkflowView;
  /** The app's other workflows no workflow has as a step, by name: each is a top of its own, beside the project's. */
  readonly outermost: ReadonlyArray<string>;
  /** The platform's own workflows, by name (`system-workflows.ts`): each a top of its own, shown apart from the app's. */
  readonly system: ReadonlyArray<string>;
  /** Every workflow, in the order defined: the top's steps and theirs, at every depth, each one view. */
  readonly workflows: ReadonlyArray<WorkflowView>;
  /** Each queue's counts by status over the last `QUEUE_HISTORY_DAYS` (`historyByStatus`), a row where one changed, oldest first. */
  readonly queueHistory: ReadonlyArray<QueueCount>;
  /** The spending limit against the newest reading of the week (`spending-limit.ts`); none for a project that reads no week. */
  readonly spending: SpendingLimitState | null;
  /** The app's retention settings, above every workflow (`settings.ts`). */
  readonly appRetention: RetentionSettings;
}

/** One workflow's figures over a window, read from its own records when it is opened. */
export interface WorkflowFigures {
  readonly workflow: string;
  /** When it was read, unix seconds, and the window: the `hours` before it. */
  readonly at: number;
  readonly hours: number;
  readonly since: number;
  readonly steps: ReadonlyArray<StepView>;
  /** Its steps' costs added up. */
  readonly total: StepCost;
  readonly graph: WorkflowGraph;
  readonly funnel: StepFunnel;
  /** What a run of it costs, its processes included. */
  readonly runCosts: RunCosts;
  /** What its runs gave in the window, and in the window before it: the trend. */
  readonly yields: { readonly now: Yield; readonly before: Yield };
  /** Why its blocked tasks are blocked now: a count for each reason, most tasks first (`tasks.ts` `blockedReasons`). */
  readonly blocked: ReadonlyArray<BlockedReason>;
  /**
   * Its queued tasks marked as needing an agent, a count for each reason (`tasks.ts` `needsAgentReasons`), and whether its
   * Pick passes over them now because no agent can be had, with why in words; none while one can.
   */
  readonly needingAnAgent: { readonly reasons: ReadonlyArray<BlockedReason>; readonly passedOverBecause: string | null };
  /**
   * FOR A WORKFLOW A RUN OF ANOTHER STARTS AS A STEP (`defineSubWorkflow`), THE TASKS OF EACH SUCH WORKFLOW PASSING THROUGH
   * IT: that workflow's calls of the step in the window, from its own step records, each on its item (`StepCost`); none where
   * the step was not called. Its tasks are those, counted once, under their own workflow. Empty for any other workflow.
   */
  readonly passingThrough: ReadonlyArray<{ readonly workflow: string; readonly step: string; readonly cost: StepCost | null }>;
}

const NO_COST: StepCost = { calls: 0, failed: 0, open: 0, seconds: 0, inputTokens: 0, outputTokens: 0, cpuSeconds: 0, compiles: 0, items: 0 };

const addCosts = (a: StepCost, b: StepCost): StepCost => ({
  calls: a.calls + b.calls, failed: a.failed + b.failed, open: a.open + b.open, seconds: a.seconds + b.seconds,
  inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cpuSeconds: a.cpuSeconds + b.cpuSeconds,
  compiles: a.compiles + b.compiles, items: a.items + b.items,
});

/** One step's rows (one per run, step and subject) as its cost. Pure. */
export const costOf = (rows: ReadonlyArray<StepRunRow>): StepCost | null =>
  rows.length === 0 ? null : {
    calls: rows.reduce((n, r) => n + r.calls, 0),
    failed: rows.reduce((n, r) => n + r.failed, 0),
    open: rows.reduce((n, r) => n + r.open, 0),
    seconds: rows.reduce((n, r) => n + r.ms, 0) / 1000,
    inputTokens: rows.reduce((n, r) => n + (r.fresh ?? 0) + (r.cache_write ?? 0) + (r.cache_read ?? 0), 0),
    outputTokens: rows.reduce((n, r) => n + (r.output ?? 0), 0),
    cpuSeconds: rows.reduce((n, r) => n + r.cpu_seconds, 0),
    compiles: rows.reduce((n, r) => n + (r.compiles ?? 0), 0),
    items: new Set(rows.flatMap((r) => (r.subject === null ? [] : [r.subject.toLowerCase()]))).size,
  };

type Declared = Pick<WorkflowDeclaration<unknown>, 'name' | 'description' | 'source' | 'item' | 'finishedWord' | 'graph' | 'fedBy' | 'mainStep' | 'pending' | 'items' | 'inputs' | 'retentionDays' | 'model' | 'system'> & {
  readonly steps: () => ReadonlyArray<StepDeclaration>;
};

const noTasks = (): Record<TaskStatus, number> => Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;

/**
 * The names a count was recorded under before 2026-11-19, when a task stood in one of six buckets, and the status each is
 * part of now. `queued` and `done` kept their names.
 */
const RECORDED_BEFORE: Readonly<Record<string, TaskStatus>> = { running: 'in progress', waiting: 'blocked', stuck: 'blocked', held: 'blocked' };

/**
 * THE RECORDED COUNTS (`queueCountsSince`, oldest first) AS THE FOUR STATUSES: a row for each status of each workflow where
 * its count moved. A count recorded under an older name is part of its status until the workflow has a count under the
 * four, which replaces it; one recorded under an older name after that (by code still running as the newer began) is
 * not read. Pure.
 */
export const historyByStatus = (recorded: ReadonlyArray<QueueCount>): ReadonlyArray<QueueCount> => {
  const raw = new Map<string, Map<string, number>>();
  const countedByStatus = new Set<string>();
  const last = new Map<string, number>();
  const out: QueueCount[] = [];
  recorded.forEach((row, i) => {
    const counts = raw.get(row.workflow) ?? new Map<string, number>();
    raw.set(row.workflow, counts);
    const olderName = RECORDED_BEFORE[row.bucket] !== undefined;
    if (!olderName && (row.bucket === 'in progress' || row.bucket === 'blocked') && !countedByStatus.has(row.workflow)) {
      countedByStatus.add(row.workflow);
      for (const older of Object.keys(RECORDED_BEFORE)) counts.delete(older);
    }
    if (!(olderName && countedByStatus.has(row.workflow))) counts.set(row.bucket, row.tasks);
    // Every row of one moment is one count of the workflow: its statuses are read once all of them are in.
    const next = recorded[i + 1];
    if (next !== undefined && next.workflow === row.workflow && next.at === row.at) return;
    for (const status of TASK_STATUSES) {
      const tasks = [...counts].reduce((sum, [name, n]) => sum + (name === status || RECORDED_BEFORE[name] === status ? n : 0), 0);
      const key = `${row.workflow}\u0000${status}`;
      if (last.get(key) !== tasks) out.push({ at: row.at, workflow: row.workflow, bucket: status, tasks });
      last.set(key, tasks);
    }
  });
  return out;
};

/** Each queue's newest count of queued tasks marked as needing an agent, from the recorded counts (oldest first). Pure. */
export const queuedNeedingAnAgentNow = (recorded: ReadonlyArray<QueueCount>): ReadonlyMap<string, number> =>
  new Map(recorded.filter((row) => row.bucket === QUEUED_NEEDING_AN_AGENT).map((row) => [row.workflow, row.tasks]));

/** Each queue's newest count from its history by status (`historyByStatus`), a status never counted at 0. Pure. */
export const queuesNow = (history: ReadonlyArray<QueueCount>): ReadonlyMap<string, Readonly<Record<TaskStatus, number>>> => {
  const queues = new Map<string, Record<TaskStatus, number>>();
  for (const row of history) {
    const queue = queues.get(row.workflow) ?? noTasks();
    if ((TASK_STATUSES as ReadonlyArray<string>).includes(row.bucket)) queue[row.bucket as TaskStatus] = row.tasks;
    queues.set(row.workflow, queue);
  }
  return queues;
};

/**
 * EVERY WORKFLOW AS A PAGE SHOWS IT BEFORE ONE IS OPENED, READ AT THE REQUEST: the declarations, the limits, each queue's
 * counts as last counted and their history. A few small readings of the store, so a
 * page load needs no stored copy of it. `limitsOf` is none where no store is read.
 */
export const buildWorkflowsView = (input: {
  readonly declared: ReadonlyArray<Declared>;
  /** What the app sets above every workflow (`WorkflowProject.settings`). */
  readonly app: InheritedSettings;
  /** The retention settings set while the app runs (`LimitStore.storedSettings`). */
  readonly stored: ReadonlyArray<StoredSetting>;
  readonly now: number;
  /** The queues' history, from the task store. */
  readonly taskStore: Pick<TaskStore, 'queueCountsSince'>;
  /** The line a definition's text is on now. */
  readonly locate: (source: SourceRef) => number | null;
  readonly limitsOf: (workflow: string) => WorkflowView['limits'];
  /** The project's top workflow, by name: the workflow a page enters at. */
  readonly top: string;
  readonly spending: SpendingLimitState | null;
}): Effect.Effect<WorkflowsView, StorageError> => Effect.gen(function* () {
  // A step's settings as its workflow `of` holds it; a sub-workflow's are what its workflow's own steps inherit.
  const tree: SettingsTree = { declared: input.declared, app: input.app, stored: input.stored };
  const storedHere = (level: SettingLevel): RetentionSettings['storedHere'] => ({ days: storedAt(input.stored, level, 'retentionDays') !== null, atLeastRuns: storedAt(input.stored, level, 'keepAtLeastRuns') !== null });
  const settingOf = <N extends SettingName>(of: string, s: StepDeclaration, name: N): Effective<SettingValues[N]> =>
    (s.workflow === undefined ? stepSetting(tree, { workflow: of, step: s.name, name }) : workflowSetting(tree, { workflow: s.workflow, name }));
  const stepSummary = (of: string) => (s: StepDeclaration): StepSummary => ({
    name: s.name, kind: stepKindOf(s), runs: s.runs, description: s.description, workflow: s.workflow ?? null,
    retention: { days: settingOf(of, s, 'retentionDays'), atLeastRuns: settingOf(of, s, 'keepAtLeastRuns'), storedHere: storedHere({ kind: 'step', workflow: of, step: s.name }) },
    model: stepUsesAnAgent(s) ? settingOf(of, s, 'model') : null,
  });
  // A workflow a run of another starts as a step has no runs or limits of its own; one on its own trigger has both.
  const usedAsAStep = startedAsSteps(input.declared);
  const anyStep = new Set(input.declared.flatMap((d) => d.steps().flatMap((s) => (s.workflow === undefined ? [] : [s.workflow]))));
  const recordedCounts = yield* input.taskStore.queueCountsSince(input.now - QUEUE_HISTORY_DAYS * 86_400);
  const queueHistory = historyByStatus(recordedCounts);
  const queues = queuesNow(queueHistory);
  const needingAnAgent = queuedNeedingAnAgentNow(recordedCounts);
  const workflowView = (d: Declared): WorkflowView => ({
    name: d.name, steps: d.steps().map(stepSummary(d.name)),
    description: d.description, source: { ...d.source, line: input.locate(d.source) }, item: d.item, finishedWord: d.finishedWord,
    usesAgents: d.steps().some(stepUsesAnAgent),
    // A workflow used as a step has no limit of its own to show: its starts are its parent's steps (`defineSubWorkflow`).
    limits: usedAsAStep.has(d.name) || isMadeOfWorkflows(d) ? null : input.limitsOf(d.name),
    // A workflow with no item has tasks where they are its runs (`steps.ts` `tasksAreRuns`): counted from its first run on.
    queue: d.item === null && !tasksAreRuns(d, input.declared) ? null : queues.get(d.name) ?? noTasks(),
    queuedNeedingAnAgent: d.item === null || !d.steps().some(stepUsesAnAgent) ? null : needingAnAgent.get(d.name) ?? 0,
    startsOn: usedAsAStep.has(d.name) ? { kind: 'a step', of: input.declared.filter((p) => p.steps().some((s) => s.workflow === d.name)).map((p) => p.name) }
      : isMadeOfWorkflows(d) ? { kind: 'its steps', mainStep: d.steps().find((s) => s.name === d.mainStep)?.workflow ?? null }
      : d.pending !== undefined || d.items !== undefined ? { kind: 'queue' } : d.inputs !== undefined ? { kind: 'inputs', says: d.inputs.says } : { kind: 'timer or request' },
    system: d.system === true,
    retention: { days: workflowSetting(tree, { workflow: d.name, name: 'retentionDays' }), atLeastRuns: workflowSetting(tree, { workflow: d.name, name: 'keepAtLeastRuns' }), storedHere: storedHere({ kind: 'workflow', workflow: d.name }) },
  });
  return {
    at: input.now,
    top: ((top) => ({ name: input.top, description: top?.description ?? `${input.top} is not declared`, steps: top?.steps().map(stepSummary(input.top)) ?? [] }))(input.declared.find((d) => d.name === input.top)),
    outermost: input.declared.filter((d) => d.name !== input.top && !anyStep.has(d.name) && d.system !== true).map((d) => d.name),
    system: input.declared.filter((d) => d.system === true).map((d) => d.name),
    workflows: input.declared.map(workflowView),
    queueHistory,
    spending: input.spending,
    appRetention: { days: appSetting(tree, 'retentionDays'), atLeastRuns: appSetting(tree, 'keepAtLeastRuns'), storedHere: storedHere({ kind: 'app' }) },
  };
});

/**
 * ONE WORKFLOW'S FIGURES OVER THE `hours` BEFORE `now`, READ FROM ITS OWN RECORDS when a page opens it: each step's cost and
 * endings, its step graph with the runs on each edge, where its runs stopped, what a run costs, and what its runs gave
 * against the window before.
 */
export const buildWorkflowFigures = (input: {
  readonly declaration: Declared;
  readonly now: number;
  readonly hours: number;
  readonly records: StepRecords;
  readonly engine: EngineRecords;
  /** Why its blocked tasks are blocked now, and its queued tasks marked as needing an agent, read from its tasks. */
  readonly reasons: Effect.Effect<Pick<WorkflowFigures, 'blocked' | 'needingAnAgent'>, StorageError>;
  /** The line a definition's text is on now. */
  readonly locate: (source: SourceRef) => number | null;
  /** The workflows whose runs start it as a step, and that step's name in each (`WorkflowFigures.passingThrough`). */
  readonly asAStepOf?: ReadonlyArray<{ readonly workflow: string; readonly step: string }>;
}): Effect.Effect<WorkflowFigures, StorageError> => Effect.gen(function* () {
  const d = input.declaration;
  const since = input.now - input.hours * 3600;
  const before = since - input.hours * 3600;
  const own = yield* input.records.stepRunsSince(since, d.name);
  // The window before, for the trend: its records are those since its start, less the window's own.
  const ownBoth = yield* input.records.stepRunsSince(before, d.name);
  const funnelRecords = yield* input.records.funnelRecordsSince(since, d.name);
  const funnelBoth = yield* input.records.funnelRecordsSince(before, d.name);
  const finishedNow = yield* input.records.runOutcomesSince(since, d.name);
  const finishedBoth = yield* input.records.runOutcomesSince(before, d.name);
  const runCosts = yield* input.records.runCostsSince(since, d.name);
  const moves = yield* input.records.stepEdgesSince(since, d.name);
  const going = new Set((yield* input.engine.unfinishedRuns()).map((u) => u.run));
  const link = (s: SourceRef): SourceLink => ({ ...s, line: input.locate(s) });

  const declaredSteps = d.steps();
  const onlyInRecords = [...new Set(own.map((r) => r.step))].filter((s) => !declaredSteps.some((x) => x.name === s));
  const steps: ReadonlyArray<StepView> = [
    ...declaredSteps.map((s) => ({ name: s.name, runs: s.runs, description: s.description, source: link(s.source), declared: true, cost: costOf(own.filter((r) => r.step === s.name)), endings: endingsOf(funnelRecords.records.filter((r) => r.step === s.name)) })),
    ...onlyInRecords.map((name) => ({ name, runs: own.some((r) => r.step === name && r.agent === 1) ? 'agentic' as const : null, description: 'no longer declared', source: link(d.source), declared: false, cost: costOf(own.filter((r) => r.step === name)), endings: endingsOf(funnelRecords.records.filter((r) => r.step === name)) })),
  ];
  const funnel = stepFunnel({ declaration: d, records: funnelRecords.records, outcomes: funnelRecords.outcomes, unfinished: going, hours: input.hours, since, now: input.now });
  const funnelBefore = stepFunnel({ declaration: d, records: funnelBoth.records, outcomes: funnelBoth.outcomes, unfinished: going, hours: input.hours, since: before, now: since });
  const costNow = costOf(own) ?? NO_COST;
  const costBoth = costOf(ownBoth) ?? NO_COST;
  const finished = (outcomes: ReadonlyArray<RunOutcomeRow>) => outcomes.filter((o) => o.finished === 1).length;
  return {
    workflow: d.name, at: input.now, hours: input.hours, since,
    steps,
    total: steps.reduce((t, s) => (s.cost === null ? t : addCosts(t, s.cost)), NO_COST),
    graph: workflowGraphs({ declared: [d], taken: moves.edges, lasts: moves.lasts, going })[0]!,
    funnel,
    runCosts: runCostsOf(runCosts),
    ...(yield* input.reasons),
    passingThrough: yield* Effect.forEach(input.asAStepOf ?? [], (p) => Effect.map(input.records.stepRunsSince(since, p.workflow), (rows) => ({ ...p, cost: costOf(rows.filter((r) => r.step === p.step)) }))),
    yields: {
      now: yieldOf({ runs: funnel.runs, finished: finished(finishedNow), tokens: costNow.inputTokens + costNow.outputTokens, compiles: costNow.compiles }),
      before: yieldOf({
        runs: funnelBefore.runs, finished: finished(finishedBoth) - finished(finishedNow),
        tokens: costBoth.inputTokens + costBoth.outputTokens - (costNow.inputTokens + costNow.outputTokens), compiles: costBoth.compiles - costNow.compiles,
      }),
    },
  };
});
