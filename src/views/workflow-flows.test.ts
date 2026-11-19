/** WHERE WORK FLOWS BETWEEN WORKFLOWS (`workflow-flows.ts`): declared feeds, tasks sent back or given input, and waits. */
import { expect, test } from 'bun:test';
import { pipelinePlaces, workflowFlows } from './workflow-flows';

const declared = [
  { name: 'Discovery' },
  { name: 'Decompile', fedBy: ['Discovery'] },
  { name: 'Conversion check', fedBy: ['Decompile'] },
  { name: 'Judge differences', fedBy: ['Conversion check'] },
  { name: 'Composition proof' },
];

test('a declared feed is an edge; a return of a task of a workflow upstream sends back; to one elsewhere gives input', () => {
  const flows = workflowFlows({
    declared,
    returned: [
      { from: 'Judge differences', to: 'Decompile', notes: 12, last: 5 },
      { from: 'Composition proof', to: 'Decompile', notes: 3, last: 6 },
      { from: 'Discovery', to: 'Decompile', notes: 2, last: 7 },
      { from: 'Gone', to: 'Decompile', notes: 1, last: 8 },
    ],
    waits: [],
  });
  expect(flows.map((f) => [f.from, f.to, f.kind, f.notes])).toEqual([
    ['Discovery', 'Decompile', 'feeds', 2],
    ['Decompile', 'Conversion check', 'feeds', 0],
    ['Conversion check', 'Judge differences', 'feeds', 0],
    ['Judge differences', 'Decompile', 'sends back', 12],
    ['Composition proof', 'Decompile', 'gives input', 3],
  ]);
});

test('a wait on another workflow is an edge with its words; a wait on its own feeder is that feed', () => {
  const flows = workflowFlows({
    declared,
    returned: [],
    waits: [
      { workflow: 'Judge differences', on: 'Decompile', label: 'judged wrong as a stand-in, back with Decompile', tasks: 4 },
      { workflow: 'Judge differences', on: 'Conversion check', label: 'rechecking', tasks: 9 },
      { workflow: 'Judge differences', on: 'what each judge named', label: 'cannot be compared', tasks: 2 },
    ],
  });
  expect(flows.filter((f) => f.kind === 'waits on').map((f) => [f.from, f.to, f.waiting, f.why])).toEqual([
    ['Judge differences', 'Decompile', 4, 'judged wrong as a stand-in, back with Decompile'],
  ]);
});

test('a workflow sits in its stage, after those that feed it there; a send-back does not move it', () => {
  const flows = workflowFlows({ declared, returned: [{ from: 'Judge differences', to: 'Decompile', notes: 1, last: 1 }], waits: [] });
  const places = pipelinePlaces({
    workflows: [
      { name: 'Discovery', stage: 'matched' }, { name: 'Decompile', stage: 'matched' }, { name: 'Conversion check', stage: 'matched' },
      { name: 'Judge differences', stage: 'behaves' }, { name: 'Composition proof', stage: 'upkeep' },
    ],
    stages: ['matched', 'behaves'],
    flows,
  });
  expect(places.map((p) => [p.workflow, p.stage, p.depth])).toEqual([
    ['Discovery', 0, 0], ['Decompile', 0, 1], ['Conversion check', 0, 2], ['Judge differences', 1, 0], ['Composition proof', 2, 0],
  ]);
});
