/**
 * A RUN THE ENGINE HAS SUSPENDED IS NOT FINISHED (`engine-records.ts`), though the engine has stored a reply for it: in a
 * job runner handing its runs to the next, a run waiting in its sub-workflow step is suspended (`steps.ts`
 * `startedAndWaitedFor`), while the run its step started goes on in the next process. That run carries on, and its
 * workflow's run limit counts the suspended run.
 *
 * Read as finished, the suspended run had "ended": at 23:12 UTC on 2026-11-21 Write C runs 10a7d7ed and f0a4b8ef stood down
 * on the reload, and Decompile run 9c8e3543 above them gave its function back.
 */
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Crypto, Deferred, Duration, Effect, Exit, Layer, ManagedRuntime, Option, pipe, Schema } from 'effect';
import { ClusterWorkflowEngine, RunnerAddress } from 'effect/cluster';
import type { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, RunLimitReached, sqliteStorage } from './index';
import { SET_WORKFLOW_RUNS_SQL } from './storage/budgets';
import { ensureEngineIndexes } from './storage/engine-records';
import { lockRetryingSingleRunner } from './storage/engine-storage';

const scratch = path.join(import.meta.dir, '..', '.scratch', `suspended-run-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const engineFile = path.join(scratch, 'engine.db');
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
const ABOVE = 'Above';
budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(ABOVE, 1, Date.now() / 1000);

const CryptoLive = Layer.succeed(Crypto.Crypto, Crypto.make({
  randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, data) => Effect.promise(async () => new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, new Uint8Array(data)))),
}));

/** Each step as it ran: which run, in which process. */
const ran: Array<{ readonly step: string; readonly run: string; readonly process: string }> = [];
/** The run below is in its Work step in the old process, held there until the test lets it finish. */
const working = Effect.runSync(Deferred.make<void>());
const letWorkFinish = Effect.runSync(Deferred.make<void>());
/** Its Next step, in the new process, is held too, so the run above stays suspended while the test reads its limit. */
const nextRunning = Effect.runSync(Deferred.make<void>());
const letNextFinish = Effect.runSync(Deferred.make<void>());

/** One job runner: its platform, the same workflows defined on it, and its engine with a runner address of its own. */
const jobRunner = (name: 'old' | 'new', pid: number) => {
  const processes = { thisProcess: () => ({ pid, startedAt: 0 }), isAlive: () => true };
  const platform = createWorkflowPlatform<never>({
    project: {
      sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
      texts: { write: () => '', read: () => '' },
      runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
      processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
    },
    storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => engineFile, budgetsFile: () => budgetsFile, processes }),
  });
  const { defineStep, defineSubWorkflow, defineWorkflow } = platform.steps;
  const step = (stepName: string) => defineStep({ name: stepName, runs: 'deterministic', description: stepName, at: import.meta.path, success: Schema.Number });
  const said = (stepName: string, run: string, value: number) => Effect.sync(() => {
    ran.push({ step: stepName, run, process: name });
    return value;
  });

  // The run below: its Work step waits in the old process to be let go, as an agent's call would still be going, and its
  // Next step in the new process.
  const WORK = step('Work');
  const NEXT = step('Next');
  const Below = defineWorkflow({
    item: null, at: import.meta.path, description: 'Works, then goes on.', steps: () => [WORK, NEXT],
    graph: () => [{ from: RUN_STARTS, to: WORK.name, when: 'each run' }, { from: WORK.name, to: NEXT.name, when: 'always' }, { from: NEXT.name, to: RUN_ENDS, when: 'always' }],
  })('Below', { payload: { above: Schema.String }, idempotencyKey: ({ above }) => above, success: Schema.Number, error: Schema.String });
  const belowLive = Below.toLayer(({ above }) => Effect.gen(function* () {
    const worked = yield* WORK.run(Effect.andThen(said('Work', above, 1), name === 'new' ? Effect.succeed(1) : Effect.andThen(Deferred.succeed(working, undefined), Effect.as(Deferred.await(letWorkFinish), 1))));
    return yield* NEXT.run(Effect.andThen(said('Next', above, worked + 1), (value) => name === 'old' ? Effect.succeed(value) : Effect.andThen(Deferred.succeed(nextRunning, undefined), Effect.as(Deferred.await(letNextFinish), value))));
  }));

  // The run above: waits in its sub-workflow step for the run below, then reads what it gave.
  const BELOW = defineSubWorkflow({ workflow: Below, at: import.meta.path, success: Schema.Number });
  const AFTER = step('After');
  const Above = defineWorkflow({
    item: null, at: import.meta.path, description: 'Runs a sub-workflow, then reads it.', steps: () => [BELOW, AFTER],
    graph: () => [{ from: RUN_STARTS, to: BELOW.name, when: 'each run' }, { from: BELOW.name, to: AFTER.name, when: 'always' }, { from: AFTER.name, to: RUN_ENDS, when: 'always' }],
  })(ABOVE, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
  const aboveLive = Above.toLayer(({ run }) => Effect.gen(function* () {
    const below = yield* BELOW.run({ above: run });
    return yield* AFTER.run(said('After', run, below + 10));
  }));

  const runtime = ManagedRuntime.make(pipe(
    Layer.mergeAll(aboveLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, belowLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>),
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provideMerge(lockRetryingSingleRunner({ runnerAddress: Option.some(RunnerAddress.make(`job-runner-${name}`, pid)) })),
    Layer.provideMerge(SqliteClient.layer({ filename: engineFile, busyTimeout: Duration.zero })),
    Layer.provideMerge(CryptoLive),
  ));
  return { platform, runtime, Above };
};

/** Whether `promise` settles within `ms`. */
const within = (promise: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

/** What the engine's file holds as the last reply to a run's run message: `Suspended`, `Complete`, or none. */
const replyOfRun = (run: string): string | null => {
  const db = new Database(engineFile, { readonly: true });
  try {
    const row = db.query(`SELECT json_extract(r.payload, '$.value._tag') AS tag FROM cluster_messages m JOIN cluster_replies r ON r.request_id = m.request_id
      WHERE m.tag = 'run' AND m.entity_id = ?`).get(run) as { tag: string } | null;
    return row === null ? null : row.tag;
  } finally {
    db.close();
  }
};

test('a run suspended mid-handover is not finished: the run its sub-workflow step started carries on, and its run limit counts it', async () => {
  const old = jobRunner('old', 2001);
  await old.runtime.runPromise(old.Above.execute({ run: 'first' }, { discard: true }));
  await Effect.runPromise(Deferred.await(working));
  ensureEngineIndexes(engineFile);
  const aboveRun = await Effect.runPromise(old.Above.executionId({ run: 'first' }));
  const next = jobRunner('new', 2002);
  await next.runtime.runPromise(Effect.void);

  // What `job-runner.ts` does on SIGTERM: waiting steps let go, and the engine closes. The run above, waiting in its
  // sub-workflow step, is suspended; the run below's Work step finishes meanwhile, and its Next step runs in the new process.
  old.platform.wakes.releaseWaiting();
  const closed = old.runtime.dispose();
  await Bun.sleep(500);
  await Effect.runPromise(Deferred.succeed(letWorkFinish, undefined));
  expect(await within(closed, 10_000)).toBe(true);
  expect(await within(Effect.runPromise(Deferred.await(nextRunning)), 30_000)).toBe(true);
  expect(replyOfRun(aboveRun)).toBe('Suspended');

  // Suspended, it is still going: counted against its workflow's run limit of 1, so a second run does not start.
  expect(await next.runtime.runPromise(next.platform.steps.runningRuns(ABOVE))).toBe(1);
  expect(await next.runtime.runPromise(next.platform.steps.runsOldestFirst([ABOVE]))).toEqual([aboveRun]);
  const second = await next.runtime.runPromiseExit(Effect.timeout(next.Above.execute({ run: 'second' }), '5 seconds'));
  expect(Exit.isFailure(second) && Cause.squash(second.cause)).toBeInstanceOf(RunLimitReached);

  await Effect.runPromise(Deferred.succeed(letNextFinish, undefined));
  const result = next.runtime.runPromise(Effect.gen(function* () {
    for (;;) {
      const r = yield* next.Above.poll(aboveRun);
      if (Option.isSome(r) && r.value._tag === 'Complete') return JSON.stringify(r.value.exit);
      yield* Effect.sleep(200);
    }
  }));
  expect(await within(result, 30_000)).toBe(true);
  // The run below carried on in the new process, and the run above read what it gave: 2 from it, plus 10.
  expect(await result).toContain('"value":12');
  expect(ran.filter((r) => r.step !== 'Work').map((r) => `${r.step} of ${r.run} in the ${r.process} process`)).toEqual(['Next of first in the new process', 'After of first in the new process']);
  await next.runtime.dispose();
}, 90_000);
