/**
 * THE STEP RECORDS: one record per step run, written only by the step definer (`steps.ts`): which workflow, run and step,
 * when it started and ended, how it ended, what it spent and used, and, while an agent step runs, its heartbeat. Every
 * figure about a workflow's cost and progress is a query of these.
 *
 * An interface, so where the records live is the store's business: `sqlite-store.ts` keeps them in a SQLite file. Its
 * methods are synchronous because that store is; a store on a remote database would make them effects.
 */
import { startAndEnd } from '../failure';
import type { ProcessIdentity } from '../project';

/** What a step spent: input tokens by the kind the weekly limit weights differently, output tokens, compiles. */
export interface StepSpend {
  fresh: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  compiles: number;
  /** The API requests an agent step made: each reads the whole context back. */
  requests: number;
}

export const noSpend = (): StepSpend => ({ fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, compiles: 0, requests: 0 });

/** An agent step with no usage this long has a fault: every agent's first request reports it within seconds. */
export const NO_USAGE_FAULT_SECONDS = 120;
/** An agent step's heartbeat older than this means its process is gone, whatever the record says. */
export const AGENT_LIVE_SECONDS = 180;
/** How often the definer beats an agent step's record. */
export const AGENT_BEAT_MS = 30_000;

/** What a step used, as its meter measured it (`step-meter.ts`). */
export interface StepUsed {
  /** CPU of its own processes, exact. */
  readonly childCpuSeconds: number;
  /** Its share of its process's own CPU while it ran. */
  readonly ownCpuSeconds: number;
  readonly peakMemoryMb: number;
  readonly filesWritten: number;
  readonly compiles: number;
}

/**
 * What a step worked on: 'shared' (declared: work no one item owns), 'nothing' (its Pick found none, and every step after
 * it), 'none due' (a batch with no item to do), 'functions' (one part record per item: the stored word, from the first
 * project's items) or 'undeclared'.
 */
export type StepScope = 'shared' | 'nothing' | 'none due' | 'functions' | 'undeclared';

/** A failed step's error as its record keeps it: 8,000 characters, the start and the end of a longer one. */
export const stepErrorKept = (error: string): string => startAndEnd(error, { cap: 8000, end: 3000, what: 'the error' });

export type StepOutcome = 'success' | 'failure' | 'interrupted';

/** One step of one run over a window, its calls added up. */
export interface StepRunRow {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly agent: number;
  readonly calls: number;
  /** Calls not ended. */
  readonly open: number;
  readonly failed: number;
  readonly ms: number;
  readonly fresh: number;
  readonly cache_write: number;
  readonly cache_read: number;
  readonly output: number;
  readonly compiles: number;
  /** What it worked on; none on a step before its run named one. */
  readonly subject: string | null;
  readonly requests: number;
  /** When its oldest live call with no usage started; none when every live call has some. */
  readonly no_usage_since: number | null;
  readonly cpu_seconds: number;
  readonly files_written: number;
  readonly peak_memory_mb: number;
}

/**
 * WHAT ONE RUN COST: every step of it added up. `cpuSeconds` is its steps' own share of their process's CPU and all of their
 * child processes' (`childCpuSeconds`), each process measured when it exited (`step-meter.ts`).
 */
export interface RunCost {
  readonly workflow: string;
  readonly run: string;
  /** When its first step started, unix seconds. */
  readonly started: number;
  /** From its first step's start to its last step's end, or its newest heartbeat while one is open. */
  readonly seconds: number;
  /** Input tokens, fresh and cached, and output tokens. */
  readonly tokens: number;
  readonly cpuSeconds: number;
  readonly childCpuSeconds: number;
  readonly compiles: number;
  readonly peakMemoryMb: number;
  /** Whether a step of it is still open. */
  readonly going: boolean;
}

/** One item of one run, as it ended. */
export interface RunOutcomeRow {
  readonly workflow: string;
  readonly run: string;
  readonly subject: string;
  readonly outcome: string;
  readonly finished: number;
  readonly at: number;
}

/** A folder's files written in one hour that no step declared. */
export interface UndeclaredWrites {
  readonly hour: number;
  readonly folder: string;
  readonly files: number;
}

/** What to rank items by. */
export type ItemRank = 'tokens' | 'cpu' | 'seconds';

/** What one workflow's items cost since a time, optionally in one step, costliest first. */
export interface ItemCost {
  readonly subject: string;
  readonly tokens: number;
  readonly output: number;
  readonly seconds: number;
  readonly compiles: number;
  readonly cpuSeconds: number;
  readonly peakMemoryMb: number;
  /** Runs that worked on it. */
  readonly tries: number;
  readonly outcome: string | null;
  readonly finished: boolean;
}

/** A step's files written, each finished record. */
export interface StepFileCount {
  readonly workflow: string;
  readonly step: string;
  readonly started: number;
  readonly files_written: number;
}

/** One item's history, across workflows: each step of each run that worked on it. */
export interface ItemHistoryRow {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly started: number;
  readonly calls: number;
  readonly tokens: number;
  readonly output: number;
  readonly seconds: number;
  readonly compiles: number;
  readonly cpuSeconds: number;
  readonly peakMemoryMb: number;
  readonly outcome: string | null;
}

/**
 * The workflow step a piece of work on an item was done in. `recorded`: the step record stored when it was done. `matched
 * afterwards`: exactly one step of one run worked on the item while the work's time fell inside it.
 */
export interface WorkStep {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly how: 'recorded' | 'matched afterwards';
}

/** A run's newest step record: the step it is in now while that record is open, or the one it last ended. */
export interface NewestStepRecord {
  readonly run: string;
  readonly step: string;
  readonly agent: number;
  readonly started: number;
  /** None while the step is still going. */
  readonly ended: number | null;
  /** What an open step waits on, in its own words (a Pick with nothing it can claim); none while it works. */
  readonly waiting: string | null;
}

/** One step record of a run in a funnel's window, in the order written. */
export interface FunnelStepRecord {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly agent: number;
  readonly started: number;
  readonly ended: number | null;
  readonly outcome: string | null;
  readonly error: string | null;
  readonly scope: string | null;
  /** Why it ended as it did, in a line; none on a record from before reasons were kept. */
  readonly reason: string | null;
}

/** Runs that went from one step to the next, the later started in the window; `from` null where it was the run's first. */
export interface StepEdgeTaken {
  readonly workflow: string;
  readonly from: string | null;
  readonly fromFailed: boolean;
  readonly to: string;
  readonly runs: number;
}

/** A run's last step so far, for its runs that worked in the window. */
export interface LastStepNow {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly failed: boolean;
}

export interface StepRecords {
  // ------------------------------------------------------------------ written by the step definer
  /** Opens a step's record. It works on what `subject` names, else on what the run last worked on. Null where nothing is written. */
  readonly openStepRun: (r: { readonly workflow: string; readonly run: string; readonly step: string; readonly call: number | null; readonly agent: boolean; readonly subject: string | null }) => number | null;
  readonly beatStepRun: (id: number) => void;
  /** What an agent step has spent so far, on its open record, as each usage arrives. */
  readonly updateStepSpend: (r: { readonly id: number; readonly spend: StepSpend; readonly model: string | null }) => void;
  readonly closeStepRun: (r: { readonly id: number; readonly outcome: StepOutcome; readonly reason: string | null; readonly error: string | null; readonly spend: StepSpend; readonly subject: string | null; readonly used: StepUsed; readonly scope: StepScope }) => void;
  /** What an open step waits on now, or null once it no longer waits. */
  readonly setStepWaiting: (r: { readonly id: number; readonly waiting: string | null }) => void;
  /** A pick that waited for work starts its record when it found some: the wait was not work on that item. */
  readonly restartStepRun: (id: number) => void;
  /** A compile a process of the step's own ran: that process cannot reach the step's meter. */
  readonly addStepCompile: (id: number) => void;
  /** Opens one item's part of a batch step. */
  readonly openStepItem: (r: { readonly stepRun: number; readonly subject: string }) => number | null;
  readonly closeStepItem: (r: { readonly id: number; readonly outcome: StepOutcome; readonly used: Pick<StepUsed, 'childCpuSeconds' | 'ownCpuSeconds' | 'peakMemoryMb' | 'compiles'> }) => void;
  /** The files an agent step changed (`step-files.ts`), on its one record. */
  readonly recordStepFiles: (r: { readonly id: number; readonly files: string }) => void;
  /** A test said an item passes while the workflow's list still holds it: a fault in that test or that list. */
  readonly recordClearedButListed: (r: { readonly workflow: string; readonly run: string; readonly item: string; readonly said: string }) => void;
  /** Adds files written in each folder to the hour starting at `hour`. */
  readonly recordUndeclaredWrites: (r: { readonly hour: number; readonly counts: ReadonlyMap<string, number> }) => void;
  /**
   * Closes every record left open by a process that has ended, `interrupted`, at its last heartbeat. A record from before
   * owners were kept is closed only if it was opened before `serviceStartedAt`. Returns how many it closed.
   */
  readonly closeStepRunsLeftOpen: (serviceStartedAt: number) => number;

  // ------------------------------------------------------------------ read
  /** The file record of a run's newest try at a step. */
  readonly stepFilesOf: (r: { readonly run: string; readonly step: string }) => string | null;
  /** The step a run did last, and whether it failed; none before its first. A step a restart interrupted is not one. */
  readonly lastStepOf: (run: string) => { readonly step: string; readonly failed: boolean; readonly owner: ProcessIdentity | null } | null;
  /** The runs of a workflow with an agent step's record open now: the agents it has in use. */
  readonly runsInAgentStep: (workflow: string) => ReadonlyArray<string>;
  /** The step a run is on now, and what it works on. */
  readonly stepOfRun: (run: string) => { readonly step: string; readonly subject: string | null; readonly started: number } | null;
  /** The run's newest named item. */
  readonly subjectOfRun: (run: string) => string | null;
  readonly clearedButListedSince: (since: number) => ReadonlyArray<{ readonly workflow: string; readonly item: string; readonly said: string; readonly times: number }>;
  /** Each workflow's newest finished step. */
  readonly newestStepOutcomes: () => ReadonlyMap<string, { readonly step: string; readonly outcome: string; readonly error: string | null }>;
  /** The newest run of a workflow: when its last step ended, and whether it spent anything. */
  readonly newestRun: (workflow: string) => { readonly endedAt: number; readonly spent: boolean } | null;
  /** A workflow's newest step activity (a start, heartbeat or end) and newest step end. */
  readonly newestStepActivity: (workflow: string) => { readonly activeAt: number | null; readonly endedAt: number | null };
  readonly stepRunsSince: (since: number) => ReadonlyArray<StepRunRow>;
  /** What each run that began since `since` cost, all its steps added up, its processes' CPU included. */
  readonly runCostsSince: (since: number) => ReadonlyArray<RunCost>;
  readonly agentModelsSince: (since: number) => ReadonlyArray<{ readonly model: string; readonly steps: number }>;
  /** When records begin; none before the first. */
  readonly stepRunsBegin: () => number | null;
  /** Every run with an agent step, all time: when it started and what its agent steps spent. */
  readonly agentRunsEver: () => ReadonlyArray<{ readonly workflow: string; readonly run: string; readonly started: number; readonly fresh: number; readonly cacheWrite: number; readonly cacheRead: number; readonly output: number; readonly requests: number }>;
  readonly runOutcomesSince: (since: number) => ReadonlyArray<RunOutcomeRow>;
  readonly undeclaredWritesSince: (since: number) => ReadonlyArray<UndeclaredWrites>;
  readonly itemCosts: (r: { readonly workflow: string; readonly step: string | null; readonly since: number; readonly rank?: ItemRank }) => ReadonlyArray<ItemCost>;
  /** What a workflow's steps declared as shared cost since `since`: charged to no item. */
  readonly sharedCosts: (r: { readonly workflow: string; readonly since: number }) => { readonly cpuSeconds: number; readonly seconds: number; readonly compiles: number };
  readonly stepFileCountsSince: (since: number) => ReadonlyArray<StepFileCount>;
  readonly itemHistory: (subject: string) => ReadonlyArray<ItemHistoryRow>;
  /** Each piece of work's step, in order; null where it is not recorded. */
  readonly stepsOfWork: (work: ReadonlyArray<{ readonly subject: string; readonly at: number; readonly stepRun: number | null }>) => ReadonlyArray<WorkStep | null>;
  /** When subjects begin. */
  readonly subjectsBegin: () => number | null;
  /** The newest record of each run named. */
  readonly newestStepRecords: (runs: ReadonlyArray<string>) => ReadonlyArray<NewestStepRecord>;
  /** Every record of every run whose first step started at or after `since`, and those runs' item outcomes. */
  readonly funnelRecordsSince: (since: number) => { readonly records: ReadonlyArray<FunnelStepRecord>; readonly outcomes: ReadonlyArray<RunOutcomeRow> };
  /** Each item's newest successful call of these steps of a workflow, newest first. */
  readonly newestCallsByItem: (r: { readonly workflow: string; readonly steps: ReadonlyArray<string> }) => ReadonlyArray<{ readonly subject: string; readonly run: string; readonly activity: string; readonly ended: number }>;
  /** Every step-to-step move in the window, by workflow, and each run's last step. Interrupted records are not moves. */
  readonly stepEdgesSince: (since: number) => { readonly edges: ReadonlyArray<StepEdgeTaken>; readonly lasts: ReadonlyArray<LastStepNow> };
}
