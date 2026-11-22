/**
 * A WORKFLOW USED AS A STEP OF ANOTHER (`steps.ts` `defineSubWorkflow`), on the engine: its run is a run of its own that the
 * run above waits for, one record in the workflow above names it, its steps work on the item the run above works on, and
 * its run's agent claim counts against the agents' limit of the workflow at the top.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { ABOVE_ENDED, createWorkflowPlatform, keptRunningByItsBudget, NEEDS_AN_AGENT_STOOD_DOWN, RUN_ENDS, RUN_STARTS, sqliteStorage, stepKindOf, stepUsesAnAgent } from './index';
import { SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';

const scratch = path.join(import.meta.dir, '..', '.scratch', `sub-workflows-${process.pid}`);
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
const { defineStep, defineSubWorkflow, defineWorkflow } = platform.steps;

// The workflow used as a step: one agent step, which waits to be let go so a test sees it at work.
const drafting: string[] = [];
const letGo = Effect.runSync(Deferred.make<void>());
const DRAFT = defineStep({ name: 'Draft', runs: 'agentic', model: 'test-model', description: 'An agent drafts.', at: import.meta.path, success: Schema.Number });
const Write = defineWorkflow({
  item: null, at: import.meta.path, description: 'Writes a draft.', steps: () => [DRAFT],
  graph: () => [{ from: RUN_STARTS, to: DRAFT.name, when: 'each run' }, { from: DRAFT.name, to: RUN_ENDS, when: 'always' }],
})('Write', { payload: { parent: Schema.String }, idempotencyKey: ({ parent }) => parent, success: Schema.Number, error: Schema.String });
const writeLive = Write.toLayer(({ parent }) => DRAFT.run(Effect.gen(function* () {
  drafting.push(parent);
  yield* Deferred.await(letGo);
  return 7;
})));

// The workflow above: it names its item, then runs Write as a step.
const START = defineStep({ name: 'Start', runs: 'deterministic', description: 'Names the item.', at: import.meta.path, success: Schema.String, subject: (item) => item });
const WRITE = defineSubWorkflow({ workflow: Write, at: import.meta.path, success: Schema.Number });
const CHECK = defineStep({ name: 'Final check', runs: 'deterministic', kind: 'check', description: 'Decides whether the draft passes.', at: import.meta.path, success: Schema.Boolean });
const MAKE = 'Make';
const Make = defineWorkflow({
  item: null, at: import.meta.path, description: 'Makes an item.', steps: () => [START, WRITE, CHECK],
  pending: () => Effect.succeed({ lines: [], waits: [] }),
  graph: () => [
    { from: RUN_STARTS, to: START.name, when: 'each run' }, { from: START.name, to: WRITE.name, when: 'always' },
    { from: WRITE.name, to: CHECK.name, when: 'its workflow ended' }, { from: CHECK.name, to: RUN_ENDS, when: 'always' },
  ],
})(MAKE, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
const makeLive = Make.toLayer(({ run }) => Effect.gen(function* () {
  yield* START.run(Effect.succeed(`item of ${run}`));
  const drafted = yield* WRITE.run({ parent: run });
  yield* CHECK.run(Effect.succeed(drafted === 7));
  return drafted + 1;
}).pipe(Effect.ensuring(Effect.flatMap(Make.executionId({ run }), (id) => Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(id); })))));

// A workflow whose own run is in another process, as the engine of a process handing its runs over answers for it: the
// wait for it is interrupted while it still runs there, and gives its result once it has ended.
let elsewhere: 'running' | 'ended' = 'running';
let startsElsewhere = 0;
const Elsewhere = {
  _tag: 'Elsewhere',
  executionId: () => Effect.succeed('elsewhere-1'),
  execute: (_payload: { readonly parent: string }) => Effect.suspend(() => {
    startsElsewhere += 1;
    return elsewhere === 'running' ? Effect.interrupt : Effect.succeed(5);
  }),
};
const ELSEWHERE = defineSubWorkflow({ workflow: Elsewhere, at: import.meta.path, success: Schema.Number });
const OVER = 'Over';
const Over = defineWorkflow({
  item: null, at: import.meta.path, description: 'Waits for a workflow that runs in another process.', steps: () => [ELSEWHERE],
  graph: () => [{ from: RUN_STARTS, to: ELSEWHERE.name, when: 'each run' }, { from: ELSEWHERE.name, to: RUN_ENDS, when: 'its workflow ended' }],
})(OVER, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
const overLive = Over.toLayer(({ run }) => ELSEWHERE.run({ parent: run }));

// A workflow used as a step whose first step waits to be let go, and then calls an agent: its run is still at work when
// the run above it ends.
const hold = Effect.runSync(Deferred.make<void>());
const lateDrafts: string[] = [];
const PREPARE = defineStep({ name: 'Prepare', runs: 'deterministic', description: 'Waits to be let go.', at: import.meta.path, success: Schema.Number });
const LATE_DRAFT = defineStep({ name: 'Late draft', runs: 'agentic', model: 'test-model', description: 'An agent drafts.', at: import.meta.path, success: Schema.Number });
const Late = defineWorkflow({
  item: null, at: import.meta.path, description: 'Prepares, then drafts.', steps: () => [PREPARE, LATE_DRAFT],
  graph: () => [{ from: RUN_STARTS, to: PREPARE.name, when: 'each run' }, { from: PREPARE.name, to: LATE_DRAFT.name, when: 'always' }, { from: LATE_DRAFT.name, to: RUN_ENDS, when: 'always' }],
})('Late', { payload: { parent: Schema.String }, idempotencyKey: ({ parent }) => parent, success: Schema.Number, error: Schema.String });
const lateLive = Late.toLayer(({ parent }) => Effect.gen(function* () {
  yield* PREPARE.run(Effect.as(Deferred.await(hold), 1));
  return yield* LATE_DRAFT.run(Effect.sync(() => { lateDrafts.push(parent); return 2; }));
}));
const LATE = defineSubWorkflow({ workflow: Late, at: import.meta.path, success: Schema.Number });
const ABOVE = 'Above';
const Above = defineWorkflow({
  item: null, at: import.meta.path, description: 'Runs Late as a step.', steps: () => [LATE],
  graph: () => [{ from: RUN_STARTS, to: LATE.name, when: 'each run' }, { from: LATE.name, to: RUN_ENDS, when: 'its workflow ended' }],
})(ABOVE, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
const aboveLive = Above.toLayer(({ run }) => LATE.run({ parent: run }));

const runtime = ManagedRuntime.make(pipe(
  Layer.mergeAll(makeLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, overLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, lateLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, aboveLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, writeLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>),
  Layer.provideMerge(WorkflowEngine.layerMemory),
));
afterAll(() => runtime.dispose());

let started = 0;
/** Starts a run of the workflow above, as the trigger does, with the engine's record of it. */
const start = async (run: string) => {
  started += 1;
  const id = await Effect.runPromise(Make.executionId({ run }));
  engineDb.query('INSERT INTO cluster_messages VALUES (?, ?, ?, \x27run\x27, 0)').run(started, `Workflow/${MAKE}`, id);
  return { id, fiber: runtime.runFork(Make.execute({ run })) };
};
const records = <A>(sql: string, ...params: ReadonlyArray<string>): ReadonlyArray<A> => {
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  try {
    return db.query(sql).all(...params) as ReadonlyArray<A>;
  } finally {
    db.close();
  }
};
const settle = () => new Promise((r) => setTimeout(r, 80));

test('a sub-workflow step says what it is: its kind, the workflow it runs, and whether an agent works under it', () => {
  const declared = platform.steps.declaredWorkflows().find((d) => d.name === MAKE)!;
  expect(declared.steps().map((s) => ({ name: s.name, kind: stepKindOf(s), workflow: s.workflow ?? null, usesAnAgent: stepUsesAnAgent(s) }))).toEqual([
    { name: 'Start', kind: 'step', workflow: null, usesAnAgent: false },
    { name: 'Write', kind: 'sub-workflow', workflow: 'Write', usesAnAgent: true },
    { name: 'Final check', kind: 'check', workflow: null, usesAnAgent: false },
  ]);
  // The agent step is under its sub-workflow step, and its budget keeps it going all the same.
  expect(keptRunningByItsBudget(declared)).toBe(true);
});

test("a sub-workflow step runs its workflow as a run of its own and waits for it; its run claims one of the agents of the workflow at the top, and with none free the run above gives its task back", async () => {
  const now = Date.now() / 1000;
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(MAKE, 2, now);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(MAKE, 1, now);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: MAKE, work: { lines: [{ label: 'to make', items: ['item of a', 'item of b', 'item of c'] }], waits: [] }, everyItem: true }));
  const first = await start('a');
  await settle();
  // Its sub-workflow's run claimed the one agent of the workflow above, and drafts.
  expect(drafting).toEqual(['a']);
  const drafts = records<{ workflow: string; subject: string | null; waiting: string | null }>('SELECT workflow, subject, waiting FROM step_runs WHERE step = ? AND ended IS NULL ORDER BY id', DRAFT.name);
  // Its steps work on the item the run above works on, with no code naming it.
  expect(drafts).toEqual([{ workflow: 'Write', subject: 'item of a', waiting: null }]);
  // The run above is in its sub-workflow step: one open record, naming the run it started.
  const childOf = async (run: string) => Effect.runPromise(Write.executionId({ parent: run }));
  const open = records<{ run: string; child_run: string | null }>('SELECT run, child_run FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL ORDER BY id', MAKE, WRITE.name);
  expect(open).toEqual([{ run: first.id, child_run: await childOf('a') }]);

  // A second run's sub-workflow finds no agent to claim: it never drafts or waits, and its task goes back, marked.
  const second = await start('b');
  const ended = await Effect.runPromise(Effect.exit(Fiber.join(second.fiber)));
  expect(JSON.stringify(ended)).toContain(NEEDS_AN_AGENT_STOOD_DOWN);
  expect(drafting).toEqual(['a']);
  expect((await Effect.runPromise(platform.tasks.taskSummaries({ workflow: MAKE }))).find((t) => t.ref.item === 'item of b')!.needsAgent).toBe('its agent is in use');

  await Effect.runPromise(Deferred.succeed(letGo, undefined));
  expect(await Effect.runPromise(Fiber.join(first.fiber))).toBe(8);
  // One record of the step for the run above, from its start to its workflow's end, and every step in the declared order.
  const steps = records<{ run: string; step: string; outcome: string }>('SELECT run, step, outcome FROM step_runs WHERE workflow = ? ORDER BY id', MAKE);
  expect(steps.filter((s) => s.run === first.id).map((s) => `${s.step}: ${s.outcome}`)).toEqual(['Start: success', 'Write: success', 'Final check: success']);
  expect(steps.filter((s) => s.run === second.id).map((s) => `${s.step}: ${s.outcome}`)).toEqual(['Start: success', 'Write: failure']);
}, 20_000);

test("a sub-workflow step's start is the step's: no run limit of the sub-workflow's own stops it, and its steps stand down only with the run at the top", async () => {
  // At a run limit of 0 no run of Write starts by itself; as a step of Make it runs all the same, its agent step included.
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run('Write', 0, Date.now() / 1000);
  const third = await start('c');
  expect(await Effect.runPromise(Fiber.join(third.fiber))).toBe(8);
  expect(drafting).toContain('c');
}, 20_000);

test('a run a sub-workflow step started ends with the run above it: once that run has ended, its next step stands down and no agent is called', async () => {
  started += 1;
  const id = await Effect.runPromise(Above.executionId({ run: 'o' }));
  engineDb.query('INSERT INTO cluster_messages VALUES (?, ?, ?, \x27run\x27, 0)').run(started, `Workflow/${ABOVE}`, id);
  const fiber = runtime.runFork(Above.execute({ run: 'o' }));
  await settle();
  // The run above ends while its sub-workflow's run is still at work, as one that failed in another process has.
  engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(id);
  await Effect.runPromise(Deferred.succeed(hold, undefined));
  const exit = await Effect.runPromise(Effect.exit(Fiber.join(fiber)));
  // Its step with no agent, already going, ended; its agent step never began, and its run ended saying why.
  expect(lateDrafts).toEqual([]);
  expect(records<{ step: string; outcome: string }>('SELECT step, outcome FROM step_runs WHERE workflow = ? ORDER BY id', 'Late')).toEqual([{ step: 'Prepare', outcome: 'success' }]);
  expect(JSON.stringify(exit)).toContain(ABOVE_ENDED);
}, 20_000);

test('a hand-over while a run is inside a sub-workflow step suspends the run for the next process: the step is not tried again, and resumed it reads its workflow\'s result on its one record', async () => {
  const id = await Effect.runPromise(Over.executionId({ run: 'h' }));
  // This process hands its runs over (`releaseWaiting`), and the wait for the workflow elsewhere is interrupted.
  platform.wakes.releaseWaiting();
  const fiber = runtime.runFork(Over.execute({ run: 'h' }));
  // Longer than the engine's first three tries of an interrupted step (0.4 s, 0.6 s, 0.9 s).
  await new Promise((r) => setTimeout(r, 2500));
  expect(startsElsewhere).toBe(1);
  const open = () => records<{ outcome: string | null; ended: number | null; child_run: string | null }>('SELECT outcome, ended, child_run FROM step_runs WHERE workflow = ? AND run = ? ORDER BY id', OVER, id);
  // One record of the step, still open and naming its workflow's run: the run is in that step, waiting.
  expect(open()).toEqual([{ outcome: null, ended: null, child_run: 'elsewhere-1' }]);
  // The workflow ends in the next process, which resumes the run above: the step runs again and reads the result.
  elsewhere = 'ended';
  await runtime.runPromise(Over.resume(id));
  expect(await Effect.runPromise(Fiber.join(fiber))).toBe(5);
  expect(startsElsewhere).toBe(2);
  expect(open().map((r) => r.outcome)).toEqual(['success']);
}, 30_000);
