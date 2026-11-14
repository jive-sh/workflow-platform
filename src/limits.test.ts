/** Each workflow's two limits: the runs it keeps going and the agents its runs may use at once. */
import { expect, test } from 'bun:test';
import { belowBudget, startedAboveBudget, workflowBudgetStates } from './budget-states';
import { planRunStarts } from './keep-running';
import { runLimit } from './storage/budgets';

test.each([
  { name: 'default, budget 3', limits: { agents: 3, runs: null }, picksQueueHead: false, runs: 3 },
  { name: 'default, budget 0', limits: { agents: 0, runs: null }, picksQueueHead: false, runs: 0 },
  { name: 'default at the queue head, budget 0', limits: { agents: 0, runs: null }, picksQueueHead: true, runs: 1 },
  { name: 'set above the agents', limits: { agents: 1, runs: 4 }, picksQueueHead: false, runs: 4 },
  { name: 'set to 0 at the queue head', limits: { agents: 2, runs: 0 }, picksQueueHead: true, runs: 0 },
])('the run limit in force, $name, is $runs', ({ limits, picksQueueHead, runs }) => {
  expect(runLimit({ limits, picksQueueHead })).toBe(runs);
});

test('the trigger tops each budgeted workflow up to its run limit, paused or not', () => {
  const agentStep = () => [{ name: 'Write', agent: true, description: '', source: { path: 'x.ts', anchor: '' } }];
  const declared = [
    { name: 'A', pending: () => undefined as never, steps: agentStep },
    { name: 'B', pending: () => undefined as never, steps: agentStep, picksQueueHead: true as const },
    { name: 'C', steps: agentStep },
  ];
  const plan = planRunStarts({
    declared,
    limitsOf: (w) => (w === 'A' ? { agents: 1, runs: 3 } : { agents: 0, runs: null }),
    paused: () => false,
    runningRuns: (w) => (w === 'A' ? 1 : 0),
  });
  expect(plan.map((p) => ({ workflow: p.declaration.name, running: p.running, start: p.start }))).toEqual([
    { workflow: 'A', running: 1, start: 2 },
    { workflow: 'B', running: 0, start: 1 },
  ]);
});

test('the figures judge runs against the run limit: one queue-head run at budget 0 is no fault', () => {
  const [decompile] = workflowBudgetStates([{ name: 'Decompile', phase: 'matched', picksQueueHead: true }], [{ workflow: 'Decompile', budget: 0, runs: null, changed_at: 10 }], [], [{ workflow: 'Decompile', started: 20 }]);
  expect(decompile).toMatchObject({ budget: 0, runs: 1, running: 1 });
  expect(belowBudget(decompile!)).toBe(false);
  expect(startedAboveBudget(decompile!)).toBe(false);
});
