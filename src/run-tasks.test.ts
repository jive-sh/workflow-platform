/**
 * A WORKFLOW THAT WORKS ON NO ITEM HAS ONE TASK A RUN (`tasks.ts` `runStarted`, `steps.ts` `tasksAreRuns`). Alex,
 * 2026-11-21: "a workflow is a workflow".
 *
 *   1. A run that succeeds leaves its task done; one that fails leaves it blocked, with the step it failed at; a run going
 *      has its task in progress.
 *   2. Every run keeps its task: none is deleted or folded into a count.
 *   3. Only a workflow on its own trigger with runs of its own: not one run as a step of another's run, nor one made of
 *      workflows, nor one with an item.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Effect, Layer, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, sqliteStorage, tasksAreRuns } from './index';
import { statusCounts } from './tasks';

const scratch = path.join(import.meta.dir, '..', '.scratch', `run-tasks-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
new Database(path.join(scratch, 'engine.db'), { create: true })
  .exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER, payload TEXT);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => path.join(scratch, 'none.db'), processes }),
});
const { defineStep, defineWorkflow, defineSubWorkflow, defineWorkflowStep, runIfInputsChanged } = platform.steps;

const NAME = 'Run tasks test';
let fails = false;
const WORK = defineStep({ name: 'Work', runs: 'deterministic', shared: true, description: 'Works, or fails when told to.', at: import.meta.path, success: Schema.Number });
const Flow = defineWorkflow({
  item: null, at: import.meta.path, description: 'Test.', steps: () => [WORK],
  graph: () => [{ from: RUN_STARTS, to: WORK.name, when: 'each run' }, { from: WORK.name, to: RUN_ENDS, when: 'always' }],
})(NAME, { payload: { turn: Schema.Number }, idempotencyKey: ({ turn }) => String(turn), success: Schema.Number, error: Schema.String });
const live = Flow.toLayer(() => WORK.run(fails ? Effect.fail('told to fail') : Effect.succeed(1)));
const trigger = (turn: number) => Effect.runPromise(pipe(
  Effect.result(runIfInputsChanged({ workflow: NAME, payload: { turn }, wait: true })),
  Effect.provide(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory))),
) as Effect.Effect<unknown>);

// A workflow a run of another starts as a step, and one made of workflows: neither has tasks of its own.
const PART = defineStep({ name: 'Part', runs: 'deterministic', shared: true, description: 'A part.', at: import.meta.path, success: Schema.Number });
const Child = defineWorkflow({ item: null, at: import.meta.path, description: 'Runs as a step.', steps: () => [PART] })('Run tasks child', { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
const CHILD = defineSubWorkflow({ workflow: Child, at: import.meta.path, success: Schema.Void });
defineWorkflow({ item: 'page', finishedWord: 'done', at: import.meta.path, description: 'Has an item.', steps: () => [CHILD], items: () => Effect.succeed([]), outcomes: () => [] })('Run tasks parent', { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });
defineWorkflow({ item: null, at: import.meta.path, description: 'Made of workflows.', steps: () => [defineWorkflowStep(NAME)] })('Run tasks whole', { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Void, error: Schema.String });

const counts = async () => { const summaries = await Effect.runPromise(platform.tasks.taskSummaries({ workflow: NAME })); return { summaries, counts: statusCounts(summaries) }; };

test('1. a run that succeeds leaves its task done, one that fails leaves it blocked with the step it failed at, and a run going has it in progress', async () => {
  await trigger(1);
  fails = true;
  await trigger(2);
  const read = await counts();
  expect(read.counts).toEqual({ queued: 0, 'in progress': 0, blocked: 1, done: 1 });
  expect(read.summaries.find((t) => t.status === 'blocked')?.why).toBe('failed at Work');
  // Its item is its run's id: with that run going, the task is in progress.
  const blocked = read.summaries.find((t) => t.status === 'blocked')!;
  const going = await Effect.runPromise(platform.tasks.taskSummaries({ workflow: NAME, running: new Map([[NAME, new Set([blocked.ref.item.toLowerCase()])]]) }));
  expect(going.find((t) => t.ref.item === blocked.ref.item)?.status).toBe('in progress');
});

test('2. every run keeps its task: a third run is a third task, the first two as they were', async () => {
  fails = false;
  await trigger(3);
  expect((await counts()).counts).toEqual({ queued: 0, 'in progress': 0, blocked: 1, done: 2 });
});

test('3. only a workflow on its own trigger with runs of its own and no item has its runs as its tasks', () => {
  const declared = platform.steps.declaredWorkflows();
  const of = (name: string) => tasksAreRuns(declared.find((d) => d.name === name)!, declared);
  expect({ own: of(NAME), asAStep: of('Run tasks child'), withAnItem: of('Run tasks parent'), madeOfWorkflows: of('Run tasks whole') })
    .toEqual({ own: true, asAStep: false, withAnItem: false, madeOfWorkflows: false });
});
