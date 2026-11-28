/**
 * THE PLATFORM'S OWN WORKFLOWS (`system-workflows.ts`), on an app that defines none of its own code for them:
 *
 *   1. Every app has Retention, declared by the platform, marked as the platform's, apart from the app's top-level
 *      workflows, its step inheriting the app's settings, "set on the app".
 *   2. An app cannot amend it: a workflow of its name, or one holding it as a step, fails the app's start; the app's
 *      definer has no way to define the platform's; a schedule for no such workflow, or a broken one, is refused.
 *   3. The app sets its schedule.
 *   4. Retention runs on its own: a run deletes what the app's settings keep no longer, and its step's record says how many
 *      it deleted.
 */
import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { Effect, Layer, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, retentionPassWords, sqliteStorage, SYSTEM_WORKFLOW_SCHEDULES, type WorkflowProject } from './index';
import { retentionWords } from './dashboard/setting-words';

const scratch = path.join(import.meta.dir, '..', '.scratch', `system-workflows-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
new Database(path.join(scratch, 'engine.db'), { create: true })
  .exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER, payload TEXT);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const recordsFile = path.join(scratch, 'records.db');

/** An app's platform: its facts, the settings it gives once, and nothing else of its own. */
const appPlatform = (more: Pick<WorkflowProject, 'settings' | 'systemSchedules'>) => createWorkflowPlatform<never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
    ...more,
  },
  storage: sqliteStorage({ stepRecordsFile: () => recordsFile, engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => path.join(scratch, 'none.db'), processes }),
});

const platform = appPlatform({ settings: { retentionDays: 3, keepAtLeastRuns: 20, model: 'app-model' } });

describe('1. every app has Retention, which it never defined', () => {
  test('declared by the platform, marked as its own, one step', () => {
    const retention = platform.steps.declaredWorkflows().find((d) => d.name === 'Retention');
    expect({ system: retention?.system, steps: retention?.steps().map((s) => s.name) }).toEqual({ system: true, steps: ['Prune'] });
    expect(platform.system.workflows.map((w) => w.name)).toEqual(['Retention']);
  });
  test("a page shows it apart from the app's top-level workflows, its step's records kept as the app sets, in words", async () => {
    const view = await Effect.runPromise(platform.view({ now: 1_800_000_000, top: 'App top' }));
    const shown = view.workflows.find((w) => w.name === 'Retention')!;
    expect({ system: view.system, outermost: view.outermost, flagged: shown.system }).toEqual({ system: ['Retention'], outermost: [], flagged: true });
    expect(shown.steps[0]!.retention.days).toEqual({ value: 3, setOn: { kind: 'app' } });
    expect(retentionWords(shown.steps[0]!.retention, { workflow: 'Retention', step: 'Prune' })).toBe('keeps 3 days, at least 20 runs (set on the app)');
  });
});

describe('2. an app cannot amend it', () => {
  const { defineWorkflow, defineWorkflowStep, defineSubWorkflow } = platform.steps;
  const payload = { payload: { run: Schema.String }, idempotencyKey: ({ run }: { readonly run: string }) => run, success: Schema.Void, error: Schema.String };
  test.each([
    { name: 'a workflow of its name', define: () => defineWorkflow({ item: null, at: import.meta.path, description: 'Mine.', steps: () => [] })('Retention', payload), says: 'the app defines no workflow of its name' },
    { name: 'a workflow holding it as a step on its own trigger', define: () => defineWorkflowStep('Retention'), says: 'no workflow of the app has it as a step' },
    { name: 'a workflow holding it as a sub-workflow step', define: () => defineSubWorkflow({ workflow: { _tag: 'Retention', execute: () => Effect.void, executionId: () => Effect.succeed('x') }, at: import.meta.path, success: Schema.Void }), says: 'no workflow of the app has it as a step' },
  ])('$name fails the app\'s start, naming what the app may set', ({ define, says }) => {
    expect(define).toThrow(`Retention is one of the platform's own workflows, so ${says}: its schedule and run limit are the app's to set, and its steps change only with the platform`);
  });
  test("the app's definer has no way to define one of the platform's", () => {
    expect('oneStepSystemWorkflow' in platform.steps).toBe(false);
  });
  test.each([
    { name: 'a schedule for no such workflow', schedules: { Cleanup: { everySeconds: 60 } }, says: "the app sets a schedule for Cleanup, which is none of the platform's own workflows (Retention)" },
    { name: 'a schedule of no whole number of seconds', schedules: { Retention: { everySeconds: 0.5 } }, says: 'Retention: its schedule must be a whole number of seconds, at least 1, not 0.5' },
  ])('$name is refused', ({ schedules, says }) => {
    expect(() => appPlatform({ systemSchedules: schedules as NonNullable<WorkflowProject['systemSchedules']> })).toThrow(says);
  });
});

test('3. the app sets its schedule; with none, it runs every hour', () => {
  expect(platform.system.workflows[0]!.everySeconds).toBe(SYSTEM_WORKFLOW_SCHEDULES.Retention.everySeconds);
  expect(SYSTEM_WORKFLOW_SCHEDULES.Retention.everySeconds).toBe(3600);
  expect(appPlatform({ systemSchedules: { Retention: { everySeconds: 600 } } }).system.workflows[0]!.everySeconds).toBe(600);
});

test("4. Retention runs on its own: a run deletes what the app's settings keep no longer, and its step's record says how many", async () => {
  const now = Date.now() / 1000;
  const recordOf = async (r: { readonly run: string; readonly daysAgo: number }) => {
    const id = (await Effect.runPromise(platform.storage.stepRecords.openStepRun({ workflow: 'App work', run: r.run, step: 'Work', call: null, agent: false, subject: null, version: 'v1' })))!;
    const db = new Database(recordsFile);
    db.query('UPDATE step_runs SET started = ?, ended = ?, outcome = ? WHERE id = ?').run(now - r.daysAgo * 86_400 - 60, now - r.daysAgo * 86_400, 'success', id);
    db.close();
  };
  // A workflow no longer declared: the app's 3 days hold for its records.
  await recordOf({ run: 'five days ago', daysAgo: 5 });
  await recordOf({ run: 'four days ago', daysAgo: 4 });
  await recordOf({ run: 'two days ago', daysAgo: 2 });
  // An app that keeps no step's runs for being among its newest, so the pass deletes all that is past its 3 days.
  const noFloor = appPlatform({ settings: { retentionDays: 3, keepAtLeastRuns: 0 } });
  const retention = noFloor.system.workflows[0]!;
  await Effect.runPromise(pipe(
    retention.run(1),
    Effect.provide(pipe(noFloor.system.layer as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory))),
  ) as Effect.Effect<void>);
  const db = new Database(recordsFile, { readonly: true });
  try {
    expect((db.query("SELECT run FROM step_runs WHERE workflow = 'App work' ORDER BY id").all() as ReadonlyArray<{ run: string }>).map((r) => r.run)).toEqual(['two days ago']);
    const own = db.query("SELECT step, outcome, reason FROM step_runs WHERE workflow = 'Retention'").all();
    expect(own).toEqual([{ step: 'Prune', outcome: 'success', reason: retentionPassWords({ records: 2, parts: 0, runTasks: 0, runTaskNotes: 0 }) }]);
    expect(retentionPassWords({ records: 2, parts: 0, runTasks: 0, runTaskNotes: 0 })).toBe('deleted 2 step records, 0 per-item parts of them, and 0 tasks that were runs with 0 notes');
  } finally {
    db.close();
  }
});
