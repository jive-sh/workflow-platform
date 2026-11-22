/**
 * A JOB RUNNER HANDING ITS RUNS TO THE NEXT (`pick-wakes.ts` `releaseWaiting`, then its engine closed), on effect/cluster's
 * engine in one SQLite file, as the first project runs it: two processes, the old one draining while the new one runs.
 * A step running when the handover starts finishes where it is, the run goes on in the new process at its next step, and
 * the old process's engine closes in seconds.
 *
 * The run its sub-workflow step woke is the case that hung: from 22:10 UTC on 2026-11-21 four runs of Decompile sat
 * between steps for 13 minutes, until the old runner was killed.
 */
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Crypto, Deferred, Duration, Effect, Layer, ManagedRuntime, Option, pipe, Schema } from 'effect';
import { ClusterWorkflowEngine, RunnerAddress } from 'effect/cluster';
import type { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, sqliteStorage } from './index';
import { lockRetryingSingleRunner } from './storage/engine-storage';

const scratch = path.join(import.meta.dir, '..', '.scratch', `handover-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const engineFile = path.join(scratch, 'engine.db');
const budgetsFile = path.join(scratch, 'budgets.db');
new Database(budgetsFile, { create: true }).exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');

const CryptoLive = Layer.succeed(Crypto.Crypto, Crypto.make({
  randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, data) => Effect.promise(async () => new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, new Uint8Array(data)))),
}));

/** Each step as it ran: which run, in which process. */
const ran: Array<{ readonly step: string; readonly run: string; readonly process: string }> = [];
/** Both runs are in their Work step in the old process, held there until the test lets them finish. */
const bothWorking = Effect.runSync(Deferred.make<void>());
const letWorkFinish = Effect.runSync(Deferred.make<void>());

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
  // In the old process a run's Work step waits to be let go, as an agent's call would still be going.
  const work = (run: string) => Effect.andThen(said('Work', run, 1), name === 'new' ? Effect.succeed(1) : Effect.gen(function* () {
    if (ran.filter((r) => r.step === 'Work').length === 2) yield* Deferred.succeed(bothWorking, undefined);
    yield* Deferred.await(letWorkFinish);
    return 1;
  }));

  const READ = step('Read');
  const Child = defineWorkflow({
    item: null, at: import.meta.path, description: 'Reads.', steps: () => [READ],
    graph: () => [{ from: RUN_STARTS, to: READ.name, when: 'each run' }, { from: READ.name, to: RUN_ENDS, when: 'always' }],
  })('Child', { payload: { parent: Schema.String }, idempotencyKey: ({ parent }) => parent, success: Schema.Number, error: Schema.String });
  const childLive = Child.toLayer(({ parent }) => READ.run(said('Read', parent, 2)));

  // A run its sub-workflow step woke: the child's end sent the run above a wake, which waits on that run's reply.
  const CHILD = defineSubWorkflow({ workflow: Child, at: import.meta.path, success: Schema.Number });
  const WORK = step('Work');
  const AFTER = step('After');
  const Woken = defineWorkflow({
    item: null, at: import.meta.path, description: 'Runs a sub-workflow, then works.', steps: () => [CHILD, WORK, AFTER],
    graph: () => [
      { from: RUN_STARTS, to: CHILD.name, when: 'each run' }, { from: CHILD.name, to: WORK.name, when: 'always' },
      { from: WORK.name, to: AFTER.name, when: 'always' }, { from: AFTER.name, to: RUN_ENDS, when: 'always' },
    ],
  })('Woken', { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
  const wokenLive = Woken.toLayer(({ run }) => Effect.gen(function* () {
    const read = yield* CHILD.run({ parent: run });
    const worked = yield* WORK.run(work(run));
    return yield* AFTER.run(said('After', run, read + worked));
  }));

  // A run with no sub-workflow step: its own steps only.
  const LONE_WORK = step('Work');
  const LONE_AFTER = step('After');
  const Lone = defineWorkflow({
    item: null, at: import.meta.path, description: 'Works.', steps: () => [LONE_WORK, LONE_AFTER],
    graph: () => [{ from: RUN_STARTS, to: LONE_WORK.name, when: 'each run' }, { from: LONE_WORK.name, to: LONE_AFTER.name, when: 'always' }, { from: LONE_AFTER.name, to: RUN_ENDS, when: 'always' }],
  })('Lone', { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
  const loneLive = Lone.toLayer(({ run }) => Effect.gen(function* () {
    const worked = yield* LONE_WORK.run(work(run));
    return yield* LONE_AFTER.run(said('After', run, worked + 10));
  }));

  const runtime = ManagedRuntime.make(pipe(
    Layer.mergeAll(wokenLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, childLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, loneLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>),
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provideMerge(lockRetryingSingleRunner({ runnerAddress: Option.some(RunnerAddress.make(`job-runner-${name}`, pid)) })),
    Layer.provideMerge(SqliteClient.layer({ filename: engineFile, busyTimeout: Duration.zero })),
    Layer.provideMerge(CryptoLive),
  ));
  return { platform, runtime, Woken, Lone };
};

/** Whether `promise` settles within `ms`. */
const within = (promise: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

test('a handover while steps run: each finishes in the old process, its run goes on in the new one, and the old engine closes in seconds', async () => {
  const old = jobRunner('old', 1001);
  await old.runtime.runPromise(old.Woken.execute({ run: 'woken' }, { discard: true }));
  await old.runtime.runPromise(old.Lone.execute({ run: 'lone' }, { discard: true }));
  await Effect.runPromise(Deferred.await(bothWorking));
  const next = jobRunner('new', 1002);
  await next.runtime.runPromise(Effect.void);

  // What `job-runner.ts` does on SIGTERM: waiting steps let go, and the engine closes. The steps running finish meanwhile.
  old.platform.wakes.releaseWaiting();
  const closed = old.runtime.dispose();
  await Bun.sleep(500);
  await Effect.runPromise(Deferred.succeed(letWorkFinish, undefined));

  const result = (run: 'woken' | 'lone') => next.runtime.runPromise(Effect.gen(function* () {
    const workflow = run === 'woken' ? next.Woken : next.Lone;
    const id = yield* workflow.executionId({ run });
    for (;;) {
      const r = yield* workflow.poll(id);
      if (Option.isSome(r) && r.value._tag === 'Complete') return JSON.stringify(r.value.exit);
      yield* Effect.sleep(200);
    }
  }));
  const results = Promise.all([result('woken'), result('lone')]);
  expect(await within(closed, 10_000)).toBe(true);
  expect(await within(results, 30_000)).toBe(true);
  const [woken, lone] = await results;
  expect(woken).toContain('"value":3');
  expect(lone).toContain('"value":11');
  // The steps that were running finished once, where they ran; the step after each ran in the new process.
  expect(ran.filter((r) => r.step === 'Work').map((r) => `${r.run} in the ${r.process} process`).sort()).toEqual(['lone in the old process', 'woken in the old process']);
  expect(ran.filter((r) => r.step === 'After').map((r) => `${r.run} in the ${r.process} process`).sort()).toEqual(['lone in the new process', 'woken in the new process']);
  await next.runtime.dispose();
}, 90_000);
