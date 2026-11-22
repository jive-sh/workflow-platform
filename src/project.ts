/**
 * WHAT A PROJECT TELLS THE PLATFORM ABOUT ITSELF: the facts no generic code can know. Everything else (how a step is
 * measured, how a task is queued, when a waiting Pick wakes) is the platform's.
 */
import type { Effect } from 'effect';
import type { StorageError } from './storage/storage-error';
import type { InheritedSettings } from './settings';
import type { SystemSchedule, SystemWorkflowName } from './system-workflows';

/** A process, by its pid and the second it started (as `ps` reports it), so a reused pid is never taken for it. */
export interface ProcessIdentity {
  readonly pid: number;
  readonly startedAt: number;
}

/** What one process a step started used, as the project's process starter measures it when the process exits. */
export interface ProcessUsage {
  readonly label: string;
  readonly cpuSeconds: number;
  readonly peakBytes: number;
}

/** Where a process's usage goes: the step it ran for. `record` also tells a child process which step record it works for. */
export interface UsageSink {
  readonly record: number | null;
  readonly add: (usage: ProcessUsage) => void;
}

/** A short command run at once, outside any CPU limit's queue (`ps`, `diff3`). */
export type RunLightNow = (
  command: ReadonlyArray<string>,
  options?: { readonly env?: Record<string, string> },
) => { readonly code: number; readonly stdout: string; readonly stdoutBytes: Uint8Array; readonly stderr: string };

/** Texts stored by their content hash: a task note's change and new input name theirs. */
export interface TextStore {
  /** Stores `text` and returns its hash; storing it again changes nothing. */
  readonly write: (text: string) => string;
  /** The text stored under `sha`, checked against it; throws when there is none. */
  readonly read: (sha: string) => string;
}

/** The project's working tree, as a step's changed files are read from it (`step-files.ts`). */
export interface ProjectTree {
  /** The folder every path is relative to: the checkout. */
  readonly root: string;
  /** Where step snapshots of the tree are kept. */
  readonly snapshots: string;
  /** Paths, from `root`, that are the project's own output rather than anyone's edit. */
  readonly notTree: ReadonlyArray<string>;
}

/**
 * THE ONE CPU LIMIT FOR EVERYTHING THE PROJECT STARTS: its workflows' processes, its own long-running processes and its
 * agents' commands. The project runs it (a process starter that holds a slot from start to exit, admitting new work only
 * while what the project uses, as measured, leaves room); the platform reads it, to say where the project stands.
 */
export interface CpuLimit {
  /** The most cores the project may use at once. */
  readonly limit: () => number;
  /** The newest reading of what the project used, in cores, and how many slots were held and waiting; none before the first. */
  readonly newestUse: () => { readonly at: number; readonly cores: number; readonly held: number; readonly waiting: number } | null;
}

/** One good reading of the week the project's agents spend from, as its account reports it. */
export interface WeekUsageReading {
  /** How much of the week is used, in percent. */
  readonly usedPercent: number;
  /** When it was read, unix seconds. */
  readonly readAt: number;
  /** When the week starts again, unix seconds; none where the account does not say. */
  readonly resetsAt: number | null;
}

/** What the project knows of its week now: its newest good reading, and a read that failed after it. */
export interface WeekUsageNow {
  /** The newest reading that succeeded, however old; none before the first. */
  readonly good: WeekUsageReading | null;
  /** The newest read, where it failed after that one: when, and why in words. */
  readonly failedSince: { readonly at: number; readonly error: string } | null;
}

/**
 * THE WEEK THE PROJECT'S AGENTS SPEND FROM, as the project reads it: the one figure the spending limit judges
 * (`spending-limit.ts`). The project reads it however it reads its account; the platform never asks the account itself.
 */
export interface WeekUsage {
  readonly now: () => Effect.Effect<WeekUsageNow, StorageError>;
  /** How old a good reading may be before a page calls it stale: the project's time between readings, and its margin. */
  readonly staleAfterSeconds: number;
}

export interface WorkflowProject {
  /** The folder a workflow's or step's source link is relative to. */
  readonly sourceRoot: string;
  readonly tree: ProjectTree;
  readonly texts: TextStore;
  readonly runLightNow: RunLightNow;
  /** This process, and whether another is still alive. */
  readonly processes: {
    readonly thisProcess: () => ProcessIdentity;
    readonly isAlive: (process: ProcessIdentity) => boolean;
  };
  /**
   * The variable that tells a process a step started which step record it works for, so its compiles reach that record
   * (`step-usage.ts`).
   */
  readonly stepRecordVariable: string;
  /** A failure that says nothing about the work and is waited out: a step retries on it (a locked database). */
  readonly isTransientFailure: (failure: unknown) => boolean;
  readonly cpu: CpuLimit;
  /**
   * The week its agents spend from, where it reads one: the spending limit holds its agent steps by it
   * (`spending-limit.ts`). A project that gives none has no spending limit.
   */
  readonly weekUsage?: WeekUsage;
  /**
   * THE APP'S PLATFORM-WIDE SETTINGS: what every workflow and step inherits, the platform's own included, where nothing
   * below sets its own (`settings.ts`), over the platform's defaults. Given once, here.
   */
  readonly settings?: InheritedSettings;
  /**
   * How often each of the platform's own workflows runs, where not its default (`system-workflows.ts`). Its steps are the
   * platform's; its schedule here and its run limit in the limits table are the app's.
   */
  readonly systemSchedules?: Readonly<Partial<Record<SystemWorkflowName, SystemSchedule>>>;
}
