/**
 * A WORKFLOW RUNS ONLY WHEN ITS INPUTS CHANGED: its trigger reads their fingerprint and starts nothing when it is the last
 * successful run's, whose result stands; and a run that succeeded on its last success's inputs is caught as work done twice.
 */
import { afterAll, expect, test } from 'bun:test';
import { Effect, Layer, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, rerunsOnUnchangedInputs, RUN_ENDS, RUN_STARTS, sqliteStorage } from './index';

const scratch = path.join(import.meta.dir, '..', '.scratch', `inputs-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<'main', never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'none.db'), budgetsFile: () => path.join(scratch, 'none.db'), processes }),
  rules: { urgent: () => false },
});
const { defineStep, defineWorkflow, runIfInputsChanged } = platform.steps;

let source = 'version 1';
let worked = 0;
const WORK = defineStep({ name: 'Work', agent: false, shared: true, description: 'Works.', at: import.meta.path, success: Schema.Number });
const Flow = defineWorkflow({
  phase: 'main', item: null, at: import.meta.path, description: 'Test.', steps: () => [WORK],
  graph: () => [{ from: RUN_STARTS, to: WORK.name, when: 'each run' }, { from: WORK.name, to: RUN_ENDS, when: 'always' }],
  inputs: { says: 'the source text', read: () => Effect.sync(() => source) },
})('Inputs test', { payload: { turn: Schema.Number }, idempotencyKey: ({ turn }) => String(turn), success: Schema.Number, error: Schema.String });
const live = Flow.toLayer(() => WORK.run(Effect.sync(() => { worked += 1; return worked; })));

const trigger = (turn: number) => Effect.runPromise(pipe(
  runIfInputsChanged({ workflow: 'Inputs test', payload: { turn }, wait: true }),
  Effect.provide(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory))),
) as Effect.Effect<'started' | 'unchanged'>);

test('it runs on new inputs, not again on the same, and again when they change; its result stands meanwhile', async () => {
  expect(await trigger(1)).toBe('started');
  expect(await trigger(2)).toBe('unchanged');
  expect(worked).toBe(1);
  expect(await Effect.runPromise(platform.storage.inputs.lastSuccess('Inputs test'))).toMatchObject({ inputs: 'version 1', outcome: 'success', result: '1' });
  source = 'version 2';
  expect(await trigger(3)).toBe('started');
  expect(worked).toBe(2);
  expect(rerunsOnUnchangedInputs(await Effect.runPromise(platform.storage.inputs.runsSince(0)))).toEqual([]);
});

test('a run that succeeded on its last success inputs is work done twice', () => {
  const run = (r: string, inputs: string) => ({ workflow: 'W', inputs, run: r, at: 0, outcome: 'success' as const, result: null });
  expect(rerunsOnUnchangedInputs([run('a', 'x'), run('b', 'y'), run('c', 'y')]).map((r) => r.run)).toEqual(['c']);
  expect(rerunsOnUnchangedInputs([run('a', 'x'), { ...run('b', 'x'), outcome: 'failure' }, run('c', 'x')]).map((r) => r.run)).toEqual(['c']);
});
