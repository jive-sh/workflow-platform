/**
 * EACH WORKFLOW'S TWO LIMITS: the run limit alone says how many runs are going, and the agents' limit alone how many agents
 * the runs under it may hold, each claimed by a run at its first agent step and held to its end (`steps.ts` `claimAgentsOrEnd`).
 * No run waits for one.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Deferred, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { belowBudget, startedAboveBudget, workflowBudgetStates } from './budget-states';
import { createWorkflowPlatform, NEEDS_AN_AGENT_STOOD_DOWN, RUN_ENDS, RUN_STARTS, sqliteStorage } from './index';
import { planRunStarts } from './keep-running';
import { runLimit, SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';

test.each([
  { name: 'default, 3 agents', limits: { agents: 3, runs: null }, runs: 3 },
  { name: 'default, 0 agents', limits: { agents: 0, runs: null }, runs: 0 },
  { name: 'set above the agents', limits: { agents: 1, runs: 4 }, runs: 4 },
  { name: 'set at 0 agents', limits: { agents: 0, runs: 2 }, runs: 2 },
  { name: 'set to 0', limits: { agents: 2, runs: 0 }, runs: 0 },
])('the run limit in force, $name, is $runs', ({ limits, runs }) => {
  expect(runLimit(limits)).toBe(runs);
});

test('the trigger tops each budgeted workflow up to its run limit', () => {
  const agentStep = () => [{ name: 'Write', runs: 'agentic' as const, description: '', source: { path: 'x.ts', anchor: '' } }];
  const declared = [
    { name: 'A', pending: () => undefined as never, steps: agentStep },
    { name: 'B', pending: () => undefined as never, steps: agentStep },
    { name: 'C', steps: agentStep },
  ];
  const plan = planRunStarts({
    declared,
    limitsOf: (w) => (w === 'A' ? { agents: 1, runs: 3 } : { agents: 0, runs: null }),
    runningRuns: (w) => (w === 'A' ? 1 : 0),
    noWork: () => null,
  });
  expect(plan.map((p) => ({ workflow: p.declaration.name, running: p.running, start: p.start }))).toEqual([
    { workflow: 'A', running: 1, start: 2 },
    { workflow: 'B', running: 0, start: 0 },
  ]);
});

test('the figures judge runs against the run limit: none at 0 agents and no run limit is no fault', () => {
  const [decompile] = workflowBudgetStates([{ name: 'Decompile' }], [{ workflow: 'Decompile', budget: 0, runs: null, changed_at: 10 }], [], []);
  expect(decompile).toMatchObject({ budget: 0, runs: 0, running: 0 });
  expect(belowBudget(decompile!)).toBe(false);
  expect(startedAboveBudget(decompile!)).toBe(false);
});

// A real platform, its limits in a file of its own, so the default rules decide, not a test's.
const scratch = path.join(import.meta.dir, '..', '.scratch', `limits-${process.pid}`);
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

const NAME = 'Limits test';
const agentBegun: string[] = [];
const ended: string[] = [];
const release = Effect.runSync(Deferred.make<void>());
const CODE = defineStep({ name: 'Code', runs: 'deterministic', shared: true, description: 'Code before the agent.', at: import.meta.path, success: Schema.Number });
const AGENT = defineStep({ name: 'Agent', runs: 'agentic', model: 'test-model', shared: true, description: 'An agent call.', at: import.meta.path, success: Schema.Number });
const Flow = defineWorkflow({
  item: null, at: import.meta.path, description: 'Test.', steps: () => [CODE, AGENT],
  pending: () => Effect.succeed({ lines: [], waits: [] }),
  graph: () => [{ from: RUN_STARTS, to: CODE.name, when: 'each run' }, { from: CODE.name, to: AGENT.name, when: 'always' }, { from: AGENT.name, to: RUN_ENDS, when: 'always' }],
})(NAME, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
const live = Flow.toLayer(({ run }) => Effect.gen(function* () {
  yield* CODE.run(Effect.succeed(1));
  yield* AGENT.run(Effect.gen(function* () {
    agentBegun.push(run);
    yield* Deferred.await(release);
    return 1;
  }));
  ended.push(run);
  return 1;
}).pipe(Effect.ensuring(Effect.flatMap(Flow.executionId({ run }), (id) => Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(id); })))));
const runtime = ManagedRuntime.make(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
afterAll(() => runtime.dispose());

/** The open agent-step records, and what each waits on. */
const agentRecords = () => {
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  try {
    return db.query('SELECT run, waiting FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL').all(NAME, AGENT.name) as ReadonlyArray<{ run: string; waiting: string | null }>;
  } finally {
    db.close();
  }
};
const settle = () => new Promise((r) => setTimeout(r, 50));

test('at 0 agents runs do their steps with no agent and end at their agent step, calling none; at 1 agent the run that claims it holds it to its end, and the others that reach their agent step meanwhile end there', async () => {
  const now = Date.now() / 1000;
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(NAME, 3, now);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, 0, now);
  const runs: Array<Promise<Exit.Exit<number, unknown>>> = [];
  let started = 0;
  const startOne = async () => {
    started += 1;
    const run = `run-${started}`;
    const id = await Effect.runPromise(Flow.executionId({ run }));
    engineDb.query('INSERT INTO cluster_messages VALUES (?, ?, ?, \x27run\x27, 0)').run(started, `Workflow/${NAME}`, id);
    const exit = runtime.runPromiseExit(Flow.execute({ run }));
    runs.push(exit);
    return { exit };
  };
  const endedHow = (e: Exit.Exit<number, unknown>) => (Exit.isSuccess(e) ? 'ended' : String(Cause.squash(e.cause)));

  // Its queue is empty and no agent can be had: the trigger's plan starts none.
  const limits = (await Effect.runPromise(platform.storage.budgets.limitsOf(NAME)))!;
  const noWork = await Effect.runPromise(platform.steps.whyNoRunCanTakeWork(NAME));
  expect(noWork).toBe("no agent can be had (its agents' limit is 0), and its queue is empty");
  expect(planRunStarts({ declared: platform.steps.declaredWorkflows().filter((d) => d.name === NAME), limitsOf: () => limits, runningRuns: () => 0, noWork: () => noWork })[0]!.start).toBe(0);
  // One started anyway does its code, and ends at its agent step, calling no agent and waiting for none.
  expect(endedHow(await (await startOne()).exit)).toBe(NEEDS_AN_AGENT_STOOD_DOWN);
  expect(agentBegun).toEqual([]);
  expect(agentRecords()).toEqual([]);

  // One agent: of three runs, the first to its agent step claims it, and the others end there.
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, 1, Date.now() / 1000);
  for (let i = 0; i < 3; i += 1) await startOne();
  await settle();
  const outcomes = await Promise.all(runs.slice(1).map((r) => Promise.race([r.then(endedHow), new Promise<string>((res) => setTimeout(() => res('going'), 300))])));
  expect(outcomes.sort()).toEqual(['going', NEEDS_AN_AGENT_STOOD_DOWN, NEEDS_AN_AGENT_STOOD_DOWN].sort());
  expect(agentBegun.length).toBe(1);
  expect(agentRecords().map((r) => r.waiting)).toEqual([null]);
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(NAME))).toBe('its agent is in use');

  // Its agent call ends, and so do its run and its claim: an agent is free again.
  await Effect.runPromise(Deferred.succeed(release, undefined));
  await Promise.all(runs);
  expect(ended.length).toBe(1);
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(NAME))).toBeNull();
}, 20_000);
