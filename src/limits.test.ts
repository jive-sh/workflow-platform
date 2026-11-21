/**
 * EACH WORKFLOW'S TWO LIMITS: the run limit alone says how many runs are going, and the agents' limit alone how many of them
 * may be in an agent step. A run at an agent step with no agent free waits there for a limit to change, and neither ends nor
 * gives its work back.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { belowBudget, startedAboveBudget, workflowBudgetStates } from './budget-states';
import { createWorkflowPlatform, HANDED_OVER, isStoodDown, RUN_ENDS, RUN_STARTS, sqliteStorage } from './index';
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
  const [decompile] = workflowBudgetStates([{ name: 'Decompile', phase: 'matched' }], [{ workflow: 'Decompile', budget: 0, runs: null, changed_at: 10 }], [], []);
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
const { defineStep, defineWorkflow } = platform.steps;

const NAME = 'Limits test';
const agentBegun: string[] = [];
const ended: string[] = [];
const release = Effect.runSync(Deferred.make<void>());
const CODE = defineStep({ name: 'Code', runs: 'deterministic', shared: true, description: 'Code before the agent.', at: import.meta.path, success: Schema.Number });
const AGENT = defineStep({ name: 'Agent', runs: 'agentic', shared: true, description: 'An agent call.', at: import.meta.path, success: Schema.Number });
const Flow = defineWorkflow({
  phase: 'main', item: null, at: import.meta.path, description: 'Test.', steps: () => [CODE, AGENT],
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

test('at 0 agents and a run limit of 3, 3 runs go, all wait at their agent step, and none starts or ends over many turns; 1 agent moves exactly one on', async () => {
  const now = Date.now() / 1000;
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(NAME, 3, now);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, 0, now);
  const planned: Array<() => void> = [];
  platform.wakes.onRunPlanChanged((workflow) => { if (workflow === NAME) for (const p of planned) p(); });
  const runs: Fiber.Fiber<unknown, unknown>[] = [];
  let started = 0;
  /** One turn of the trigger: the platform's plan, against the runs this test started and not yet ended. */
  const turn = async () => {
    const limits = (await Effect.runPromise(platform.storage.budgets.limitsOf(NAME)))!;
    const [plan] = planRunStarts({ declared: platform.steps.declaredWorkflows().filter((d) => d.name === NAME), limitsOf: () => limits, runningRuns: () => started - ended.length, noWork: () => null });
    for (let i = 0; i < plan!.start; i += 1) {
      started += 1;
      const run = `run-${started}`;
      const id = await Effect.runPromise(Flow.executionId({ run }));
      engineDb.query('INSERT INTO cluster_messages VALUES (?, ?, ?, \x27run\x27, 0)').run(started, `Workflow/${NAME}`, id);
      runs.push(runtime.runFork(Flow.execute({ run })));
    }
    return plan!.start;
  };
  planned.push(() => { void turn(); });

  expect(await turn()).toBe(3);
  await settle();
  for (let t = 0; t < 20; t += 1) expect(await turn()).toBe(0);
  await settle();
  expect(started).toBe(3);
  expect(agentBegun).toEqual([]);
  expect(ended).toEqual([]);
  expect(agentRecords().map((r) => r.waiting)).toEqual(Array(3).fill("waits for an agent: its agents' limit is 0"));

  // Raising the agents' limit is the event: no turn of the trigger runs, and exactly one run takes the agent.
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, 1, Date.now() / 1000);
  platform.wakes.runPlanChanged({ workflow: NAME, source: 'its agents\' limit set' });
  await settle();
  expect(agentBegun.length).toBe(1);
  expect(agentRecords().filter((r) => r.waiting === null).length).toBe(1);
  expect(started).toBe(3);

  // Its agent ends, and each waiting run takes the one agent in turn.
  await Effect.runPromise(Deferred.succeed(release, undefined));
  await Promise.all(runs.slice(0, 3).map((f) => Effect.runPromise(Fiber.await(f))));
  expect(ended.length).toBe(3);
  expect(agentBegun.length).toBe(3);
}, 20_000);

// Last in this file: once a process hands its runs over, none of its steps waits again.
test('a run waiting for an agent when its process hands its runs over stands down untried: no agent starts, and it is no failed step of the engine', async () => {
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, 0, Date.now() / 1000);
  const run = 'run-handed-over';
  const id = await Effect.runPromise(Flow.executionId({ run }));
  engineDb.query('INSERT INTO cluster_messages VALUES (?, ?, ?, \x27run\x27, 0)').run(99, `Workflow/${NAME}`, id);
  const begunBefore = agentBegun.length;
  const fiber = runtime.runFork(Flow.execute({ run }));
  await settle();
  expect(agentRecords().map((r) => r.waiting)).toEqual(["waits for an agent: its agents' limit is 0"]);

  platform.wakes.releaseWaiting();
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit) && isStoodDown(Cause.squash(exit.cause))).toBe(true);
  expect(agentBegun.length).toBe(begunBefore);
  // Its step's record says why it ended, in the platform's own words, and no record is left open.
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  const records = db.query('SELECT outcome, error FROM step_runs WHERE workflow = ? AND run = ? AND step = ?').all(NAME, id, AGENT.name) as ReadonlyArray<{ outcome: string; error: string | null }>;
  db.close();
  expect(records).toEqual([{ outcome: 'failure', error: HANDED_OVER }]);
}, 20_000);
