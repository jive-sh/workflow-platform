/** A RUN THAT TAKES AN EDGE ITS WORKFLOW DOES NOT DECLARE FAILS, in a test; one that keeps to its graph does not. */
import { afterAll, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Layer, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, edgeDeclared, RUN_ENDS, RUN_STARTS, sqliteStorage } from './index';

const scratch = path.join(import.meta.dir, '..', '.scratch', `graph-${process.pid}`);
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
const { defineStep, defineWorkflow } = platform.steps;

const A = defineStep({ name: 'A', agent: false, shared: true, description: 'A.', at: import.meta.path, success: Schema.Number });
const B = defineStep({ name: 'B', agent: false, shared: true, description: 'B.', at: import.meta.path, success: Schema.Number });

const flow = (name: string, body: Effect.Effect<number, string, WorkflowEngine.WorkflowInstance | WorkflowEngine.WorkflowEngine>) => {
  const W = defineWorkflow({
    phase: 'main', item: null, at: import.meta.path, description: 'Test.', steps: () => [A, B],
    graph: () => [{ from: RUN_STARTS, to: A.name, when: 'each run' }, { from: A.name, to: RUN_ENDS, when: 'always' }],
  })(name, { payload: { turn: Schema.Number }, idempotencyKey: ({ turn }) => String(turn), success: Schema.Number, error: Schema.String });
  const live = W.toLayer(() => body);
  return Effect.runPromise(pipe(
    Effect.exit(W.execute({ turn: 1 })),
    Effect.provide(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory))),
  ) as Effect.Effect<Exit.Exit<number, string>>);
};

test('a run that keeps to its graph ends; one that takes an undeclared edge fails, naming it', async () => {
  expect(Exit.isSuccess(await flow('Keeps to its graph', A.run(Effect.succeed(1))))).toBe(true);
  const strays = await flow('Takes an undeclared edge', Effect.flatMap(A.run(Effect.succeed(1)), () => B.run(Effect.succeed(2))));
  expect(Exit.isFailure(strays)).toBe(true);
  const defect = Exit.isFailure(strays) ? Cause.squash(strays.cause) : null;
  expect(defect instanceof Error ? defect.message : String(defect)).toContain('a run took an edge its workflow does not declare: Takes an undeclared edge: A to B');
});

test('a move is declared from the step before, or from any failed step by its failure edge, and a retry is no move', () => {
  const graph = [{ from: RUN_STARTS, to: 'A', when: '' }, { from: 'A', to: 'B', when: '' }, { from: 'a step fails', to: 'C', when: '' }];
  expect(edgeDeclared(graph, null, 'A')).toBe(true);
  expect(edgeDeclared(graph, null, 'B')).toBe(false);
  expect(edgeDeclared(graph, { step: 'A', failed: false }, 'B')).toBe(true);
  expect(edgeDeclared(graph, { step: 'B', failed: false }, 'C')).toBe(false);
  expect(edgeDeclared(graph, { step: 'B', failed: true }, 'C')).toBe(true);
  expect(edgeDeclared(graph, { step: 'B', failed: true }, 'B')).toBe(true);
});
