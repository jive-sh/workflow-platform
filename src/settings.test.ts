/**
 * THE SETTINGS A WORKFLOW TREE INHERITS (`settings.ts`), and the words a step's box says them in (`setting-words.ts`):
 *
 *   1. Set at the top, every step below inherits it, at any depth, through a workflow step and a sub-workflow step alike.
 *   2. A step's own value overrides what it inherits, for itself alone.
 *   3. A sub-workflow step's value, or a workflow's own, overrides for every step under it.
 *   4. Set nowhere: records are kept 7 days, and there is no model.
 *   5. A workflow two workflows hold, handing it different values, is a fault in their declarations.
 *   6. The box says the value and where it is set, in words.
 */
import { describe, expect, test } from 'bun:test';
import { modelWords, retentionWords, setOnWords } from './dashboard/setting-words';
import { stepSetting, workflowSetting, type InheritedSettings, type SettingsDeclared } from './settings';

/** A declared workflow: its name, what it sets, and its steps, each a plain step or a step that is a workflow. */
const workflow = (name: string, sets: InheritedSettings, steps: ReadonlyArray<{ readonly name: string; readonly workflow?: string } & InheritedSettings>): SettingsDeclared =>
  ({ name, ...sets, steps: () => steps });

// Top › Part (a workflow step) › Work (a workflow with a sub-workflow step, Draft) › Write (the sub-workflow).
const tree: ReadonlyArray<SettingsDeclared> = [
  workflow('Write', {}, [{ name: 'Draft' }, { name: 'Polish', model: 'polish-model' }]),
  workflow('Work', {}, [{ name: 'Pick' }, { name: 'Write', workflow: 'Write' }, { name: 'Check', retentionDays: 30 }]),
  workflow('Part', {}, [{ name: 'Work', workflow: 'Work' }]),
  workflow('Top', { retentionDays: 7, model: 'top-model' }, [{ name: 'Part', workflow: 'Part' }]),
];

describe('1. set at the top, every step below inherits it', () => {
  test.each([
    { name: 'a step two workflows down', at: { workflow: 'Work', step: 'Pick' } },
    { name: 'a step under a sub-workflow step', at: { workflow: 'Write', step: 'Draft' } },
  ])('$name', ({ at }) => {
    expect(stepSetting(tree, { ...at, name: 'retentionDays' })).toEqual({ value: 7, setOn: { kind: 'workflow', workflow: 'Top' } });
    expect(stepSetting(tree, { ...at, name: 'model' })).toEqual({ value: 'top-model', setOn: { kind: 'workflow', workflow: 'Top' } });
  });
});

test('2. a step\'s own value overrides what it inherits, for itself alone', () => {
  expect(stepSetting(tree, { workflow: 'Work', step: 'Check', name: 'retentionDays' })).toEqual({ value: 30, setOn: { kind: 'step', workflow: 'Work', step: 'Check' } });
  expect(stepSetting(tree, { workflow: 'Write', step: 'Polish', name: 'model' })).toEqual({ value: 'polish-model', setOn: { kind: 'step', workflow: 'Write', step: 'Polish' } });
  // Its siblings still inherit from the top.
  expect(stepSetting(tree, { workflow: 'Work', step: 'Pick', name: 'retentionDays' }).value).toBe(7);
  expect(stepSetting(tree, { workflow: 'Write', step: 'Draft', name: 'model' }).value).toBe('top-model');
});

describe('3. a sub-workflow step\'s value, or a workflow\'s own, overrides for every step under it', () => {
  test('on the sub-workflow step', () => {
    const overridden = tree.map((d) => (d.name === 'Work' ? workflow('Work', {}, [{ name: 'Pick' }, { name: 'Write', workflow: 'Write', model: 'write-model', retentionDays: 2 }]) : d));
    expect(stepSetting(overridden, { workflow: 'Write', step: 'Draft', name: 'model' })).toEqual({ value: 'write-model', setOn: { kind: 'step', workflow: 'Work', step: 'Write' } });
    expect(stepSetting(overridden, { workflow: 'Write', step: 'Draft', name: 'retentionDays' })).toEqual({ value: 2, setOn: { kind: 'step', workflow: 'Work', step: 'Write' } });
    // A step that sets its own still wins under it; a step beside the sub-workflow step is not under it.
    expect(stepSetting(overridden, { workflow: 'Write', step: 'Polish', name: 'model' }).value).toBe('polish-model');
    expect(stepSetting(overridden, { workflow: 'Work', step: 'Pick', name: 'model' }).value).toBe('top-model');
  });
  test('on a workflow in the middle', () => {
    const overridden = tree.map((d) => (d.name === 'Part' ? workflow('Part', { retentionDays: 14 }, [{ name: 'Work', workflow: 'Work' }]) : d));
    expect(stepSetting(overridden, { workflow: 'Write', step: 'Draft', name: 'retentionDays' })).toEqual({ value: 14, setOn: { kind: 'workflow', workflow: 'Part' } });
    expect(workflowSetting(overridden, { workflow: 'Top', name: 'retentionDays' }).value).toBe(7);
  });
});

test('4. set nowhere: records are kept 7 days, and there is no model', () => {
  const bare = [workflow('Alone', {}, [{ name: 'Step' }])];
  expect(stepSetting(bare, { workflow: 'Alone', step: 'Step', name: 'retentionDays' })).toEqual({ value: 7, setOn: { kind: 'platform default' } });
  expect(stepSetting(bare, { workflow: 'Alone', step: 'Step', name: 'model' })).toEqual({ value: null, setOn: { kind: 'platform default' } });
});

test('5. a workflow two workflows hold, handing it different values, is a fault in their declarations', () => {
  const twoParents = [...tree, workflow('Other top', { model: 'other-model' }, [{ name: 'Write', workflow: 'Write' }])];
  expect(() => stepSetting(twoParents, { workflow: 'Write', step: 'Draft', name: 'model' })).toThrow('Write is a step of workflows that hand it different values of model: top-model and other-model');
  // Handing it the same value is no fault.
  const agreeing = [...tree, workflow('Other top', { model: 'top-model' }, [{ name: 'Write', workflow: 'Write' }])];
  expect(stepSetting(agreeing, { workflow: 'Write', step: 'Draft', name: 'model' }).value).toBe('top-model');
});

describe('6. the box says the value and where it is set, in words', () => {
  const here = { workflow: 'Work', step: 'Check' };
  test.each([
    { name: 'set on a workflow above', words: retentionWords({ value: 7, setOn: { kind: 'workflow', workflow: 'Top' } }, here), says: 'keeps 7 days (set on Top)' },
    { name: 'set on this step', words: retentionWords({ value: 30, setOn: { kind: 'step', workflow: 'Work', step: 'Check' } }, here), says: 'keeps 30 days (set on this step)' },
    { name: 'one day', words: retentionWords({ value: 1, setOn: { kind: 'platform default' } }, here), says: "keeps 1 day (the platform's default)" },
    { name: 'a model set on a step above', words: modelWords({ value: 'claude-opus-5-5', setOn: { kind: 'step', workflow: 'Part', step: 'Work' } }, here), says: 'model claude-opus-5-5 (set on its step Work in Part)' },
    { name: 'no model set', words: modelWords({ value: null, setOn: { kind: 'platform default' } }, here), says: "no model set (the platform's default): its agent steps fail until one is" },
  ])('$name', ({ words, says }) => expect(words).toBe(says));
  test('a step of the same name in another workflow is not this step', () => {
    expect(setOnWords({ kind: 'step', workflow: 'Write', step: 'Check' }, here)).toBe('set on its step Check in Write');
  });
});
