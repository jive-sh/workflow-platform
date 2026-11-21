/**
 * THE RUNS GOING NOW, by workflow and step: each unfinished run counted once, on the step its newest record names.
 * Pure, so it is tested alone; its inputs are the engine's unfinished runs (`EngineRecords.unfinishedRuns`) and their newest
 * step records (`StepRecords.newestStepRecords`).
 *
 * Alex, 2026-11-06: "showing current run counts for each phase and workflow and step, and then this implies a certain
 * number of agents running based on how many of the running steps involve agentic work". So a run is on an agent only
 * while the step it is in is an agent step and that step's record is still open; between steps it waits after the step
 * it last ended, and uses no agent. What was a phase is a workflow made of workflows, counted like any other.
 */
import { isSpendingLimitWait } from '../spending-limit';
import type { UnfinishedRun } from '../storage/engine-records';
import type { NewestStepRecord } from '../storage/step-records';
import { isMadeOfWorkflows, type StepDeclaration } from '../steps';

export interface StepRunsNow {
  readonly step: string;
  readonly agent: boolean;
  /** Runs whose newest record is this step, still open. */
  readonly inStep: number;
  /** Runs whose newest record is this step, ended, with no next step started. */
  readonly waitingAfter: number;
  /** When the longest of those ended this step, unix seconds; none with none waiting. */
  readonly waitingSince: number | null;
  /** What a run in it waits on, in the step's own words (a Pick with nothing it can claim); none while each works. */
  readonly waitingOn: string | null;
  /** Runs in it that the spending limit holds before their agent call (`spending-limit.ts`). */
  readonly heldBySpendingLimit: number;
}

export interface WorkflowRunsNow {
  readonly workflow: string;
  /** Every unfinished run: its steps' `inStep` and `waitingAfter`, and `notStarted`. */
  readonly runs: number;
  /** Runs an agent is working for now: those in an agent step that wait on nothing (a run waiting there for a free agent is on none). */
  readonly onAgents: number;
  /** Runs with no step record yet. */
  readonly notStarted: number;
  /** Its declared steps in order, then any step its records name that it no longer declares. */
  readonly steps: ReadonlyArray<StepRunsNow>;
}

type Declared = { readonly name: string; readonly steps: () => ReadonlyArray<Pick<StepDeclaration, 'name' | 'runs' | 'workflow' | 'runsOnItsOwnTrigger'>> };

const sum = <T>(xs: ReadonlyArray<T>, f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);

const workflowRunsNow = (d: Declared, runs: ReadonlyArray<string>, newest: ReadonlyMap<string, NewestStepRecord>): WorkflowRunsNow => {
  const records = runs.flatMap((run) => {
    const r = newest.get(run);
    return r === undefined ? [] : [r];
  });
  /**
   * Whether a run is on an agent now: its open step is an agent's and waits on none, or it is a sub-workflow step whose own
   * run is. A run inside a sub-workflow's agent step read as on no agent, on the page of the workflow above (2026-11-19).
   */
  const onAnAgent = (r: NewestStepRecord, depth = 0): boolean => {
    if (r.ended !== null) return false;
    if (r.agent === 1) return r.waiting === null;
    const under = r.childRun === undefined || r.childRun === null || depth > 8 ? undefined : newest.get(r.childRun);
    return under !== undefined && onAnAgent(under, depth + 1);
  };
  const declared = d.steps().map((s) => ({ name: s.name, agent: s.runs === 'agentic' }));
  const undeclared = [...new Set(records.map((r) => r.step))].filter((name) => !declared.some((s) => s.name === name))
    .map((name) => ({ name, agent: records.some((r) => r.step === name && r.agent === 1) }));
  const steps = [...declared, ...undeclared].map((s): StepRunsNow => {
    const on = records.filter((r) => r.step === s.name);
    const waiting = on.flatMap((r) => (r.ended === null ? [] : [r.ended]));
    return {
      step: s.name, agent: s.agent,
      inStep: on.length - waiting.length,
      waitingAfter: waiting.length,
      waitingSince: waiting.length === 0 ? null : Math.min(...waiting),
      waitingOn: on.find((r) => r.ended === null && r.waiting !== null)?.waiting ?? null,
      heldBySpendingLimit: on.filter((r) => r.ended === null && r.waiting !== null && isSpendingLimitWait(r.waiting)).length,
    };
  });
  return {
    workflow: d.name,
    runs: runs.length,
    // A run waiting at an agent step for a free agent (its record says what it waits on) is on no agent.
    onAgents: records.filter((r) => onAnAgent(r)).length,
    notStarted: runs.length - records.length,
    steps,
  };
};

/**
 * Every workflow, in the order declared, running or not, then each workflow no file defines now that a run is of: each run
 * counted once, on its own workflow. One made of workflows has no runs of its own (`steps.ts` `isMadeOfWorkflows`): its runs
 * and agents are its steps', added up, at every depth, and each of its step's rows is that workflow's runs.
 */
export const runsNow = (input: {
  readonly declared: ReadonlyArray<Declared>;
  readonly unfinished: ReadonlyArray<UnfinishedRun>;
  readonly newest: ReadonlyArray<NewestStepRecord>;
}): ReadonlyArray<WorkflowRunsNow> => {
  const newest = new Map(input.newest.map((r) => [r.run, r]));
  const names = new Set(input.declared.map((d) => d.name));
  const all: ReadonlyArray<Declared> = [
    ...input.declared,
    ...[...new Set(input.unfinished.map((u) => u.workflow))].filter((w) => !names.has(w)).map((name): Declared => ({ name, steps: () => [] })),
  ];
  const byName = new Map(all.map((d) => [d.name, d]));
  const counted = new Map<string, WorkflowRunsNow>();
  const runsOf = (d: Declared, depth = 0): WorkflowRunsNow => {
    const known = counted.get(d.name);
    if (known !== undefined) return known;
    if (!isMadeOfWorkflows(d) || depth > 8) {
      const own = workflowRunsNow(d, input.unfinished.filter((u) => u.workflow === d.name).map((u) => u.run), newest);
      counted.set(d.name, own);
      return own;
    }
    const under = d.steps().map((s) => ({ step: s.name, runs: s.workflow === undefined || byName.get(s.workflow) === undefined ? null : runsOf(byName.get(s.workflow)!, depth + 1) }));
    const made: WorkflowRunsNow = {
      workflow: d.name,
      runs: sum(under, (u) => u.runs?.runs ?? 0),
      onAgents: sum(under, (u) => u.runs?.onAgents ?? 0),
      notStarted: 0,
      // Its spending-limit holds are its steps' own, said once, on them.
      steps: under.map((u): StepRunsNow => ({ step: u.step, agent: false, inStep: u.runs?.runs ?? 0, waitingAfter: 0, waitingSince: null, waitingOn: null, heldBySpendingLimit: 0 })),
    };
    counted.set(d.name, made);
    return made;
  };
  return all.map((d) => runsOf(d));
};
