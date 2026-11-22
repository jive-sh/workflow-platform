/**
 * WHAT EACH GOING RUN IS DOING (`views/runs-now.ts` `RunDoing`), counted from its newest record and read through a
 * sub-workflow step to the run it started. Alex, 2026-11-21, on Decompile's "4 runs going · 1 on agents", its 4 runs all in
 * its sub-workflow step Write C: "how can it be possible that we've been at 4 concurrent non agentic runs going on for hours
 * when the non agentic steps are all done in seconds". One had the agent; the others waited for it or compiled.
 *
 *   1. A run in a sub-workflow step is counted by what its child run is doing; the counts add up to the runs going.
 *   2. Every kind: an agent, a wait for one, a spending-limit hold, a step, a wait at a step, between steps, not started.
 *   3. A workflow made of workflows adds up its steps' counts.
 */
import { expect, test } from 'bun:test';
import { runsGoingWords } from './dashboard/run-doing-words';
import { spendingWait } from './spending-limit';
import type { NewestStepRecord } from './storage/step-records';
import { runsNow, type WorkflowRunsNow } from './views/runs-now';

const DECOMPILE = { name: 'Decompile', steps: () => [{ name: 'Pick', runs: 'deterministic' as const }, { name: 'Write C', runs: null, workflow: 'Write C' }] };
const WRITE_C = { name: 'Write C', steps: () => [{ name: 'Write C', runs: 'agentic' as const }, { name: 'Verify', runs: 'deterministic' as const }] };
const MATCH = { name: 'Match the original', steps: () => [{ name: 'Decompile', runs: null, workflow: 'Decompile', runsOnItsOwnTrigger: true }] };
const declared = [MATCH, DECOMPILE, WRITE_C];

const record = (run: string, step: string, o: Partial<NewestStepRecord> = {}): NewestStepRecord =>
  ({ run, step, agent: 0, started: 100, ended: null, waiting: null, childRun: null, ...o });
/** A Decompile run in its sub-workflow step, and its child run's newest record. */
const inWriteC = (run: string, child: Partial<NewestStepRecord> & { readonly step: string }): ReadonlyArray<NewestStepRecord> =>
  [record(run, 'Write C', { childRun: `${run}-child` }), record(`${run}-child`, child.step, child)];
const AGENT_WAIT = 'waits for an agent: 1 of its 1 in use';
const of = (all: ReadonlyArray<WorkflowRunsNow>, name: string) => all.find((w) => w.workflow === name)!;
const wordsOf = (w: WorkflowRunsNow, o: { readonly usesAgents: boolean; readonly agentsLimit: number | null }) => runsGoingWords({ runs: w.runs, doing: w.doing, ...o });

test('1. a run in a sub-workflow step is counted by what its child run does: Decompile\'s 4 runs in Write C, 1 with the agent', () => {
  const runs = ['a', 'b', 'c', 'd'];
  const all = runsNow({
    declared,
    unfinished: [...runs.map((run) => ({ workflow: 'Decompile', run })), ...runs.map((run) => ({ workflow: 'Write C', run: `${run}-child` }))],
    newest: [
      ...inWriteC('a', { step: 'Write C', agent: 1 }),
      ...inWriteC('b', { step: 'Write C', agent: 1, waiting: AGENT_WAIT }),
      ...inWriteC('c', { step: 'Write C', agent: 1, waiting: AGENT_WAIT }),
      ...inWriteC('d', { step: 'Verify' }),
    ],
  });
  const decompile = of(all, 'Decompile');
  expect(decompile.doing).toEqual([
    { doing: { kind: 'with an agent' }, runs: 1 },
    { doing: { kind: 'waiting for an agent' }, runs: 2 },
    { doing: { kind: 'in a step', step: 'Verify' }, runs: 1 },
  ]);
  expect(decompile.onAgents).toBe(1);
  expect(wordsOf(decompile, { usesAgents: true, agentsLimit: 1 })).toBe('4 runs going: 1 with an agent, 2 waiting for an agent (limit 1), 1 in Verify');
  // Write C's own box counts its runs the same way, and has no agents' limit of its own to name.
  expect(wordsOf(of(all, 'Write C'), { usesAgents: true, agentsLimit: null })).toBe('4 runs going: 1 with an agent, 2 waiting for an agent, 1 in Verify');
});

test('2. every kind is counted once, the counts adding up to the runs going, and an agent count of none is said', () => {
  const all = runsNow({
    declared,
    unfinished: ['h', 'p', 'e', 'n', 'v'].map((run) => ({ workflow: 'Decompile', run })),
    newest: [
      ...inWriteC('h', { step: 'Write C', agent: 1, waiting: spendingWait({ usedPercent: 96, limitPercent: 95 }) }),
      record('p', 'Pick', { waiting: 'no task it can claim (0 queued)' }),
      record('e', 'Pick', { ended: 150 }),
      ...inWriteC('v', { step: 'Verify', ended: 200 }),
    ],
  });
  const decompile = of(all, 'Decompile');
  expect(decompile.doing.reduce((a, c) => a + c.runs, 0)).toBe(decompile.runs);
  expect(wordsOf(decompile, { usesAgents: true, agentsLimit: 1 }))
    .toBe('5 runs going: 0 with an agent, 1 held by the spending limit, 1 waiting at Pick, 2 between steps, 1 not started');
  expect(wordsOf(decompile, { usesAgents: false, agentsLimit: null })).toBe('5 runs going: 1 held by the spending limit, 1 waiting at Pick, 2 between steps, 1 not started');
  expect(runsGoingWords({ runs: 0, doing: [], usesAgents: true, agentsLimit: 1 })).toBe('no run going');
});

test('3. a workflow made of workflows adds up its steps\' counts', () => {
  const all = runsNow({
    declared,
    unfinished: ['a', 'b'].map((run) => ({ workflow: 'Decompile', run })),
    newest: [...inWriteC('a', { step: 'Write C', agent: 1 }), ...inWriteC('b', { step: 'Write C', agent: 1, waiting: AGENT_WAIT })],
  });
  const match = of(all, 'Match the original');
  expect({ runs: match.runs, onAgents: match.onAgents, doing: match.doing }).toEqual({
    runs: 2, onAgents: 1,
    doing: [{ doing: { kind: 'with an agent' }, runs: 1 }, { doing: { kind: 'waiting for an agent' }, runs: 1 }],
  });
});
