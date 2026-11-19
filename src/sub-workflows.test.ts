/**
 * A WORKFLOW USED AS A STEP OF ANOTHER (`steps.ts` `defineSubWorkflow`), on the engine: its run is a run of its own that the
 * run above waits for, one record in the workflow above names it, its steps work on the item the run above works on, and
 * its agent steps count against the agents' limit of the workflow at the top.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, keptRunningByItsBudget, RUN_ENDS, RUN_STARTS, sqliteStorage, stepKindOf, stepUsesAnAgent } from './index';
import { SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';

const scratch = path.join(import.meta.dir, '..', '.scratch', `sub-workflows-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
// The engine's records of its runs, as `effect/cluster` keeps them: the in-memory engine this test runs keeps none.
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
const platform = createWorkflowPlatform<'main', never>({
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
const DRAFT = defineStep({ name: 'Draft', runs: 'agentic', description: 'An agent drafts.', at: import.meta.path, success: Schema.Number });
const Write = defineWorkflow({
  phase: 'main', item: null, at: import.meta.path, description: 'Writes a draft.', steps: () => [DRAFT],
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
  phase: 'main', item: null, at: import.meta.path, description: 'Makes an item.', steps: () => [START, WRITE, CHECK],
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

const runtime = ManagedRuntime.make(pipe(
  Layer.mergeAll(makeLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, writeLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>),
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

test("a sub-workflow step runs its workflow as a run of its own and waits for it; its agent steps are held to the agents' limit of the workflow at the top", async () => {
  const now = Date.now() / 1000;
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(MAKE, 2, now);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(MAKE, 1, now);
  const first = await start('a');
  const second = await start('b');
  await settle();

  // One agent for the workflow above, so one of its two runs' sub-workflows drafts and the other waits for it.
  expect(drafting.length).toBe(1);
  const drafts = records<{ workflow: string; subject: string | null; waiting: string | null }>('SELECT workflow, subject, waiting FROM step_runs WHERE step = ? AND ended IS NULL ORDER BY id', DRAFT.name);
  expect(drafts.map((d) => d.workflow)).toEqual(['Write', 'Write']);
  expect(drafts.map((d) => d.waiting).sort()).toEqual([null, 'waits for an agent: 1 of its 1 in use'].sort());
  // Its steps work on the item the run above works on, with no code naming it.
  expect(drafts.map((d) => d.subject).sort()).toEqual(['item of a', 'item of b']);
  // Each run above is in its sub-workflow step: one open record, naming the run it started.
  const childOf = async (run: string) => Effect.runPromise(Write.executionId({ parent: run }));
  const open = records<{ run: string; child_run: string | null }>('SELECT run, child_run FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL ORDER BY id', MAKE, WRITE.name);
  expect(open).toEqual([{ run: first.id, child_run: await childOf('a') }, { run: second.id, child_run: await childOf('b') }]);

  await Effect.runPromise(Deferred.succeed(letGo, undefined));
  const [a, b] = await Promise.all([first.fiber, second.fiber].map((f) => Effect.runPromise(Fiber.join(f))));
  expect([a, b]).toEqual([8, 8]);
  expect(drafting.length).toBe(2);
  // One record of the step for each run above, from its start to its workflow's end, and every step in the declared order.
  const steps = records<{ run: string; step: string; outcome: string }>('SELECT run, step, outcome FROM step_runs WHERE workflow = ? ORDER BY id', MAKE);
  for (const id of [first.id, second.id]) expect(steps.filter((s) => s.run === id).map((s) => `${s.step}: ${s.outcome}`)).toEqual(['Start: success', 'Write: success', 'Final check: success']);
}, 20_000);

test("a sub-workflow step's start is the step's: no run limit of the sub-workflow's own stops it, and its steps stand down only with the run at the top", async () => {
  // At a run limit of 0 no run of Write starts by itself; as a step of Make it runs all the same, its agent step included.
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run('Write', 0, Date.now() / 1000);
  const third = await start('c');
  expect(await Effect.runPromise(Fiber.join(third.fiber))).toBe(8);
  expect(drafting).toContain('c');
}, 20_000);
