/**
 * THE SETTINGS A WORKFLOW TREE INHERITS (`settings.ts`), and the words a step's box says them in (`setting-words.ts`):
 *
 *   1. Set at the top, every step below inherits it, at any depth, through a workflow step and a sub-workflow step alike.
 *   2. A step's own value overrides what it inherits, for itself alone.
 *   3. A sub-workflow step's value, or a workflow's own, overrides for every step under it.
 *   4. Set nowhere: records are kept 7 days, and there is no model.
 *   5. A workflow two workflows hold, handing it different values, is a fault in their declarations.
 *   6. The box says the value and where it is set, in words.
 *   7. The app sets each above every workflow, over the platform's default; a workflow or a step below still overrides it.
 *   8. The fewest runs kept however old (10,000 where nothing sets it) resolves the same way, and a value set while the app
 *      runs, on the app, a workflow or a step, wins over the code's at its level.
 */
import { describe, expect, test } from 'bun:test';
import { modelWords, retentionWords, setOnWords } from './dashboard/setting-words';
import { checkedSettings, PLATFORM_DEFAULTS, settingValueRefusal, stepSetting, workflowSetting, type InheritedSettings, type SettingsDeclared, type SettingsTree, type StoredSetting } from './settings';

/** A declared workflow: its name, what it sets, and its steps, each a plain step or a step that is a workflow. */
const workflow = (name: string, sets: InheritedSettings, steps: ReadonlyArray<{ readonly name: string; readonly workflow?: string } & InheritedSettings>): SettingsDeclared =>
  ({ name, ...sets, steps: () => steps });
/** Declared workflows under an app that sets nothing: what sections 1 to 6 read. */
const withNoApp = (declared: ReadonlyArray<SettingsDeclared>): SettingsTree => ({ declared, app: {}, stored: [] });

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
    expect(stepSetting(withNoApp(tree), { ...at, name: 'retentionDays' })).toEqual({ value: 7, setOn: { kind: 'workflow', workflow: 'Top' } });
    expect(stepSetting(withNoApp(tree), { ...at, name: 'model' })).toEqual({ value: 'top-model', setOn: { kind: 'workflow', workflow: 'Top' } });
  });
});

test('2. a step\'s own value overrides what it inherits, for itself alone', () => {
  expect(stepSetting(withNoApp(tree), { workflow: 'Work', step: 'Check', name: 'retentionDays' })).toEqual({ value: 30, setOn: { kind: 'step', workflow: 'Work', step: 'Check' } });
  expect(stepSetting(withNoApp(tree), { workflow: 'Write', step: 'Polish', name: 'model' })).toEqual({ value: 'polish-model', setOn: { kind: 'step', workflow: 'Write', step: 'Polish' } });
  // Its siblings still inherit from the top.
  expect(stepSetting(withNoApp(tree), { workflow: 'Work', step: 'Pick', name: 'retentionDays' }).value).toBe(7);
  expect(stepSetting(withNoApp(tree), { workflow: 'Write', step: 'Draft', name: 'model' }).value).toBe('top-model');
});

describe('3. a sub-workflow step\'s value, or a workflow\'s own, overrides for every step under it', () => {
  test('on the sub-workflow step', () => {
    const overridden = tree.map((d) => (d.name === 'Work' ? workflow('Work', {}, [{ name: 'Pick' }, { name: 'Write', workflow: 'Write', model: 'write-model', retentionDays: 2 }]) : d));
    expect(stepSetting(withNoApp(overridden), { workflow: 'Write', step: 'Draft', name: 'model' })).toEqual({ value: 'write-model', setOn: { kind: 'step', workflow: 'Work', step: 'Write' } });
    expect(stepSetting(withNoApp(overridden), { workflow: 'Write', step: 'Draft', name: 'retentionDays' })).toEqual({ value: 2, setOn: { kind: 'step', workflow: 'Work', step: 'Write' } });
    // A step that sets its own still wins under it; a step beside the sub-workflow step is not under it.
    expect(stepSetting(withNoApp(overridden), { workflow: 'Write', step: 'Polish', name: 'model' }).value).toBe('polish-model');
    expect(stepSetting(withNoApp(overridden), { workflow: 'Work', step: 'Pick', name: 'model' }).value).toBe('top-model');
  });
  test('on a workflow in the middle', () => {
    const overridden = tree.map((d) => (d.name === 'Part' ? workflow('Part', { retentionDays: 14 }, [{ name: 'Work', workflow: 'Work' }]) : d));
    expect(stepSetting(withNoApp(overridden), { workflow: 'Write', step: 'Draft', name: 'retentionDays' })).toEqual({ value: 14, setOn: { kind: 'workflow', workflow: 'Part' } });
    expect(workflowSetting(withNoApp(overridden), { workflow: 'Top', name: 'retentionDays' }).value).toBe(7);
  });
});

test('4. set nowhere: records are kept 7 days, and there is no model', () => {
  const bare = [workflow('Alone', {}, [{ name: 'Step' }])];
  expect(stepSetting(withNoApp(bare), { workflow: 'Alone', step: 'Step', name: 'retentionDays' })).toEqual({ value: 7, setOn: { kind: 'platform default' } });
  expect(stepSetting(withNoApp(bare), { workflow: 'Alone', step: 'Step', name: 'model' })).toEqual({ value: null, setOn: { kind: 'platform default' } });
});

test('5. a workflow two workflows hold, handing it different values, is a fault in their declarations', () => {
  const twoParents = [...tree, workflow('Other top', { model: 'other-model' }, [{ name: 'Write', workflow: 'Write' }])];
  expect(() => stepSetting(withNoApp(twoParents), { workflow: 'Write', step: 'Draft', name: 'model' })).toThrow('Write is a step of workflows that hand it different values of model: top-model and other-model');
  // Handing it the same value is no fault.
  const agreeing = [...tree, workflow('Other top', { model: 'top-model' }, [{ name: 'Write', workflow: 'Write' }])];
  expect(stepSetting(withNoApp(agreeing), { workflow: 'Write', step: 'Draft', name: 'model' }).value).toBe('top-model');
});

describe('6. the box says the value and where it is set, in words', () => {
  const here = { workflow: 'Work', step: 'Check' };
  test.each([
    { name: 'set on a workflow above', words: retentionWords({ days: { value: 7, setOn: { kind: 'workflow', workflow: 'Top' } }, atLeastRuns: { value: 10_000, setOn: { kind: 'platform default' } } }, here), says: "keeps 7 days (set on Top), at least 10,000 runs (the platform's default)" },
    { name: 'set on this step', words: retentionWords({ days: { value: 30, setOn: { kind: 'step', workflow: 'Work', step: 'Check' } }, atLeastRuns: { value: 10_000, setOn: { kind: 'platform default' } } }, here), says: "keeps 30 days (set on this step), at least 10,000 runs (the platform's default)" },
    { name: 'both set in one place, said once', words: retentionWords({ days: { value: 1, setOn: { kind: 'platform default' } }, atLeastRuns: { value: 1, setOn: { kind: 'platform default' } } }, here), says: "keeps 1 day, at least 1 run (the platform's default)" },
    { name: 'a workflow\'s own, on its own page', words: retentionWords({ days: { value: 7, setOn: { kind: 'workflow', workflow: 'Work' } }, atLeastRuns: { value: 10_000, setOn: { kind: 'workflow', workflow: 'Work' } } }, { workflow: 'Work', step: null }), says: 'keeps 7 days, at least 10,000 runs (set on this workflow)' },
    { name: 'a model set on a step above', words: modelWords({ value: 'claude-opus-5-5', setOn: { kind: 'step', workflow: 'Part', step: 'Work' } }, here), says: 'model claude-opus-5-5 (set on its step Work in Part)' },
    { name: 'no model set', words: modelWords({ value: null, setOn: { kind: 'platform default' } }, here), says: "no model set (the platform's default): its agent steps fail until one is" },
  ])('$name', ({ words, says }) => expect(words).toBe(says));
  test('a step of the same name in another workflow is not this step', () => {
    expect(setOnWords({ kind: 'step', workflow: 'Write', step: 'Check' }, here)).toBe('set on its step Check in Write');
  });
});

describe('7. the app sets each above every workflow, over the platform\'s default, and a workflow or a step below still overrides it', () => {
  // The same tree with nothing set at its top: what the app gives the platform once is what every step inherits.
  const untopped = tree.map((d) => (d.name === 'Top' ? workflow('Top', {}, [{ name: 'Part', workflow: 'Part' }]) : d));
  const app: SettingsTree = { declared: untopped, app: { retentionDays: 7, model: 'app-model' }, stored: [] };
  test.each([
    { name: 'the top itself', setting: workflowSetting(app, { workflow: 'Top', name: 'retentionDays' }) },
    { name: 'a step two workflows down', setting: stepSetting(app, { workflow: 'Work', step: 'Pick', name: 'retentionDays' }) },
    { name: 'a step under a sub-workflow step', setting: stepSetting(app, { workflow: 'Write', step: 'Draft', name: 'retentionDays' }) },
  ])('$name keeps the app\'s 7 days, set on the app', ({ setting }) => expect(setting).toEqual({ value: 7, setOn: { kind: 'app' } }));
  test('its model too, and the words a box says it in name the app', () => {
    const model = stepSetting(app, { workflow: 'Write', step: 'Draft', name: 'model' });
    expect(model).toEqual({ value: 'app-model', setOn: { kind: 'app' } });
    expect(modelWords(model, { workflow: 'Write', step: 'Draft' })).toBe('model app-model (set on the app)');
    const at = { workflow: 'Work', step: 'Pick' };
    expect(retentionWords({ days: stepSetting(app, { ...at, name: 'retentionDays' }), atLeastRuns: stepSetting({ ...app, app: { ...app.app, keepAtLeastRuns: 10_000 } }, { ...at, name: 'keepAtLeastRuns' }) }, at)).toBe('keeps 7 days, at least 10,000 runs (set on the app)');
  });
  test('a step\'s own value and a workflow\'s own still override it', () => {
    expect(stepSetting(app, { workflow: 'Work', step: 'Check', name: 'retentionDays' })).toEqual({ value: 30, setOn: { kind: 'step', workflow: 'Work', step: 'Check' } });
    expect(stepSetting(app, { workflow: 'Write', step: 'Polish', name: 'model' })).toEqual({ value: 'polish-model', setOn: { kind: 'step', workflow: 'Write', step: 'Polish' } });
    const partKeeps14: SettingsTree = { ...app, declared: untopped.map((d) => (d.name === 'Part' ? workflow('Part', { retentionDays: 14 }, [{ name: 'Work', workflow: 'Work' }]) : d)) };
    expect(stepSetting(partKeeps14, { workflow: 'Write', step: 'Draft', name: 'retentionDays' })).toEqual({ value: 14, setOn: { kind: 'workflow', workflow: 'Part' } });
  });
  test('an app that sets only one leaves the other at the platform\'s default', () => {
    const retentionOnly: SettingsTree = { declared: untopped, app: { retentionDays: 3 }, stored: [] };
    expect(stepSetting(retentionOnly, { workflow: 'Work', step: 'Pick', name: 'retentionDays' })).toEqual({ value: 3, setOn: { kind: 'app' } });
    expect(stepSetting(retentionOnly, { workflow: 'Work', step: 'Pick', name: 'model' })).toEqual({ value: null, setOn: { kind: 'platform default' } });
  });
});

describe('8. the fewest runs kept however old is a setting like any other, and both retention settings set while the app runs win over the code\'s at their level', () => {
  const untopped = tree.map((d) => (d.name === 'Top' ? workflow('Top', {}, [{ name: 'Part', workflow: 'Part' }]) : d));
  const codeOnly: SettingsTree = { declared: untopped, app: { retentionDays: 7 }, stored: [] };
  const stored = (level: StoredSetting['level'], name: StoredSetting['name'], value: number | null): StoredSetting => ({ level, name, value, changedAt: 1 });
  test('set nowhere, each step keeps its newest 10,000 runs, the platform\'s default', () => {
    expect(PLATFORM_DEFAULTS.keepAtLeastRuns).toBe(10_000);
    expect(stepSetting(codeOnly, { workflow: 'Work', step: 'Pick', name: 'keepAtLeastRuns' })).toEqual({ value: 10_000, setOn: { kind: 'platform default' } });
  });
  test.each([
    { name: 'on the app', at: stored({ kind: 'app' }, 'keepAtLeastRuns', 50), setOn: { kind: 'app' } },
    { name: 'on a workflow above', at: stored({ kind: 'workflow', workflow: 'Part' }, 'keepAtLeastRuns', 50), setOn: { kind: 'workflow', workflow: 'Part' } },
    { name: 'on the step itself', at: stored({ kind: 'step', workflow: 'Work', step: 'Pick' }, 'keepAtLeastRuns', 50), setOn: { kind: 'step', workflow: 'Work', step: 'Pick' } },
  ])('stored $name, a step inherits it', ({ at, setOn }) => {
    expect(stepSetting({ ...codeOnly, stored: [at] }, { workflow: 'Work', step: 'Pick', name: 'keepAtLeastRuns' })).toEqual({ value: 50, setOn });
  });
  test.each([
    { name: 'the app\'s', code: { ...codeOnly, app: { retentionDays: 7 } }, at: stored({ kind: 'app' }, 'retentionDays', 2), setOn: { kind: 'app' } },
    { name: 'a workflow\'s', code: { ...codeOnly, declared: untopped.map((d) => (d.name === 'Part' ? workflow('Part', { retentionDays: 14 }, [{ name: 'Work', workflow: 'Work' }]) : d)) }, at: stored({ kind: 'workflow', workflow: 'Part' }, 'retentionDays', 2), setOn: { kind: 'workflow', workflow: 'Part' } },
    { name: 'a step\'s', code: codeOnly, at: stored({ kind: 'step', workflow: 'Work', step: 'Check' }, 'retentionDays', 2), setOn: { kind: 'step', workflow: 'Work', step: 'Check' } },
  ])('stored over $name code, it wins there', ({ code, at, setOn }) => {
    const step = at.level.kind === 'step' ? { workflow: 'Work', step: 'Check' } : { workflow: 'Write', step: 'Draft' };
    expect(stepSetting({ ...code, stored: [at] }, { ...step, name: 'retentionDays' })).toEqual({ value: 2, setOn });
  });
  test('a value stored as none puts its level back to the code\'s, and a level below still wins over one stored above', () => {
    expect(stepSetting({ ...codeOnly, stored: [stored({ kind: 'step', workflow: 'Work', step: 'Check' }, 'retentionDays', null)] }, { workflow: 'Work', step: 'Check', name: 'retentionDays' }))
      .toEqual({ value: 30, setOn: { kind: 'step', workflow: 'Work', step: 'Check' } });
    expect(stepSetting({ ...codeOnly, stored: [stored({ kind: 'app' }, 'retentionDays', 2)] }, { workflow: 'Work', step: 'Check', name: 'retentionDays' }).value).toBe(30);
  });
  test('a bad value is refused where it is written', () => {
    expect(settingValueRefusal('keepAtLeastRuns', 1.5)).toBe('the runs it keeps at least must be a whole number from 0, not 1.5');
    expect(settingValueRefusal('keepAtLeastRuns', 0)).toBeNull();
    expect(settingValueRefusal('retentionDays', 0)).toBe('its records must be kept a positive number of days, not 0');
    expect(() => checkedSettings({ what: 'Work', keepAtLeastRuns: -1 })).toThrow('Work: the runs it keeps at least must be a whole number from 0, not -1');
  });
});
