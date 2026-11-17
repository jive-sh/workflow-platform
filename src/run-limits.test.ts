/**
 * EVERY WORKFLOW'S RUN LIMIT HOLDS HOWEVER ITS RUNS START (`steps.ts` `gatedExecute`): a timer's or a request's as much as a
 * queue's. None set is no limit; at 0 nothing starts; at 1 a second run does not start while one is going, and a start of the
 * run already going joins it.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, RunLimitReached, sqliteStorage } from './index';
import { SET_WORKFLOW_RUNS_SQL } from './storage/budgets';

const scratch = path.join(import.meta.dir, '..', '.scratch', `run-limits-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
// The engine's records of its runs, as `effect/cluster` keeps them: the in-memory engine this test runs keeps none.
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<'upkeep', never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => budgetsFile, processes }),
  rules: { urgent: () => false },
});
const { defineStep, defineWorkflow } = platform.steps;

// A workflow a timer starts: no agent step, no list of work.
const NAME = 'Timer test';
const ran: string[] = [];
const TICK = defineStep({ name: 'Tick', agent: false, shared: true, description: 'One turn.', at: import.meta.path, success: Schema.Number });
const Timer = defineWorkflow({
  phase: 'upkeep', item: null, at: import.meta.path, description: 'Test.', steps: () => [TICK],
  graph: () => [{ from: RUN_STARTS, to: TICK.name, when: 'each run' }, { from: TICK.name, to: RUN_ENDS, when: 'always' }],
})(NAME, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
const live = Timer.toLayer(({ run }) => TICK.run(Effect.sync(() => { ran.push(run); return 1; })));
const runtime = ManagedRuntime.make(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
afterAll(() => runtime.dispose());

const setRuns = (runs: number | null) => budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(NAME, runs, Date.now() / 1000);
const going = async (run: string, request: number) =>
  engineDb.query("INSERT INTO cluster_messages VALUES (?, ?, ?, 'run', 0)").run(request, `Workflow/${NAME}`, await Effect.runPromise(Timer.executionId({ run })));

test('with no run limit set, a timer workflow starts as before', async () => {
  await runtime.runPromise(Timer.execute({ run: 'a' }));
  expect(ran).toEqual(['a']);
  expect((await Effect.runPromise(platform.limitsNow()))[NAME]).toEqual({ agents: null, runs: null, runsSet: false });
});

test('at 0 nothing starts: a discarded start starts nothing, and one waiting for its result fails with the limit', async () => {
  setRuns(0);
  await runtime.runPromise(Timer.execute({ run: 'b' }, { discard: true }));
  const waited = await runtime.runPromiseExit(Timer.execute({ run: 'c' }));
  expect(ran).toEqual(['a']);
  expect(Exit.isFailure(waited) && Cause.squash(waited.cause)).toBeInstanceOf(RunLimitReached);
  expect((await Effect.runPromise(platform.limitsNow()))[NAME]).toEqual({ agents: null, runs: 0, runsSet: true });
});

test('at 1 a second run does not start while one is going, the one going is joined, and back at no limit all start', async () => {
  setRuns(1);
  await going('d', 1);
  await runtime.runPromise(Timer.execute({ run: 'e' }, { discard: true }));
  expect(ran).toEqual(['a']);
  // The same run again is no new run: it starts (here it was only recorded as going).
  await runtime.runPromise(Timer.execute({ run: 'd' }));
  expect(ran).toEqual(['a', 'd']);
  setRuns(null);
  await runtime.runPromise(Timer.execute({ run: 'f' }));
  expect(ran).toEqual(['a', 'd', 'f']);
});
