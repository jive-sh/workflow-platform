/**
 * EACH STEP'S TIME DISTRIBUTION OVER THE CURRENT VERSION OF ITS WORKFLOW, FROM EVERY TASK'S DATA. Alex, 2026-11-21: "it must
 * be drawn via every task's data"; "one point is (time taken, number of tasks with that time taken)".
 *
 * ONE VALUE PER TASK PER RUN: the task's whole time in the step within that run, every call of it added up (Write C's 1 to 3
 * variants for one function are one value). A record's task is its item (`subject`), or its run where it names none; a batch
 * record counts each item by its own part (`step_functions`). A value counts once the run has left the step (a record of
 * another step is newer, or the run has ended) and none of its calls is open; a run that comes back to the step shows the
 * value again, larger, once it leaves again.
 *
 * HELD IN MEMORY, NEVER SCANNED FOR A PAGE: a workflow's records of its current version (`steps.ts` `versionOf`) are read
 * once through their index (`step_runs_by_version`), then each refresh reads only the records written since and the ones
 * still open, by id. Where the current version has no value yet, the previous version's are read once and shown as that.
 */
import { Effect } from 'effect';
import type { EngineRecords } from './storage/engine-records';
import type { StepRecords, TimedPart, TimedRecord } from './storage/step-records';
import type { StorageError } from './storage/storage-error';
import type { WorkflowVersion } from './steps';

/** One step's values: each task's time in it, seconds to 0.1, fastest first. */
export interface StepValues {
  readonly step: string;
  readonly values: ReadonlyArray<number>;
}

/** Every step's values of one version of a workflow. */
export interface VersionTimes {
  readonly version: string;
  readonly steps: ReadonlyArray<StepValues>;
}

/** What a page draws each step's distribution from (`WorkflowsDashboard`). */
export interface StepTimes extends VersionTimes {
  readonly workflow: string;
  /** When the newest file of the current version last changed, unix seconds. */
  readonly since: number;
  /** Where the current version has no value yet: the previous version's, and when its newest record started. */
  readonly previous: (VersionTimes & { readonly at: number }) | null;
}

/**
 * EACH STEP'S VALUES FROM ITS RECORDS: one per task per run, its calls added up, counted once the run has left the step and
 * none of its calls is open. `unfinished` is the runs still going. Pure, so it is tested alone.
 */
export const taskTimes = (input: {
  readonly records: ReadonlyArray<TimedRecord>;
  readonly parts: ReadonlyArray<TimedPart>;
  readonly unfinished: ReadonlySet<string>;
}): ReadonlyMap<string, ReadonlyArray<number>> => {
  const newest = new Map<string, TimedRecord>();
  for (const r of input.records) if ((newest.get(r.run)?.id ?? -1) < r.id) newest.set(r.run, r);
  const partsOf = new Map<number, TimedPart[]>();
  for (const p of input.parts) partsOf.set(p.stepRun, [...(partsOf.get(p.stepRun) ?? []), p]);
  const groups = new Map<string, { readonly run: string; readonly step: string; seconds: number; open: boolean }>();
  const add = (r: TimedRecord, task: string, started: number, ended: number | null) => {
    const key = `${r.run}\u0000${r.step}\u0000${task.toLowerCase()}`;
    const g = groups.get(key) ?? { run: r.run, step: r.step, seconds: 0, open: false };
    if (ended === null) g.open = true;
    else g.seconds += Math.max(0, ended - started);
    groups.set(key, g);
  };
  for (const r of input.records) {
    const parts = r.scope === 'functions' ? partsOf.get(r.id) : undefined;
    if (parts !== undefined && parts.length > 0) for (const p of parts) add(r, p.subject, p.started, p.ended);
    else add(r, r.subject ?? r.run, r.started, r.ended);
  }
  const values = new Map<string, number[]>();
  for (const g of groups.values()) {
    const left = !input.unfinished.has(g.run) || newest.get(g.run)?.step !== g.step;
    if (g.open || !left) continue;
    values.set(g.step, [...(values.get(g.step) ?? []), Math.round(g.seconds * 10) / 10]);
  }
  for (const v of values.values()) v.sort((a, b) => a - b);
  return values;
};

/** A version's records held: by id, with each batch record's parts, and the newest id read of every workflow's. */
interface Held {
  readonly version: string;
  readonly records: Map<number, TimedRecord>;
  readonly parts: Map<number, ReadonlyArray<TimedPart>>;
  newestId: number;
}

export const makeStepTimes = (deps: {
  readonly records: Pick<StepRecords, 'versionRecords' | 'recordsSince' | 'previousVersion'>;
  readonly engine: Pick<EngineRecords, 'unfinishedRuns'>;
  readonly versionOf: (workflow: string) => WorkflowVersion;
  /** A workflow's steps, in their declared order. */
  readonly stepsOf: (workflow: string) => ReadonlyArray<string>;
}) => {
  const held = new Map<string, Held>();
  const previous = new Map<string, { readonly version: string; readonly at: number; readonly held: Held } | null>();

  const hold = (r: { readonly workflow: string; readonly version: string }): Effect.Effect<Held, StorageError> =>
    Effect.map(deps.records.versionRecords(r), (read) => ({
      version: r.version,
      records: new Map(read.records.map((x) => [x.id, x])),
      parts: groupParts(read.parts),
      newestId: read.newestId,
    }));

  /** Reads the records written since, and those still open again, into what is held. */
  const refresh = (workflow: string, h: Held): Effect.Effect<void, StorageError> => Effect.gen(function* () {
    const open = [...h.records.values()].filter((x) => x.ended === null).map((x) => x.id);
    const read = yield* deps.records.recordsSince({ after: h.newestId, again: open });
    for (const x of read.records) {
      h.newestId = Math.max(h.newestId, x.id);
      if (x.workflow === workflow && x.version === h.version) h.records.set(x.id, x);
    }
    for (const [id, parts] of groupParts(read.parts)) h.parts.set(id, parts);
  });

  const valuesOf = (workflow: string, h: Held, unfinished: ReadonlySet<string>): ReadonlyArray<StepValues> => {
    const byStep = taskTimes({ records: [...h.records.values()], parts: [...h.parts.values()].flat(), unfinished });
    const declared = deps.stepsOf(workflow);
    return [...declared, ...[...byStep.keys()].filter((s) => !declared.includes(s))].map((step) => ({ step, values: byStep.get(step) ?? [] }));
  };

  /** A workflow's step times now: its current version's values, and the previous version's where the current has none. */
  const timesOf = (workflow: string): Effect.Effect<StepTimes, StorageError> => Effect.gen(function* () {
    const current = deps.versionOf(workflow);
    const known = held.get(workflow);
    const h = known !== undefined && known.version === current.version ? known : yield* hold({ workflow, version: current.version });
    if (h !== known) held.set(workflow, h);
    else yield* refresh(workflow, h);
    const unfinished = new Set((yield* deps.engine.unfinishedRuns()).map((u) => u.run));
    const steps = valuesOf(workflow, h, unfinished);
    if (steps.some((s) => s.values.length > 0)) return { workflow, version: current.version, since: current.since, steps, previous: null };
    if (!previous.has(workflow)) {
      const before = yield* deps.records.previousVersion({ workflow, version: current.version });
      previous.set(workflow, before === null ? null : { ...before, held: yield* hold({ workflow, version: before.version }) });
    }
    const before = previous.get(workflow) ?? null;
    return {
      workflow, version: current.version, since: current.since, steps,
      previous: before === null ? null : { version: before.version, at: before.at, steps: valuesOf(workflow, before.held, unfinished) },
    };
  });

  return { timesOf };
};

const groupParts = (parts: ReadonlyArray<TimedPart>): Map<number, ReadonlyArray<TimedPart>> => {
  const out = new Map<number, TimedPart[]>();
  for (const p of parts) out.set(p.stepRun, [...(out.get(p.stepRun) ?? []), p]);
  return out;
};

export type StepTimesReader = ReturnType<typeof makeStepTimes>;
