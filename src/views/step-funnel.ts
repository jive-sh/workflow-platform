/**
 * WHERE A WORKFLOW'S RUNS STOP: for each step in declared order, the runs of a window that reached it, the runs that
 * ended there without finishing, the runs that ended there finished, and the typical (median) time a run spent in it.
 * Under the step most runs stopped at, why they stopped. Pure, so it is tested alone; its inputs are the step records
 * and item outcomes of the window's runs (`StepRecords.funnelRecordsSince`) and the engine's unfinished runs.
 *
 * Alex, 2026-11-06: "per workflow to have a distribution on which step is reached in a workflow before getting stuck. Or
 * perhaps time spent on each step? … we want visibility into where current work isn't able to get past".
 *
 * A run is in the window when its first step started in it, and only its records started by `now` count. It reached a step when it has a record of that step. It
 * ended at the step of its newest record, once the engine has finished it. It finished when one of its items' recorded
 * outcomes says finished; a workflow with no item finishes a run whose last step succeeded. Every other ended run
 * stopped, for the first of: its last step's error, its item's outcome, its Pick finding nothing, an interruption.
 */
import type { RunOutcomeRow, FunnelStepRecord } from '../storage/step-records';
import type { StepDeclaration } from '../steps';
import { oneLine } from '../reasons';

export interface FunnelStep {
  readonly step: string;
  readonly agent: boolean;
  /** Runs with a record of this step. */
  readonly reached: number;
  /** Ended runs whose last step was this one, not finished. */
  readonly stopped: number;
  /** Ended runs whose last step was this one, finished. */
  readonly finished: number;
  /** The median, over runs with an ended record of it, of a run's time in it; none with none. */
  readonly medianSeconds: number | null;
  /** Whether every run that reached it stopped here and none reached the step declared after it. */
  readonly noneGotPast: boolean;
}

export interface StopReason {
  readonly reason: string;
  readonly runs: number;
}

export interface StepFunnel {
  readonly hours: number;
  /** Runs whose first step started at or after this, unix seconds, up to `now`. */
  readonly since: number;
  readonly now: number;
  readonly runs: number;
  /** Of those, not finished by the engine now. */
  readonly going: number;
  /** Its declared steps in order, then any step its records name that it no longer declares. */
  readonly steps: ReadonlyArray<FunnelStep>;
  /** The step most runs stopped at, earliest on a tie, with its commonest reasons; none when no run stopped. */
  readonly mostStopped: { readonly step: string; readonly stopped: number; readonly reasons: ReadonlyArray<StopReason>; readonly otherRuns: number } | null;
}

export interface WorkflowFunnels {
  readonly workflow: string;
  /** One per window, shortest first. */
  readonly windows: ReadonlyArray<StepFunnel>;
}

/** The windows the page offers: the last hour, and the last day. */
export const FUNNEL_WINDOW_HOURS = [1, 24] as const;

/** Reasons listed under the step most runs stopped at; the rest are counted together. */
export const TOP_STOP_REASONS = 3;

type Declared = { readonly item: string | null } & { readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'runs'>> };

/** The commonest of a run's item outcomes, so a batch run gives one reason. */
const commonest = (xs: ReadonlyArray<string>): string => {
  const counts = new Map<string, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
};

/** Why a run stopped where it did: its item's outcome first, then the reason its last step recorded (`reasons.ts`). */
const stopReason = (last: FunnelStepRecord, outcomes: ReadonlyArray<RunOutcomeRow>): string => {
  if (last.outcome === 'failure') return last.error === null ? last.reason ?? 'its step failed with no error recorded' : oneLine(last.error);
  if (outcomes.length > 0) return oneLine(commonest(outcomes.map((o) => o.outcome)));
  if (last.reason !== null && last.reason !== 'succeeded') return last.reason;
  if (last.scope === 'nothing') return 'found nothing to work on';
  if (last.outcome === 'interrupted') return 'interrupted';
  if (last.ended === null) return 'ended during the step, with no end recorded';
  return 'ended with no outcome recorded';
};

/** Rows by their run, each run's in the order given. */
const groupBy = <T extends { readonly run: string }>(rows: ReadonlyArray<T>): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(r.run);
    if (list === undefined) out.set(r.run, [r]);
    else list.push(r);
  }
  return out;
};

const median = (xs: ReadonlyArray<number>): number | null => {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** One workflow's funnel over the `hours` before `now`, from its records in that window or a wider one. */
export const stepFunnel = (input: {
  readonly declaration: Declared;
  /** This workflow's records, oldest first; runs that began before `since` are left out here. */
  readonly records: ReadonlyArray<FunnelStepRecord>;
  readonly outcomes: ReadonlyArray<RunOutcomeRow>;
  readonly unfinished: ReadonlySet<string>;
  readonly hours: number;
  readonly since: number;
  readonly now: number;
}): StepFunnel => {
  // Records are read after `now` was fixed: what started later is outside the window the page states.
  const byRun = groupBy(input.records.filter((r) => r.started <= input.now));
  const runs = [...byRun.entries()].filter(([, rs]) => Math.min(...rs.map((r) => r.started)) >= input.since);
  const outcomesOf = groupBy(input.outcomes);

  const ends = runs.filter(([run]) => !input.unfinished.has(run)).map(([run, rs]) => {
    const last = rs[rs.length - 1]!;
    const theirs = outcomesOf.get(run) ?? [];
    const finished = input.declaration.item === null ? last.outcome === 'success' : theirs.some((o) => o.finished === 1);
    return { step: last.step, finished, reason: finished ? null : stopReason(last, theirs) };
  });

  const declared = input.declaration.steps().map((s) => ({ name: s.name, agent: s.runs === 'agentic' }));
  const undeclared = [...new Set(runs.flatMap(([, rs]) => rs.map((r) => r.step)))].filter((name) => !declared.some((s) => s.name === name))
    .map((name) => ({ name, agent: runs.some(([, rs]) => rs.some((r) => r.step === name && r.agent === 1)) }));
  const counted = [...declared, ...undeclared].map((s) => {
    const timed = runs.flatMap(([, rs]) => {
      const ended = rs.filter((r) => r.step === s.name && r.ended !== null);
      return ended.length === 0 ? [] : [ended.reduce((a, r) => a + (r.ended! - r.started), 0)];
    });
    return {
      step: s.name, agent: s.agent,
      reached: runs.filter(([, rs]) => rs.some((r) => r.step === s.name)).length,
      stopped: ends.filter((e) => e.step === s.name && !e.finished).length,
      finished: ends.filter((e) => e.step === s.name && e.finished).length,
      medianSeconds: median(timed),
    };
  });
  const steps = counted.map((s, i): FunnelStep => ({
    ...s,
    noneGotPast: i < declared.length - 1 && s.reached > 0 && s.stopped === s.reached && counted[i + 1]!.reached === 0,
  }));

  const most = steps.reduce<FunnelStep | null>((best, s) => (s.stopped > 0 && (best === null || s.stopped > best.stopped) ? s : best), null);
  const mostStopped = most === null ? null : (() => {
    const counts = new Map<string, number>();
    for (const e of ends) if (e.step === most.step && e.reason !== null) counts.set(e.reason, (counts.get(e.reason) ?? 0) + 1);
    const reasons = [...counts.entries()].map(([reason, n]) => ({ reason, runs: n })).sort((a, b) => b.runs - a.runs || a.reason.localeCompare(b.reason));
    const top = reasons.slice(0, TOP_STOP_REASONS);
    return { step: most.step, stopped: most.stopped, reasons: top, otherRuns: most.stopped - top.reduce((a, r) => a + r.runs, 0) };
  })();

  return {
    hours: input.hours, since: input.since, now: input.now,
    runs: runs.length,
    going: runs.filter(([run]) => input.unfinished.has(run)).length,
    steps,
    mostStopped,
  };
};
