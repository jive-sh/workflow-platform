/**
 * THE STEP RECORDS: one record per step run, written only by the step definer (`steps.ts`): which workflow, run and step,
 * when it started and ended, how it ended, what it spent and used, and, while an agent step runs, its heartbeat. Every
 * figure about a workflow's cost and progress is a query of these.
 *
 * An interface, so where the records live is the store's business: `sqlite-store.ts` keeps them in a SQLite file. Every
 * method is an effect, so a store on a remote database answers the same calls.
 */
import type { Effect } from 'effect';
import { startAndEnd } from '../failure';
import type { ProcessIdentity } from '../project';
import type { StorageError } from './storage-error';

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
  /** For a sub-workflow step: the run it started, whose own newest record says where the work is now; absent on any other. */
  readonly childRun?: string | null;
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

/**
 * WHICH RECORDS RETENTION DELETES IN ONE CALL (`retention.ts`): one step's of a workflow, a workflow's other steps' (those no
 * longer declared included), or those of every workflow not named (none declared now).
 */
export type RecordsSelection =
  | { readonly workflow: string; readonly step: string }
  | { readonly workflow: string; readonly stepsOtherThan: ReadonlyArray<string> }
  | { readonly workflowsOtherThan: ReadonlyArray<string> };

/** A run's last step so far, for its runs that worked in the window. */
export interface LastStepNow {
  readonly workflow: string;
  readonly run: string;
  readonly step: string;
  readonly failed: boolean;
}

export interface StepRecords {
  // ------------------------------------------------------------------ written by the step definer
  /**
   * Opens a step's record. It works on what `subject` names, else on what the run last worked on, else on what the run
   * that started it as a sub-workflow works on. `resume`: the run's open record of this step and call is taken up again
   * where there is one (a sub-workflow step, run again when its workflow has ended). `version` is its workflow's version now
   * (`steps.ts` `versionOf`); the record takes its run's, the version on the run's first record, so a run resumed under newer
   * code keeps the version it started on. Null where nothing is written.
   */
  readonly openStepRun: (r: { readonly workflow: string; readonly run: string; readonly step: string; readonly call: number | null; readonly agent: boolean; readonly subject: string | null; readonly version: string; readonly resume?: true }) => Effect.Effect<number | null, StorageError>;
  /** The run a sub-workflow step started, on that step's open record: what ties a run to the run above it. */
  readonly setStepChild: (r: { readonly id: number; readonly childRun: string }) => Effect.Effect<void, StorageError>;
  /** The run at the top of the runs that started this one as a sub-workflow, with its workflow; none for a run nothing started so. */
  readonly rootOfRun: (run: string) => Effect.Effect<{ readonly run: string; readonly workflow: string } | null, StorageError>;
  readonly beatStepRun: (id: number) => Effect.Effect<void, StorageError>;
  /** What an agent step has spent so far, on its open record, as each usage arrives. */
  readonly updateStepSpend: (r: { readonly id: number; readonly spend: StepSpend; readonly model: string | null }) => Effect.Effect<void, StorageError>;
  readonly closeStepRun: (r: { readonly id: number; readonly outcome: StepOutcome; readonly reason: string | null; readonly error: string | null; readonly spend: StepSpend; readonly subject: string | null; readonly used: StepUsed; readonly scope: StepScope }) => Effect.Effect<void, StorageError>;
  /** What an open step waits on now, or null once it no longer waits. */
  readonly setStepWaiting: (r: { readonly id: number; readonly waiting: string | null }) => Effect.Effect<void, StorageError>;
  /** A pick that waited for work starts its record when it found some: the wait was not work on that item. */
  readonly restartStepRun: (id: number) => Effect.Effect<void, StorageError>;
  /** A compile a process of the step's own ran: that process cannot reach the step's meter. */
  readonly addStepCompile: (id: number) => Effect.Effect<void, StorageError>;
  /** Opens one item's part of a batch step. */
  readonly openStepItem: (r: { readonly stepRun: number; readonly subject: string }) => Effect.Effect<number | null, StorageError>;
  readonly closeStepItem: (r: { readonly id: number; readonly outcome: StepOutcome; readonly used: Pick<StepUsed, 'childCpuSeconds' | 'ownCpuSeconds' | 'peakMemoryMb' | 'compiles'> }) => Effect.Effect<void, StorageError>;
  /** The files an agent step changed (`step-files.ts`), on its one record. */
  readonly recordStepFiles: (r: { readonly id: number; readonly files: string }) => Effect.Effect<void, StorageError>;
  /** A test said an item passes while the workflow's list still holds it: a fault in that test or that list. */
  readonly recordClearedButListed: (r: { readonly workflow: string; readonly run: string; readonly item: string; readonly said: string }) => Effect.Effect<void, StorageError>;
  /** Adds files written in each folder to the hour starting at `hour`. */
  readonly recordUndeclaredWrites: (r: { readonly hour: number; readonly counts: ReadonlyMap<string, number> }) => Effect.Effect<void, StorageError>;
  /**
   * Closes every record left open by a process that has ended, `interrupted`, at its last heartbeat. A record from before
   * owners were kept is closed only if it was opened before `serviceStartedAt`. Returns how many it closed.
   */
  readonly closeStepRunsLeftOpen: (serviceStartedAt: number) => Effect.Effect<number, StorageError>;
  /**
   * DELETES THE RECORDS `select` NAMES OF RUNS THAT ENDED BEFORE `before`, each batch record's parts with it: a record goes
   * once every record of its run has ended before then, and its run is none of `keepRuns` (the engine's runs not finished).
   * Retention's one delete (`retention.ts`). How many records and parts went.
   */
  readonly deleteRecordsOfRunsEndedBefore: (r: { readonly select: RecordsSelection; readonly before: number; readonly keepRuns: ReadonlyArray<string> }) => Effect.Effect<{ readonly records: number; readonly parts: number }, StorageError>;

  // ------------------------------------------------------------------ read
  /** The file record of a run's newest try at a step. */
  readonly stepFilesOf: (r: { readonly run: string; readonly step: string }) => Effect.Effect<string | null, StorageError>;
  /** The step a run did last, and whether it failed; none before its first. A step a restart interrupted is not one. */
  readonly lastStepOf: (run: string) => Effect.Effect<{ readonly step: string; readonly failed: boolean; readonly owner: ProcessIdentity | null } | null, StorageError>;
  /**
   * The runs of a workflow an agent works for now: each with an agent step's record open and not waiting, its own or that
   * of a run under it (one a sub-workflow step of it started, at any depth). The agents it has in use.
   */
  readonly runsInAgentStep: (workflow: string) => Effect.Effect<ReadonlyArray<string>, StorageError>;
  /**
   * Whether an agent step of this run, or of a run under it at any depth, has had an agent: a record of one that is not
   * waiting for its agent, open or ended, the record `besides` left out. A step that waited and stood down keeps its wait.
   */
  readonly agentTakenUnder: (r: { readonly run: string; readonly besides: number | null }) => Effect.Effect<boolean, StorageError>;
  /** The step a run is on now, and what it works on. */
  readonly stepOfRun: (run: string) => Effect.Effect<{ readonly step: string; readonly subject: string | null; readonly started: number } | null, StorageError>;
  /** The run's newest named item. */
  readonly subjectOfRun: (run: string) => Effect.Effect<string | null, StorageError>;
  readonly clearedButListedSince: (since: number) => Effect.Effect<ReadonlyArray<{ readonly workflow: string; readonly item: string; readonly said: string; readonly times: number }>, StorageError>;
  /** Each workflow's newest finished step. */
  readonly newestStepOutcomes: () => Effect.Effect<ReadonlyMap<string, { readonly step: string; readonly outcome: string; readonly error: string | null }>, StorageError>;
  /** The newest run of a workflow: when its last step ended, and whether it spent anything. */
  readonly newestRun: (workflow: string) => Effect.Effect<{ readonly endedAt: number; readonly spent: boolean } | null, StorageError>;
  /** A workflow's newest step activity (a start, heartbeat or end) and newest step end. */
  readonly newestStepActivity: (workflow: string) => Effect.Effect<{ readonly activeAt: number | null; readonly endedAt: number | null }, StorageError>;
  /** Each run's records since `since`, added up by step and subject. With `workflow`, here and below, only that workflow's. */
  readonly stepRunsSince: (since: number, workflow?: string) => Effect.Effect<ReadonlyArray<StepRunRow>, StorageError>;
  /** What each run that began since `since` cost, all its steps added up, its processes' CPU included. */
  readonly runCostsSince: (since: number, workflow?: string) => Effect.Effect<ReadonlyArray<RunCost>, StorageError>;
  readonly agentModelsSince: (since: number) => Effect.Effect<ReadonlyArray<{ readonly model: string; readonly steps: number }>, StorageError>;
  /** When records begin; none before the first. */
  readonly stepRunsBegin: () => Effect.Effect<number | null, StorageError>;
  /** Every run with an agent step, all time: when it started and what its agent steps spent. */
  readonly agentRunsEver: (workflow?: string) => Effect.Effect<ReadonlyArray<{ readonly workflow: string; readonly run: string; readonly started: number; readonly fresh: number; readonly cacheWrite: number; readonly cacheRead: number; readonly output: number; readonly requests: number }>, StorageError>;
  readonly runOutcomesSince: (since: number, workflow?: string) => Effect.Effect<ReadonlyArray<RunOutcomeRow>, StorageError>;
  readonly undeclaredWritesSince: (since: number) => Effect.Effect<ReadonlyArray<UndeclaredWrites>, StorageError>;
  readonly itemCosts: (r: { readonly workflow: string; readonly step: string | null; readonly since: number; readonly rank?: ItemRank }) => Effect.Effect<ReadonlyArray<ItemCost>, StorageError>;
  /** What a workflow's steps declared as shared cost since `since`: charged to no item. */
  readonly sharedCosts: (r: { readonly workflow: string; readonly since: number }) => Effect.Effect<{ readonly cpuSeconds: number; readonly seconds: number; readonly compiles: number }, StorageError>;
  readonly stepFileCountsSince: (since: number) => Effect.Effect<ReadonlyArray<StepFileCount>, StorageError>;
  readonly itemHistory: (subject: string) => Effect.Effect<ReadonlyArray<ItemHistoryRow>, StorageError>;
  /** Each piece of work's step, in order; null where it is not recorded. */
  readonly stepsOfWork: (work: ReadonlyArray<{ readonly subject: string; readonly at: number; readonly stepRun: number | null }>) => Effect.Effect<ReadonlyArray<WorkStep | null>, StorageError>;
  /** When subjects begin. */
  readonly subjectsBegin: () => Effect.Effect<number | null, StorageError>;
  /** The newest record of each run named. */
  readonly newestStepRecords: (runs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<NewestStepRecord>, StorageError>;
  /** Every record of every run whose first step started at or after `since`, and those runs' item outcomes. */
  readonly funnelRecordsSince: (since: number, workflow?: string) => Effect.Effect<{ readonly records: ReadonlyArray<FunnelStepRecord>; readonly outcomes: ReadonlyArray<RunOutcomeRow> }, StorageError>;
  /** Each item's newest successful call of these steps of a workflow, newest first. */
  readonly newestCallsByItem: (r: { readonly workflow: string; readonly steps: ReadonlyArray<string> }) => Effect.Effect<ReadonlyArray<{ readonly subject: string; readonly run: string; readonly activity: string; readonly ended: number }>, StorageError>;
  /** Every step-to-step move in the window, by workflow, and each run's last step. Interrupted records are not moves. */
  readonly stepEdgesSince: (since: number, workflow?: string) => Effect.Effect<{ readonly edges: ReadonlyArray<StepEdgeTaken>; readonly lasts: ReadonlyArray<LastStepNow> }, StorageError>;
  // ------------------------------------------------------------------ read for each step's time distribution (`step-times.ts`)
  /**
   * Every record of one version of a workflow up to `newestId`, the newest record of any when it was read, through their
   * index (`step_runs_by_version`), with each batch record's parts: `recordsSince` reads on from `newestId`, so none is missed.
   */
  readonly versionRecords: (r: { readonly workflow: string; readonly version: string }) => Effect.Effect<TimedRecords & { readonly newestId: number }, StorageError>;
  /** Every record written after record `after` (by id, so only new ones are read), and these records again by id, with parts. */
  readonly recordsSince: (r: { readonly after: number; readonly again: ReadonlyArray<number> }) => Effect.Effect<TimedRecords, StorageError>;
  /** The version of a workflow other than `version` whose newest record is newest, and when that was; none where it has none. */
  readonly previousVersion: (r: { readonly workflow: string; readonly version: string }) => Effect.Effect<{ readonly version: string; readonly at: number } | null, StorageError>;
}

/** A step record as its time distribution reads it. */
export interface TimedRecord {
  readonly id: number;
  readonly workflow: string;
  readonly version: string | null;
  readonly run: string;
  readonly step: string;
  readonly subject: string | null;
  readonly started: number;
  readonly ended: number | null;
  /** 'functions' for a batch record, whose items' parts are its `TimedPart`s. */
  readonly scope: string | null;
}

/** One item's part of a batch record (`step_functions`). */
export interface TimedPart {
  readonly stepRun: number;
  readonly subject: string;
  readonly started: number;
  readonly ended: number | null;
}

export interface TimedRecords {
  readonly records: ReadonlyArray<TimedRecord>;
  readonly parts: ReadonlyArray<TimedPart>;
}
