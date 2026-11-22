/**
 * THE MODEL AN AGENT STEP RUNS ON (`steps.ts` `AgentStep.model`, `settings.ts`), on the engine:
 *
 *   1. An agent step that sets none runs on its workflow's, set at the top.
 *   2. One that sets its own runs on that.
 *   3. A step under a sub-workflow step inherits from the workflow above it.
 *   4. One with no model set on it or above it stands down before it takes an agent: a fault in the declarations, so the
 *      task of the item workflow above it is neither charged a failed try nor blocked.
 *   5. Only an agent step may set a model.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { AgentStep, createWorkflowPlatform, isStoodDown, NO_MODEL_STOOD_DOWN, RUN_ENDS, RUN_STARTS, sqliteStorage, STOOD_DOWN_OUTCOME } from './index';

const scratch = path.join(import.meta.dir, '..', '.scratch', `agent-model-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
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

/** The model each agent step was given, by step. */
const given = new Map<string, string>();
const agentStep = (name: string, model?: string) => defineStep({ name, runs: 'agentic', description: `${name} runs an agent.`, at: import.meta.path, success: Schema.Number, ...(model === undefined ? {} : { model }) });
const recordModel = (name: string) => Effect.flatMap(AgentStep, (step) => Effect.sync(() => { given.set(name, step.model); return 1; }));
const payload = { payload: { run: Schema.String }, idempotencyKey: ({ run }: { readonly run: string }) => run, success: Schema.Number, error: Schema.String };

// Drafting, used as a step of Modelled: its agent step sets nothing.
const UNDER = agentStep('Under');
const Drafting = defineWorkflow({
  item: null, at: import.meta.path, description: 'Drafts.', steps: () => [UNDER],
  graph: () => [{ from: RUN_STARTS, to: UNDER.name, when: 'each run' }, { from: UNDER.name, to: RUN_ENDS, when: 'always' }],
})('Drafting', payload);
const draftingLive = Drafting.toLayer(() => UNDER.run(recordModel('Under')));

const INHERITS = agentStep('Inherits');
const OWN = agentStep('Own', 'own-model');
const DRAFTING = defineSubWorkflow({ workflow: Drafting, at: import.meta.path, success: Schema.Number });
const Modelled = defineWorkflow({
  item: null, at: import.meta.path, description: 'Sets its model at the top.', model: 'top-model', steps: () => [INHERITS, OWN, DRAFTING],
  graph: () => [
    { from: RUN_STARTS, to: INHERITS.name, when: 'each run' }, { from: INHERITS.name, to: OWN.name, when: 'always' },
    { from: OWN.name, to: DRAFTING.name, when: 'always' }, { from: DRAFTING.name, to: RUN_ENDS, when: 'always' },
  ],
})('Modelled', payload);
const modelledLive = Modelled.toLayer(({ run }) => Effect.gen(function* () {
  yield* INHERITS.run(recordModel('Inherits'));
  yield* OWN.run(recordModel('Own'));
  return yield* DRAFTING.run({ run: `${run} drafting` });
}));

const LONE = agentStep('Lone');
const Unmodelled = defineWorkflow({
  item: null, at: import.meta.path, description: 'Sets no model.', steps: () => [LONE],
  graph: () => [{ from: RUN_STARTS, to: LONE.name, when: 'each run' }, { from: LONE.name, to: RUN_ENDS, when: 'always' }],
})('Unmodelled', payload);
const unmodelledLive = Unmodelled.toLayer(() => LONE.run(recordModel('Lone')));

// An item workflow whose sub-workflow's agent step has no model anywhere above it: Decompile and Write C on 2026-11-21.
const BARE_DRAFT = agentStep('Bare draft');
const Bare = defineWorkflow({
  item: null, at: import.meta.path, description: 'Drafts with no model set.', steps: () => [BARE_DRAFT],
  graph: () => [{ from: RUN_STARTS, to: BARE_DRAFT.name, when: 'each run' }, { from: BARE_DRAFT.name, to: RUN_ENDS, when: 'always' }],
})('Bare', payload);
const bareLive = Bare.toLayer(() => BARE_DRAFT.run(recordModel('Bare draft')));
const NAME_IT = defineStep({ name: 'Name it', runs: 'deterministic', description: 'Names the item.', at: import.meta.path, success: Schema.String, subject: (item) => item });
const BARE = defineSubWorkflow({ workflow: Bare, at: import.meta.path, success: Schema.Number });
const Listed = defineWorkflow({
  item: 'thing', finishedWord: 'made', outcomes: (made: number) => [{ outcome: `made ${made}`, finished: true }],
  pending: () => Effect.succeed({ lines: [], waits: [] }),
  at: import.meta.path, description: 'Works on a thing, through Bare.', steps: () => [NAME_IT, BARE],
  graph: () => [{ from: RUN_STARTS, to: NAME_IT.name, when: 'each run' }, { from: NAME_IT.name, to: BARE.name, when: 'always' }, { from: BARE.name, to: RUN_ENDS, when: 'always' }],
})('Listed', payload);
const listedLive = Listed.toLayer(({ run }) => Effect.gen(function* () {
  yield* NAME_IT.run(Effect.succeed('thing-1'));
  return yield* BARE.run({ run: `${run} bare` });
}));

const runtime = ManagedRuntime.make(pipe(
  Layer.mergeAll(
    draftingLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, modelledLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, unmodelledLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
    bareLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, listedLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
  ),
  Layer.provideMerge(WorkflowEngine.layerMemory),
));
afterAll(() => runtime.dispose());

test('1–3. an agent step runs on its own model, else what the workflows above it set', async () => {
  // The engine's record of the run above, unfinished while it runs: a run under one that has ended stands down.
  engineDb.query("INSERT INTO cluster_messages VALUES (1, 'Workflow/Modelled', ?, 'run', 0)").run(await Effect.runPromise(Modelled.executionId({ run: 'm1' })));
  await runtime.runPromise(Modelled.execute({ run: 'm1' }));
  expect(Object.fromEntries(given)).toEqual({ Inherits: 'top-model', Own: 'own-model', Under: 'top-model' });
});

test('4. with no model set on it or above it, an agent step stands down before its agent', async () => {
  const exit = await runtime.runPromiseExit(Unmodelled.execute({ run: 'u1' }));
  expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : null).toBe(NO_MODEL_STOOD_DOWN);
  expect(isStoodDown(NO_MODEL_STOOD_DOWN)).toBe(true);
  expect(given.has('Lone')).toBe(false);
});

test('4b. so the task of the item workflow above it is neither charged a failed try nor blocked', async () => {
  // One run and one agent: with none set, a workflow with a list and an agent step stands its runs down for its budget first.
  budgetsDb.query("INSERT INTO workflow_budgets (workflow, budget, runs, changed_at) VALUES ('Listed', 1, 1, 0)").run();
  engineDb.query("INSERT INTO cluster_messages VALUES (2, 'Workflow/Listed', ?, 'run', 0)").run(await Effect.runPromise(Listed.executionId({ run: 'l1' })));
  await runtime.runPromiseExit(Listed.execute({ run: 'l1' }));
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  try {
    expect(db.query("SELECT workflow, step, reason FROM step_runs WHERE workflow = 'Bare'").all()).toEqual([{ workflow: 'Bare', step: 'Bare draft', reason: NO_MODEL_STOOD_DOWN }]);
    expect(db.query("SELECT n.kind, n.why FROM task_notes n JOIN tasks t ON t.id = n.task WHERE t.workflow = 'Listed' ORDER BY n.id").all()).toEqual([{ kind: 'outcome', why: STOOD_DOWN_OUTCOME }]);
  } finally {
    db.close();
  }
  expect(given.has('Bare draft')).toBe(false);
});

test('5. only an agent step may set a model', () => {
  expect(() => defineStep({ name: 'Plain', runs: 'deterministic', description: 'No agent.', at: import.meta.path, success: Schema.Number, model: 'some-model' }))
    .toThrow('Plain sets a model, and runs deterministic: only an agent step runs on a model');
});
