/**
 * EVERY WORKFLOW OF A PROJECT AS ITS DASHBOARD SHOWS IT: by phase, each workflow with its steps and their cost over a window,
 * its step graph with the window's runs on it, where its runs stopped and why (its step funnel), its queue's buckets and
 * its limits. Built from the declarations and the stores alone, so any project's workflows read the same; a project adds
 * its own panels beside it. Where its runs are now (`runs-now.ts`) is read at each request, since it changes by the second.
 */
import type { SourceRef, StepDeclaration, WorkflowDeclaration } from '../steps';

/** A definition's link: its file and text, and the line that text is on now; none when the text is no longer in the file. */
export interface SourceLink extends SourceRef {
  readonly line: number | null;
}
import { Effect } from 'effect';
import type { StorageError } from '../storage/storage-error';
import type { EngineRecords } from '../storage/engine-records';
import type { FunnelStepRecord, RunCost, RunOutcomeRow, StepRecords, StepRunRow } from '../storage/step-records';
import { bucketCounts, type Bucket, type Tasks } from '../tasks';
import type { QueueCount, TaskStore } from '../storage/task-store';
import { stepFunnel, type StepFunnel } from './step-funnel';
import { workflowGraphs, type WorkflowGraph } from './step-graph';
import { pipelinePlaces, workflowFlows, type PipelinePlace, type WorkflowFlow } from './workflow-flows';

/**
 * WHAT STARTS ITS RUNS, from its declaration: its queue (a list of work, its runs kept going while it has some), its inputs
 * changing (`inputs`, in its own words), or neither, a timer or a request.
 */
export type StartsOn =
  | { readonly kind: 'queue' }
  | { readonly kind: 'inputs'; readonly says: string }
  | { readonly kind: 'timer or request' };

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
  readonly agent: boolean;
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

export interface WorkflowView {
  readonly name: string;
  readonly phase: string;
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
  readonly limits: { readonly agents: number | null; readonly runs: number | null; readonly runsSet: boolean } | null;
  /** Why it is paused; none while it is not. */
  readonly paused: string | null;
  readonly steps: ReadonlyArray<StepView>;
  /** Its steps' costs added up. */
  readonly total: StepCost;
  readonly graph: WorkflowGraph;
  readonly funnel: StepFunnel;
  /** What a run of it costs, its processes included. */
  readonly runCosts: RunCosts;
  /** What its runs gave in the window, and in the window before it: the trend. */
  readonly yields: { readonly now: Yield; readonly before: Yield };
  /** Its tasks by bucket; none for a workflow with no item. */
  readonly queue: Readonly<Record<Bucket, number>> | null;
  /** What starts its runs. */
  readonly startsOn: StartsOn;
  /** The workflows whose results become its tasks, as declared (`fedBy`). */
  readonly fedBy: ReadonlyArray<string>;
  /** Its place in the pipeline: what the DAG lays it out by. */
  readonly place: PipelinePlace;
}

export interface WorkflowsView {
  /** When it was built, unix seconds. */
  readonly at: number;
  readonly hours: number;
  readonly since: number;
  readonly groups: ReadonlyArray<{ readonly phase: string; readonly workflows: ReadonlyArray<WorkflowView> }>;
  /** Where work goes between workflows: the DAG's edges (`workflow-flows.ts`). */
  readonly flows: ReadonlyArray<WorkflowFlow>;
  /** Each queue's counts over the last `QUEUE_HISTORY_DAYS`, a row where one changed, oldest first. */
  readonly queueHistory: ReadonlyArray<QueueCount>;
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

type Declared = Pick<WorkflowDeclaration<string, unknown>, 'name' | 'phase' | 'description' | 'source' | 'item' | 'finishedWord' | 'graph' | 'fedBy' | 'pending' | 'inputs'> & {
  readonly steps: () => ReadonlyArray<StepDeclaration>;
};

/** The view over the `hours` before `now`, from the stores. `limitsOf` is none for a workflow no budget rules. */
export const buildWorkflowsView = (input: {
  readonly declared: ReadonlyArray<Declared>;
  /** The project's phases, in the order its page shows them; a workflow of another phase follows them. */
  readonly phases: ReadonlyArray<string>;
  readonly now: number;
  readonly hours: number;
  readonly records: StepRecords;
  readonly engine: EngineRecords;
  readonly tasks: Pick<Tasks, 'taskSummaries'>;
  /** The queues' history and the new input between workflows, from the task store. */
  readonly taskStore: Pick<TaskStore, 'queueCountsSince' | 'newInputFlows' | 'listedWaits'>;
  /** The line a definition's text is on now. */
  readonly locate: (source: SourceRef) => number | null;
  readonly limitsOf: (workflow: string) => WorkflowView['limits'];
  readonly pausedOf: (workflow: string) => string | null;
}): Effect.Effect<WorkflowsView, StorageError> => Effect.gen(function* () {
  const since = input.now - input.hours * 3600;
  const before = since - input.hours * 3600;
  const rows = yield* input.records.stepRunsSince(since);
  // The window before, for the trend: its records are those since its start, less the window's own.
  const rowsBoth = yield* input.records.stepRunsSince(before);
  const funnelRecords = yield* input.records.funnelRecordsSince(since);
  const funnelBoth = yield* input.records.funnelRecordsSince(before);
  const finishedNow = yield* input.records.runOutcomesSince(since);
  const runCosts = yield* input.records.runCostsSince(since);
  const finishedBoth = yield* input.records.runOutcomesSince(before);
  const moves = yield* input.records.stepEdgesSince(since);
  const going = new Set((yield* input.engine.unfinishedRuns()).map((u) => u.run));
  const queues = new Map(yield* Effect.forEach(input.declared.filter((d) => d.item !== null), (d) =>
    Effect.map(input.tasks.taskSummaries({ workflow: d.name }), (tasks) => [d.name, bucketCounts(tasks)] as const)));
  const graphs = new Map(workflowGraphs({ declared: input.declared, taken: moves.edges, lasts: moves.lasts, going }).map((g) => [g.workflow, g]));
  const flows = workflowFlows({ declared: input.declared, newInputs: yield* input.taskStore.newInputFlows(), waits: yield* input.taskStore.listedWaits() });
  const phases = [...input.phases, ...[...new Set(input.declared.map((d) => d.phase))].filter((p) => !input.phases.includes(p))];
  const places = new Map(pipelinePlaces({ workflows: input.declared.map((d) => ({ name: d.name, stage: d.phase })), stages: phases, flows }).map((p) => [p.workflow, p]));
  const queueHistory = yield* input.taskStore.queueCountsSince(input.now - QUEUE_HISTORY_DAYS * 86_400);

  const link = (s: SourceRef): SourceLink => ({ ...s, line: input.locate(s) });

  const workflowView = (d: Declared): WorkflowView => {
    const own = rows.filter((r) => r.workflow === d.name);
    const ownRecords = funnelRecords.records.filter((r) => r.workflow === d.name);
    const declaredSteps = d.steps();
    const onlyInRecords = [...new Set(own.map((r) => r.step))].filter((s) => !declaredSteps.some((x) => x.name === s));
    const steps: ReadonlyArray<StepView> = [
      ...declaredSteps.map((s) => ({ name: s.name, agent: s.agent, description: s.description, source: link(s.source), declared: true, cost: costOf(own.filter((r) => r.step === s.name)), endings: endingsOf(ownRecords.filter((r) => r.step === s.name)) })),
      ...onlyInRecords.map((name) => ({ name, agent: own.some((r) => r.step === name && r.agent === 1), description: 'no longer declared', source: link(d.source), declared: false, cost: costOf(own.filter((r) => r.step === name)), endings: endingsOf(ownRecords.filter((r) => r.step === name)) })),
    ];
    const funnel = stepFunnel({
      declaration: d, records: ownRecords, outcomes: funnelRecords.outcomes.filter((o) => o.workflow === d.name),
      unfinished: going, hours: input.hours, since, now: input.now,
    });
    const funnelBefore = stepFunnel({
      declaration: d, records: funnelBoth.records.filter((r) => r.workflow === d.name), outcomes: funnelBoth.outcomes.filter((o) => o.workflow === d.name),
      unfinished: going, hours: input.hours, since: before, now: since,
    });
    const costNow = costOf(own) ?? NO_COST;
    const costBoth = costOf(rowsBoth.filter((r) => r.workflow === d.name)) ?? NO_COST;
    const finished = (outcomes: ReadonlyArray<RunOutcomeRow>) => outcomes.filter((o) => o.workflow === d.name && o.finished === 1).length;
    return {
      steps,
      funnel,
      runCosts: runCostsOf(runCosts.filter((c) => c.workflow === d.name)),
      yields: {
        now: yieldOf({ runs: funnel.runs, finished: finished(finishedNow), tokens: costNow.inputTokens + costNow.outputTokens, compiles: costNow.compiles }),
        before: yieldOf({
          runs: funnelBefore.runs, finished: finished(finishedBoth) - finished(finishedNow),
          tokens: costBoth.inputTokens + costBoth.outputTokens - (costNow.inputTokens + costNow.outputTokens), compiles: costBoth.compiles - costNow.compiles,
        }),
      },
      name: d.name, phase: d.phase, description: d.description, source: link(d.source), item: d.item, finishedWord: d.finishedWord,
      usesAgents: declaredSteps.some((s) => s.agent),
      limits: input.limitsOf(d.name),
      paused: input.pausedOf(d.name),
      total: steps.reduce((t, s) => (s.cost === null ? t : addCosts(t, s.cost)), NO_COST),
      graph: graphs.get(d.name)!,
      queue: queues.get(d.name) ?? null,
      startsOn: d.pending !== undefined ? { kind: 'queue' } : d.inputs !== undefined ? { kind: 'inputs', says: d.inputs.says } : { kind: 'timer or request' },
      fedBy: d.fedBy ?? [],
      place: places.get(d.name)!,
    };
  };

  return {
    at: input.now, hours: input.hours, since,
    groups: phases.map((phase) => ({ phase, workflows: input.declared.filter((d) => d.phase === phase).map(workflowView) })).filter((g) => g.workflows.length > 0),
    flows,
    queueHistory,
  };
});
