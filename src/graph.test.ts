/** A RUN THAT TAKES AN EDGE ITS WORKFLOW DOES NOT DECLARE FAILS, in a test; one that keeps to its graph does not. */
import { afterAll, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Layer, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, edgeDeclared, RUN_ENDS, RUN_STARTS, sqliteStorage, sqliteStore } from './index';

const scratch = path.join(import.meta.dir, '..', '.scratch', `graph-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'none.db'), budgetsFile: () => path.join(scratch, 'none.db'), processes }),
});
const { defineStep, defineWorkflow } = platform.steps;

const A = defineStep({ name: 'A', runs: 'deterministic', shared: true, description: 'A.', at: import.meta.path, success: Schema.Number });
const B = defineStep({ name: 'B', runs: 'deterministic', shared: true, description: 'B.', at: import.meta.path, success: Schema.Number });

const flow = (name: string, body: Effect.Effect<number, string, WorkflowEngine.WorkflowInstance | WorkflowEngine.WorkflowEngine>) => {
  const W = defineWorkflow({
    item: null, at: import.meta.path, description: 'Test.', steps: () => [A, B],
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

/**
 * A STEP A STOPPED PROCESS LEFT OPEN IS NO MOVE: the run that process had going resumes in the next one at that same step,
 * and the move is checked from the run's last step that ended. Read from the open record, it was "B to B", which no graph
 * declares (jive-sh/workflow-platform#40).
 */
test('a step resumed in another process after its process stopped is checked from the last step that ended', async () => {
  const recordsFile = path.join(scratch, 'resumed.db');
  const stopped = sqliteStore({ file: () => recordsFile, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 1 }), isAlive: () => false } });
  const resuming = { thisProcess: () => ({ pid: process.pid, startedAt: 2 }), isAlive: () => true };
  const next = createWorkflowPlatform<never>({
    project: {
      sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
      texts: { write: () => '', read: () => '' },
      runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
      processes: resuming, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
    },
    storage: sqliteStorage({ stepRecordsFile: () => recordsFile, engineFile: () => path.join(scratch, 'none.db'), budgetsFile: () => path.join(scratch, 'none.db'), processes: resuming }),
  });
  const FIRST = next.steps.defineStep({ name: 'First', runs: 'deterministic', shared: true, description: 'First.', at: import.meta.path, success: Schema.Number });
  const SECOND = next.steps.defineStep({ name: 'Second', runs: 'deterministic', shared: true, description: 'Second.', at: import.meta.path, success: Schema.Number });
  const Resumed = next.steps.defineWorkflow({
    item: null, at: import.meta.path, description: 'Test.', steps: () => [FIRST, SECOND],
    graph: () => [{ from: RUN_STARTS, to: FIRST.name, when: 'each run' }, { from: FIRST.name, to: SECOND.name, when: 'always' }, { from: SECOND.name, to: RUN_ENDS, when: 'always' }],
  })('Resumed', { payload: { turn: Schema.Number }, idempotencyKey: ({ turn }) => String(turn), success: Schema.Number, error: Schema.String });
  const run = await Effect.runPromise(Resumed.executionId({ turn: 1 }));

  // The stopped process ran First, then stopped inside Second: Second's record stays open, its owner gone.
  const first = (await Effect.runPromise(stopped.stepRecords.openStepRun({ workflow: 'Resumed', run, step: FIRST.name, call: null, agent: false, subject: null, version: 'v1' })))!;
  await Effect.runPromise(stopped.stepRecords.closeStepRun({
    id: first, outcome: 'success', reason: null, error: null, spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, compiles: 0, requests: 0 },
    subject: null, used: { childCpuSeconds: 0, ownCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0, compiles: 0 }, scope: 'shared',
  }));
  await Effect.runPromise(stopped.stepRecords.openStepRun({ workflow: 'Resumed', run, step: SECOND.name, call: null, agent: false, subject: null, version: 'v1' }));

  // The next process resumes the run: the engine replays First, and Second runs again from its start.
  const live = Resumed.toLayer(() => SECOND.run(Effect.succeed(2)));
  const resumed = await Effect.runPromise(pipe(
    Effect.exit(Resumed.execute({ turn: 1 })),
    Effect.provide(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory))),
  ) as Effect.Effect<Exit.Exit<number, string>>);
  const failure = Exit.isFailure(resumed) ? Cause.squash(resumed.cause) : null;
  expect(failure instanceof Error ? failure.message : failure).toBeNull();
  expect(Exit.isSuccess(resumed) ? resumed.value : null).toBe(2);
});
