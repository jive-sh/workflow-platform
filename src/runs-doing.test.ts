/**
 * WHAT EACH GOING RUN IS DOING (`views/runs-now.ts` `RunDoing`): holding an agent where it, or the run its sub-workflow step
 * started, holds an agent claim (`steps.ts` `claimAgentsOrEnd`), whatever step it is in; otherwise its newest record, read
 * through a sub-workflow step to the run it started. Alex, 2026-11-21, on Decompile's "4 runs going · 1 on agents", its 4
 * runs all in its sub-workflow step Write C: "how can it be possible that we've been at 4 concurrent non agentic runs going
 * on for hours". And 2026-11-22: "decompile is down one agent" while Write C's run holds its claim.
 *
 *   1. A run in a sub-workflow step whose run holds a claim is holding an agent, in Write C's agent step or its compile; the
 *      counts add up to the runs going, and no run reads as waiting for an agent.
 *   2. Every kind is counted once: holding an agent, a step, a wait at a step, between steps, not started.
 *   3. A workflow made of workflows adds up its steps' counts.
 */
import { expect, test } from 'bun:test';
import { runsGoingWords } from './dashboard/run-doing-words';
import type { NewestStepRecord } from './storage/step-records';
import { runsNow, type WorkflowRunsNow } from './views/runs-now';

const DECOMPILE = { name: 'Decompile', steps: () => [{ name: 'Pick', runs: 'deterministic' as const }, { name: 'Repair names', runs: 'deterministic' as const }, { name: 'Write C', runs: null, workflow: 'Write C' }] };
const WRITE_C = { name: 'Write C', steps: () => [{ name: 'Write C', runs: 'agentic' as const }, { name: 'Verify', runs: 'deterministic' as const }] };
const MATCH = { name: 'Match the original', steps: () => [{ name: 'Decompile', runs: null, workflow: 'Decompile', runsOnItsOwnTrigger: true }] };
const declared = [MATCH, DECOMPILE, WRITE_C];

const record = (run: string, step: string, o: Partial<NewestStepRecord> = {}): NewestStepRecord =>
  ({ run, step, agent: 0, started: 100, ended: null, waiting: null, childRun: null, ...o });
/** A Decompile run in its sub-workflow step, and its child run's newest record. */
const inWriteC = (run: string, child: Partial<NewestStepRecord> & { readonly step: string }): ReadonlyArray<NewestStepRecord> =>
  [record(run, 'Write C', { childRun: `${run}-child` }), record(`${run}-child`, child.step, child)];
const of = (all: ReadonlyArray<WorkflowRunsNow>, name: string) => all.find((w) => w.workflow === name)!;
const wordsOf = (w: WorkflowRunsNow, o: { readonly usesAgents: boolean; readonly agentsLimit: number | null }) => runsGoingWords({ runs: w.runs, doing: w.doing, ...o });

test("1. a run in a sub-workflow step whose run holds a claim is holding an agent, in its agent step or its compile: Decompile at 1 agent, 1 in Write C and 2 at Repair names", () => {
  const all = runsNow({
    declared,
    unfinished: [...['a', 'b', 'c'].map((run) => ({ workflow: 'Decompile', run })), { workflow: 'Write C', run: 'a-child' }],
    newest: [...inWriteC('a', { step: 'Verify' }), record('b', 'Repair names'), record('c', 'Repair names')],
    claims: [{ run: 'a-child', agents: 1 }],
  });
  const decompile = of(all, 'Decompile');
  expect(decompile.doing).toEqual([
    { doing: { kind: 'holding an agent' }, runs: 1 },
    { doing: { kind: 'in a step', step: 'Repair names' }, runs: 2 },
  ]);
  expect(decompile.onAgents).toBe(1);
  expect(wordsOf(decompile, { usesAgents: true, agentsLimit: 1 })).toBe('3 runs going: 1 holding an agent (limit 1), 2 in Repair names');
  // Write C's own box counts its run the same way, and has no agents' limit of its own to name.
  expect(wordsOf(of(all, 'Write C'), { usesAgents: true, agentsLimit: null })).toBe('1 run going: 1 holding an agent');
  // In its agent step it reads the same: the claim, not the step, holds the agent.
  const inAgentStep = runsNow({ declared, unfinished: [{ workflow: 'Decompile', run: 'a' }, { workflow: 'Write C', run: 'a-child' }], newest: inWriteC('a', { step: 'Write C', agent: 1 }), claims: [{ run: 'a-child', agents: 1 }] });
  expect(of(inAgentStep, 'Decompile').doing).toEqual([{ doing: { kind: 'holding an agent' }, runs: 1 }]);
});

test("1b. a run whose sub-workflow step's record a restart closed, while its sub-workflow's run holds a claim, still holds an agent: the claim names it as its top", () => {
  const all = runsNow({
    declared,
    unfinished: [{ workflow: 'Decompile', run: 'a' }, { workflow: 'Write C', run: 'a-child' }],
    newest: [record('a', 'Write C', { ended: 150 }), record('a-child', 'Verify')],
    claims: [{ run: 'a-child', agents: 1, top: { run: 'a' } }],
  });
  expect(of(all, 'Decompile').doing).toEqual([{ doing: { kind: 'holding an agent' }, runs: 1 }]);
  expect(of(all, 'Write C').doing).toEqual([{ doing: { kind: 'holding an agent' }, runs: 1 }]);
});

test('2. every kind is counted once, the counts adding up to the runs going, and an agent count of none is said', () => {
  const all = runsNow({
    declared,
    unfinished: ['h', 'p', 'e', 'n', 'v'].map((run) => ({ workflow: 'Decompile', run })),
    newest: [
      ...inWriteC('h', { step: 'Write C', agent: 1 }),
      record('p', 'Pick', { waiting: 'no task it can claim (0 queued)' }),
      record('e', 'Pick', { ended: 150 }),
      ...inWriteC('v', { step: 'Verify', ended: 200 }),
    ],
    claims: [{ run: 'h-child', agents: 1 }],
  });
  const decompile = of(all, 'Decompile');
  expect(decompile.doing.reduce((a, c) => a + c.runs, 0)).toBe(decompile.runs);
  expect(wordsOf(decompile, { usesAgents: true, agentsLimit: 1 }))
    .toBe('5 runs going: 1 holding an agent (limit 1), 1 waiting at Pick, 2 between steps, 1 not started');
  const none = runsNow({ declared, unfinished: [{ workflow: 'Decompile', run: 'p' }], newest: [record('p', 'Pick')], claims: [] });
  expect(wordsOf(of(none, 'Decompile'), { usesAgents: true, agentsLimit: 1 })).toBe('1 run going: 0 holding an agent (limit 1), 1 in Pick');
  expect(wordsOf(of(none, 'Decompile'), { usesAgents: false, agentsLimit: null })).toBe('1 run going: 1 in Pick');
  expect(runsGoingWords({ runs: 0, doing: [], usesAgents: true, agentsLimit: 1 })).toBe('no run going');
});

test("3. a workflow made of workflows adds up its steps' counts", () => {
  const all = runsNow({
    declared,
    unfinished: ['a', 'b'].map((run) => ({ workflow: 'Decompile', run })),
    newest: [...inWriteC('a', { step: 'Write C', agent: 1 }), record('b', 'Repair names')],
    claims: [{ run: 'a-child', agents: 1 }],
  });
  const match = of(all, 'Match the original');
  expect({ runs: match.runs, onAgents: match.onAgents, doing: match.doing }).toEqual({
    runs: 2, onAgents: 1,
    doing: [{ doing: { kind: 'holding an agent' }, runs: 1 }, { doing: { kind: 'in a step', step: 'Repair names' }, runs: 1 }],
  });
});
