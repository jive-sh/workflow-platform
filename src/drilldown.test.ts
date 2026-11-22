import { describe, expect, it } from 'bun:test';
import type { StepSummary, WorkflowView, WorkflowsView } from './views/workflows-view';
import { drillLevel, kindWords, workflowsUnder } from './dashboard/drilldown';

const step = (s: Partial<StepSummary> & Pick<StepSummary, 'name' | 'kind'>): StepSummary => ({ runs: s.kind === 'sub-workflow' ? null : 'deterministic', description: `${s.name} described`, workflow: null, retention: { days: { value: 7, setOn: { kind: 'platform default' } }, atLeastRuns: { value: 10_000, setOn: { kind: 'platform default' } }, storedHere: { days: false, atLeastRuns: false } }, model: null, ...s });
const workflow = (name: string, steps: ReadonlyArray<StepSummary>): WorkflowView => ({
  name, steps, description: `${name} described`, source: { path: 'a.ts', anchor: name, line: 1 }, item: null, finishedWord: null, usesAgents: false,
  limits: null, queue: null, queuedNeedingAnAgent: null, startsOn: { kind: 'timer or request' }, system: false,
  retention: { days: { value: 7, setOn: { kind: 'platform default' } }, atLeastRuns: { value: 10_000, setOn: { kind: 'platform default' } }, storedHere: { days: false, atLeastRuns: false } },
});

const topSteps = [step({ name: 'Make', kind: 'sub-workflow', workflow: 'Make' }), step({ name: 'Ship', kind: 'sub-workflow', workflow: 'Ship' })];
const view: Pick<WorkflowsView, 'top' | 'workflows' | 'outermost' | 'system'> = {
  top: { name: 'Whole project', description: 'Everything.', steps: topSteps },
  outermost: ['Upkeep'],
  system: ['Retention'],
  workflows: [
      { ...workflow('Retention', [step({ name: 'Prune', kind: 'step' })]), system: true },
      workflow('Whole project', topSteps),
      workflow('Upkeep', [step({ name: 'Tidy', kind: 'sub-workflow', workflow: 'Tidy' })]),
      workflow('Tidy', []),
      workflow('Make', [step({ name: 'Pick', kind: 'step' }), step({ name: 'Write', kind: 'sub-workflow', workflow: 'Write' }), step({ name: 'Final check', kind: 'check' })]),
      workflow('Write', [step({ name: 'Draft', kind: 'step', runs: 'agentic' })]),
      workflow('Ship', []),
  ],
};

describe('the drill-down level a path opens', () => {
  it('is the top workflow for the empty path, a workflow like any other: its own steps, and a breadcrumb of itself alone', () => {
    const level = drillLevel(view, []);
    expect({ name: level.name, workflow: level.workflow?.name, steps: level.steps.map((s) => s.name), crumbs: level.crumbs, notFound: level.notFound })
      .toEqual({ name: 'Whole project', workflow: 'Whole project', steps: ['Make', 'Ship'], crumbs: [{ name: 'Whole project', path: [] }], notFound: null });
  });

  it('opens another workflow no workflow has as a step at its own name, a top of its own, and its steps below it', () => {
    const level = drillLevel(view, ['Upkeep']);
    expect({ name: level.name, workflow: level.workflow?.name, crumbs: level.crumbs, notFound: level.notFound }).toEqual({ name: 'Upkeep', workflow: 'Upkeep', crumbs: [{ name: 'Upkeep', path: ['Upkeep'] }], notFound: null });
    expect(drillLevel(view, ['Upkeep', 'Tidy']).crumbs.map((c) => c.name)).toEqual(['Upkeep', 'Tidy']);
  });

  it("opens one of the platform's own workflows at its own name, a top of its own", () => {
    const level = drillLevel(view, ['Retention']);
    expect({ name: level.name, system: level.workflow?.system, steps: level.steps.map((s) => s.name), crumbs: level.crumbs, notFound: level.notFound })
      .toEqual({ name: 'Retention', system: true, steps: ['Prune'], crumbs: [{ name: 'Retention', path: ['Retention'] }], notFound: null });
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

  it("opens what follows a path beginning with the top workflow's own name, its links the path without that name", () => {
    expect(drillLevel(view, ['Whole project', 'Make', 'Write'])).toEqual(drillLevel(view, ['Make', 'Write']));
    expect(drillLevel(view, ['Whole project'])).toEqual(drillLevel(view, []));
  });
});

describe('the workflows under a workflow', () => {
  it('are every workflow its steps reach, at any depth, each once, itself first', () => {
    expect(workflowsUnder(view, 'Whole project').map((w) => w.name)).toEqual(['Whole project', 'Make', 'Write', 'Ship']);
    expect(workflowsUnder(view, 'Write').map((w) => w.name)).toEqual(['Write']);
  });
});

describe("what a step is and how it runs, in words", () => {
  it.each([
    { name: 'a step of code only', step: { kind: 'step', runs: 'deterministic' } as const, words: 'step · deterministic' },
    { name: 'a check of code only', step: { kind: 'check', runs: 'deterministic' } as const, words: 'check · deterministic' },
    { name: 'a check an agent makes', step: { kind: 'check', runs: 'agentic' } as const, words: 'check · agentic' },
    { name: 'a step an agent does', step: { kind: 'step', runs: 'agentic' } as const, words: 'step · agentic' },
    { name: 'a step a classifier model decides', step: { kind: 'step', runs: 'classification' } as const, words: 'step · classification' },
    { name: 'a sub-workflow, whose own steps say how they run', step: { kind: 'sub-workflow', runs: null } as const, words: 'sub-workflow' },
  ])('says $words for $name', ({ step: s, words }) => {
    expect(kindWords(s)).toBe(words);
  });
});
