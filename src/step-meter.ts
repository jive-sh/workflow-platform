/**
 * WHAT A STEP USES, MEASURED, so no step reports its own: Alex, 2026-11-05, "why to this day are steps not being profiled
 * by time, token usage, compute usage, all per function?". `steps.ts` holds one meter per step run, and one per item
 * in a batch step (`eachItem`), and writes their figures on the records.
 *
 *   child CPU   each process the step started, from its own usage when it exits (`startProcess`): exact.
 *   own CPU     the job runner's own CPU since the last step opened or closed, shared evenly among the steps with no
 *               agent open then. An agent step's work is in its agent's process, which is measured as a child; an item's
 *               meter takes its step's share while it runs.
 *   peak memory the largest of its processes' peaks and the runner's size while it ran.
 *   compiles    its processes labelled as compiles.
 *   files       every file changed under the paths it declared while it ran (the project's file watcher calls `fileWritten`). The system says what
 *               changed, never who changed it, so a write under no open step's paths is counted by folder instead
 *               (`undeclared_writes`): shared evenly among the open steps, it charged them with writes nothing
 *               showed were theirs: 1,982 files to one step in an hour on 2026-11-05.
 */
import type { ProcessUsage, UsageSink } from './project';
import type { StepUsed } from './storage/step-records';

/** What makes a process a compile on its step's record: its label, in one place. */
export const isCompile = (usage: ProcessUsage): boolean => usage.label.startsWith('compile');

const MB = 1024 * 1024;

export class StepMeter implements UsageSink {
  childCpuSeconds = 0;
  ownCpuSeconds = 0;
  peakBytes = 0;
  compiles = 0;
  filesWritten = 0;
  /** Items recorded under it, and how many are going now. */
  items = 0;
  itemsOpen = 0;

  constructor(
    readonly record: number | null,
    /** An agent step's own work is in its agent's process, and only its declared paths are its files. */
    readonly agent: boolean,
    readonly writes: ReadonlyArray<string>,
    readonly parent: StepMeter | null,
  ) {}

  readonly add = (u: ProcessUsage): void => {
    this.childCpuSeconds += u.cpuSeconds;
    this.peakBytes = Math.max(this.peakBytes, u.peakBytes);
    if (isCompile(u)) this.compiles += 1;
  };

  used(): StepUsed {
    return {
      childCpuSeconds: this.childCpuSeconds,
      ownCpuSeconds: this.ownCpuSeconds,
      peakMemoryMb: Math.round((this.peakBytes / MB) * 10) / 10,
      filesWritten: Math.round(this.filesWritten),
      compiles: this.compiles,
    };
  }
}

const open = new Set<StepMeter>();
let cpuAt = process.cpuUsage();

/** The meters taking a share now: a step with an item going has it in that item's meter. */
const sharing = (): ReadonlyArray<StepMeter> => [...open].filter((m) => !m.agent && m.itemsOpen === 0);

/** Shares out the runner's CPU since the last look. */
const settle = (): void => {
  const since = process.cpuUsage(cpuAt);
  cpuAt = process.cpuUsage();
  const rss = process.memoryUsage().rss;
  const those = sharing();
  for (const m of those) {
    m.ownCpuSeconds += (since.user + since.system) / 1e6 / those.length;
    m.peakBytes = Math.max(m.peakBytes, rss);
  }
};

export const meterOpened = (meter: StepMeter): void => {
  settle();
  open.add(meter);
  if (meter.parent !== null) {
    meter.parent.items += 1;
    meter.parent.itemsOpen += 1;
  }
};

/** Closes a meter: an item's figures go into its step's as well. */
export const meterClosed = (meter: StepMeter): void => {
  settle();
  open.delete(meter);
  const parent = meter.parent;
  if (parent === null) return;
  parent.itemsOpen -= 1;
  parent.childCpuSeconds += meter.childCpuSeconds;
  parent.ownCpuSeconds += meter.ownCpuSeconds;
  parent.peakBytes = Math.max(parent.peakBytes, meter.peakBytes);
  parent.compiles += meter.compiles;
  parent.filesWritten += meter.filesWritten;
};

/** Writes no open step declared, by folder (the path's first two parts), until they are stored (`takeUndeclaredWrites`). */
const undeclared = new Map<string, number>();

/** A file changed: `relative` is its path from the package's root. Counted to the open steps that declared its path, if any. */
export const fileWritten = (relative: string): void => {
  const declared = [...open].filter((m) => m.writes.some((w) => relative === w || relative.startsWith(w.endsWith('/') ? w : `${w}/`)));
  if (declared.length > 0) {
    for (const m of declared) m.filesWritten += 1 / declared.length;
    return;
  }
  const folder = relative.split('/').slice(0, 2).join('/');
  undeclared.set(folder, (undeclared.get(folder) ?? 0) + 1);
};

/** The undeclared writes since the last call, by folder. */
export const takeUndeclaredWrites = (): ReadonlyMap<string, number> => {
  const taken = new Map(undeclared);
  undeclared.clear();
  return taken;
};
