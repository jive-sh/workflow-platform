/**
 * EVERY WORKFLOW'S RUN LIMIT HOLDS HOWEVER ITS RUNS START (`steps.ts` `gatedExecute`): a timer's or a request's as much as a
 * queue's. None set is no limit; at 0 nothing starts; at 1 a second run does not start while one is going, and a start of the
 * run already going joins it. A run already going when its limit drops ends before it takes on more work
 * (`standDownIfSurplus`): in a workflow no budget keeps going, as these are, at its next Pick, or at its first step when
 * the engine resumes it.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, RunLimitReached, sqliteStorage, STOOD_DOWN } from './index';
import { SET_WORKFLOW_RUNS_SQL } from './storage/budgets';

const scratch = path.join(import.meta.dir, '..', '.scratch', `run-limits-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
// The engine's records of its runs, as `effect/cluster` keeps them: the in-memory engine this test runs keeps none.
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER, payload TEXT);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => budgetsFile, processes }),
});
const { defineStep, defineWorkflow } = platform.steps;

// A workflow a timer starts: no agent step, no list of work.
const NAME = 'Timer test';
const ran: string[] = [];
const TICK = defineStep({ name: 'Tick', runs: 'deterministic', shared: true, description: 'One turn.', at: import.meta.path, success: Schema.Number });
const Timer = defineWorkflow({
  item: null, at: import.meta.path, description: 'Test.', steps: () => [TICK],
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
  expect((await Effect.runPromise(platform.limitsNow()))[NAME]).toEqual({ agents: null, runs: null, runsSet: false, agentsSet: false });
});

test('at 0 nothing starts: a discarded start starts nothing, and one waiting for its result fails with the limit', async () => {
  setRuns(0);
  await runtime.runPromise(Timer.execute({ run: 'b' }, { discard: true }));
  const waited = await runtime.runPromiseExit(Timer.execute({ run: 'c' }));
  expect(ran).toEqual(['a']);
  expect(Exit.isFailure(waited) && Cause.squash(waited.cause)).toBeInstanceOf(RunLimitReached);
  expect((await Effect.runPromise(platform.limitsNow()))[NAME]).toEqual({ agents: null, runs: 0, runsSet: true, agentsSet: true });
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

test('a run the engine resumes while its run limit is 0 ends before its first step', async () => {
  setRuns(0);
  await going('g', 2);
  const resumed = await runtime.runPromiseExit(Timer.execute({ run: 'g' }));
  expect(ran).toEqual(['a', 'd', 'f']);
  expect(Exit.isFailure(resumed) && Cause.squash(resumed.cause)).toBe(STOOD_DOWN);
  setRuns(null);
});

// A workflow that takes item after item: Pick, Work, Record, and Pick again.
const LOOP = 'Loop test';
const queue = ['x', 'y', 'z'];
const worked: string[] = [];
const recorded: string[] = [];
const PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: 'The next item.', at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null });
const WORK = defineStep({ name: 'Work', runs: 'deterministic', shared: true, description: 'Works on it.', at: import.meta.path, success: Schema.String });
const RECORD = defineStep({ name: 'Record', runs: 'deterministic', shared: true, description: 'Records it.', at: import.meta.path, success: Schema.String });
const Loop = defineWorkflow({
  item: null, at: import.meta.path, description: 'Test.', steps: () => [PICK, WORK, RECORD],
  graph: () => [
    { from: RUN_STARTS, to: PICK.name, when: 'each run' }, { from: PICK.name, to: WORK.name, when: 'it found an item' }, { from: WORK.name, to: RECORD.name, when: 'always' },
    { from: RECORD.name, to: PICK.name, when: 'always' }, { from: PICK.name, to: RUN_ENDS, when: 'it found none' },
  ],
})(LOOP, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
const loopRuntime = ManagedRuntime.make(pipe(
  Loop.toLayer(() => Effect.gen(function* () {
    for (let turn = 1; ; turn += 1) {
      const item = yield* PICK.run(Effect.sync(() => queue.shift() ?? null), { call: turn });
      if (item === null) return worked.length;
      // The run limit goes to 0 while the run works on its first item.
      yield* WORK.run(Effect.sync(() => { worked.push(item); budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(LOOP, 0, Date.now() / 1000); return item; }), { call: turn });
      yield* RECORD.run(Effect.sync(() => { recorded.push(item); return item; }), { call: turn });
    }
  })) as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
  Layer.provideMerge(WorkflowEngine.layerMemory),
));
afterAll(() => loopRuntime.dispose());

test('a run limit set to 0 ends a run already going at its next Pick: the item it is on is finished, and it takes no other', async () => {
  engineDb.query("INSERT INTO cluster_messages VALUES (?, ?, ?, 'run', 0)").run(3, `Workflow/${LOOP}`, await Effect.runPromise(Loop.executionId({ run: 'h' })));
  const ended = await loopRuntime.runPromiseExit(Loop.execute({ run: 'h' }));
  expect(worked).toEqual(['x']);
  expect(recorded).toEqual(['x']);
  expect(queue).toEqual(['y', 'z']);
  expect(Exit.isFailure(ended) && Cause.squash(ended.cause)).toBe(STOOD_DOWN);
});

// A workflow its budget keeps going: an agent step and a list of work.
const KEPT = 'Kept test';
const keptQueue = ['x', 'y'];
const kept = { picked: [] as string[], checked: [] as string[], written: [] as string[] };
const KEPT_PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: 'The next item.', at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null });
const KEPT_CHECK = defineStep({ name: 'Check', runs: 'deterministic', shared: true, description: 'Checks it with no agent.', at: import.meta.path, success: Schema.String });
const KEPT_WRITE = defineStep({ name: 'Write', runs: 'agentic', model: 'test-model', shared: true, description: 'An agent works on it.', at: import.meta.path, success: Schema.String });
const Kept = defineWorkflow({
  item: null, at: import.meta.path, description: 'Test.', steps: () => [KEPT_PICK, KEPT_CHECK, KEPT_WRITE],
  pending: () => Effect.succeed({ lines: [{ label: 'to do', items: keptQueue }], waits: [] }),
  graph: () => [
    { from: RUN_STARTS, to: KEPT_PICK.name, when: 'each run' }, { from: KEPT_PICK.name, to: KEPT_CHECK.name, when: 'it found an item' },
    { from: KEPT_CHECK.name, to: KEPT_WRITE.name, when: 'its check did not finish it' }, { from: KEPT_WRITE.name, to: RUN_ENDS, when: 'always' },
    { from: KEPT_PICK.name, to: RUN_ENDS, when: 'it found none' },
  ],
})(KEPT, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const keptRuntime = ManagedRuntime.make(pipe(
  Kept.toLayer(() => Effect.gen(function* () {
    const item = yield* KEPT_PICK.run(Effect.sync(() => { const next = keptQueue.shift() ?? null; if (next !== null) kept.picked.push(next); return next; }));
    if (item === null) return 'nothing';
    yield* KEPT_CHECK.run(Effect.sync(() => { kept.checked.push(item); return item; }));
    return yield* KEPT_WRITE.run(Effect.sync(() => { kept.written.push(item); return item; }));
  })) as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
  Layer.provideMerge(WorkflowEngine.layerMemory),
));
afterAll(() => keptRuntime.dispose());

/**
 * THE OTHER HALF OF THE RULE, FOR A WORKFLOW ITS BUDGET KEEPS GOING. 0.3.0 ended such a run before its Pick like any other,
 * so it no longer cleared an item by a check that needs no agent; only another package's tests said so (2026-11-17).
 */
test('in a workflow its budget keeps going, a run past its limit still picks and checks with no agent, and stands down before its agent step', async () => {
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(KEPT, 0, Date.now() / 1000);
  engineDb.query("INSERT INTO cluster_messages VALUES (?, ?, ?, 'run', 0)").run(4, `Workflow/${KEPT}`, await Effect.runPromise(Kept.executionId({ run: 'k' })));
  const ended = await keptRuntime.runPromiseExit(Kept.execute({ run: 'k' }));
  expect(kept.picked).toEqual(['x']);
  expect(kept.checked).toEqual(['x']);
  expect(kept.written).toEqual([]);
  expect(Exit.isFailure(ended) && Cause.squash(ended.cause)).toBe(STOOD_DOWN);
});
