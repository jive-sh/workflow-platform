import { describe, expect, it } from 'bun:test';
import type { StepSummary, WorkflowView, WorkflowsView } from './views/workflows-view';
import { drillLevel, kindWords } from './dashboard/drilldown';

const step = (s: Partial<StepSummary> & Pick<StepSummary, 'name' | 'kind'>): StepSummary => ({ usesAgent: false, description: `${s.name} described`, workflow: null, ...s });
const workflow = (name: string, steps: ReadonlyArray<StepSummary>): WorkflowView => ({
  name, steps, phase: 'main', description: `${name} described`, source: { path: 'a.ts', anchor: name, line: 1 }, item: null, finishedWord: null, usesAgents: false,
  limits: null, queue: null, startsOn: { kind: 'timer or request' }, fedBy: [], place: { workflow: name, stage: 0, depth: 0 },
});

const view: Pick<WorkflowsView, 'top' | 'groups'> = {
  top: { name: 'Whole project', description: 'Everything.', steps: [step({ name: 'Make', kind: 'sub-workflow', workflow: 'Make', usesAgent: true }), step({ name: 'Ship', kind: 'sub-workflow', workflow: 'Ship' })] },
  groups: [{
    phase: 'main',
    workflows: [
      workflow('Make', [step({ name: 'Pick', kind: 'step' }), step({ name: 'Write', kind: 'sub-workflow', workflow: 'Write', usesAgent: true }), step({ name: 'Final check', kind: 'check' })]),
      workflow('Write', [step({ name: 'Draft', kind: 'agent', usesAgent: true })]),
      workflow('Ship', []),
    ],
  }],
};

describe('the drill-down level a path opens', () => {
  it('is the top workflow for the empty path: its own steps, and a breadcrumb of itself alone', () => {
    const level = drillLevel(view, []);
    expect({ name: level.name, workflow: level.workflow, steps: level.steps.map((s) => s.name), crumbs: level.crumbs, notFound: level.notFound })
      .toEqual({ name: 'Whole project', workflow: null, steps: ['Make', 'Ship'], crumbs: [{ name: 'Whole project', path: [] }], notFound: null });
  });

  it("is a sub-workflow's own steps only, at any depth, with every level above it in the breadcrumb", () => {
    const level = drillLevel(view, ['Make', 'Write']);
    expect(level.workflow?.name).toBe('Write');
    expect(level.steps.map((s) => s.name)).toEqual(['Draft']);
    expect(level.crumbs).toEqual([{ name: 'Whole project', path: [] }, { name: 'Make', path: ['Make'] }, { name: 'Write', path: ['Make', 'Write'] }]);
  });

  it.each([
    { name: 'a step that is no sub-workflow', path: ['Make', 'Pick'], stopsAt: 'Make', notFound: 'Pick' },
    { name: 'a name the level does not hold', path: ['Nowhere'], stopsAt: 'Whole project', notFound: 'Nowhere' },
    { name: 'a workflow that is not a step of the level above it', path: ['Ship', 'Write'], stopsAt: 'Ship', notFound: 'Write' },
  ])('stops at the level above $name, and names the part that opened nothing', ({ path, stopsAt, notFound }) => {
    const level = drillLevel(view, path);
    expect({ name: level.name, notFound: level.notFound }).toEqual({ name: stopsAt, notFound });
  });
});

describe("a step's kind in words", () => {
  it.each([
    { name: 'a plain step', step: { kind: 'step', usesAgent: false } as const, words: 'step · no AI' },
    { name: 'a check', step: { kind: 'check', usesAgent: false } as const, words: 'check · no AI' },
    { name: 'an agent step', step: { kind: 'agent', usesAgent: true } as const, words: 'agent' },
    { name: 'a sub-workflow with no agent under it', step: { kind: 'sub-workflow', usesAgent: false } as const, words: 'sub-workflow · no AI' },
    { name: 'a sub-workflow with an agent under it', step: { kind: 'sub-workflow', usesAgent: true } as const, words: 'sub-workflow · uses an agent' },
  ])('says $words for $name', ({ step: s, words }) => {
    expect(kindWords(s)).toBe(words);
  });
});
