/**
 * A TASK THAT NEEDS AN AGENT NO RUN CAN HAVE GIVES ITS RUN SLOT UP. Alex, 2026-11-20: "if a workflow run is paused because
 * it needs an agent it should probably go to the back of the queue and the task gets marked for needing an agent such that
 * the workflow dequeuing logic can skip over functions which need an agent when the agentic budget is zero."
 *
 *   1. A run at an agent step no agent can be had for (an agents' limit of 0, the spending limit) ends, its task at the
 *      back of its queue, marked with why.
 *   2. Its Pick passes over marked tasks while no agent can be had, and takes them in queue order once one can.
 *   3. The mark clears on something new from outside the workflow, and after an agent step ran on the task.
 *   4. The task's summary, the open workflow's figures and its status table say so in words.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { addendLabel, queueSum } from './dashboard/queue-table';
import { createWorkflowPlatform, NEEDS_AN_AGENT_STOOD_DOWN, RUN_ENDS, RUN_STARTS, sqliteStorage, type WeekUsageNow } from './index';
import { SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';
import { needsAgentReasons, queueOrder } from './tasks';

const scratch = path.join(import.meta.dir, '..', '.scratch', `needs-an-agent-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };

/** The project's week, as each test sets it: below the default limit until a test says otherwise. */
let week: WeekUsageNow = { good: { usedPercent: 10, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
const platform = createWorkflowPlatform<'main', never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
    weekUsage: { now: () => Effect.sync(() => week), staleAfterSeconds: 3600 },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => budgetsFile, processes }),
});
const { defineStep, defineWorkflow, queueNow } = platform.steps;

const NAME = 'Needs test';
const BY_HAND = { workflow: null, run: null, step: null };
const agentRan: string[] = [];
const PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: 'Its queue\'s head.', at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null, subject: (item) => item });
const AGENT = defineStep({ name: 'Write', runs: 'agentic', description: 'An agent works on it.', at: import.meta.path, success: Schema.String });
const Flow = defineWorkflow({
  phase: 'main', item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Test.', steps: () => [PICK, AGENT],
  items: () => Effect.succeed(['a', 'b', 'c', 'd']),
  outcomes: (written: string) => [{ outcome: written, finished: false }],
  graph: () => [{ from: RUN_STARTS, to: PICK.name, when: 'each run' }, { from: PICK.name, to: AGENT.name, when: 'it found an item' }, { from: AGENT.name, to: RUN_ENDS, when: 'always' }],
})(NAME, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const live = Flow.toLayer(({ run }, executionId) => Effect.gen(function* () {
  const item = yield* PICK.run(Effect.map(queueNow({ workflow: NAME, run: executionId }), (queue) => queue[0]?.ref.item ?? null));
  if (item === null) return 'nothing';
  return yield* AGENT.run(Effect.sync(() => { agentRan.push(item); return `${item}: an agent wrote it`; }));
}).pipe(Effect.ensuring(Effect.flatMap(Flow.executionId({ run }), (id) => Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(id); })))));
const runtime = ManagedRuntime.make(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
afterAll(() => runtime.dispose());

let started = 0;
/** One run, counted among its workflow's unfinished runs while it goes, as the engine's records would count it. */
const oneRun = async (run: string) => {
  started += 1;
  engineDb.query("INSERT INTO cluster_messages VALUES (?, ?, ?, 'run', 0)").run(started, `Workflow/${NAME}`, await Effect.runPromise(Flow.executionId({ run })));
  return runtime.runPromiseExit(Flow.execute({ run }));
};
const setAgents = (agents: number) => {
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, agents, Date.now() / 1000);
  platform.wakes.runPlanChanged({ workflow: NAME, source: 'its agents\' limit set' });
};
const summaries = () => Effect.runPromise(platform.tasks.taskSummaries({ workflow: NAME }));
const marks = async () => Object.fromEntries((await summaries()).map((t) => [t.ref.item, t.needsAgent]));
const headOfQueue = async () => (await Effect.runPromise(queueNow({ workflow: NAME, run: 'a look' }) as Effect.Effect<ReadonlyArray<{ readonly ref: { readonly item: string } }>, unknown>)).map((t) => t.ref.item);
/** The open records of its agent step: a run that gave its slot up leaves none waiting. */
const openAgentRecords = () => {
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  try {
    return (db.query('SELECT COUNT(*) AS n FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL').get(NAME, AGENT.name) as { n: number }).n;
  } finally {
    db.close();
  }
};

test('1. at an agents\' limit of 0, a run at its agent step ends, its slot given up, and its task goes to the back of the queue, marked with why', async () => {
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(NAME, 4, Date.now() / 1000);
  setAgents(0);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: NAME, work: { lines: [{ label: 'to write', items: ['a', 'b', 'c'] }], waits: [] }, everyItem: true }));
  expect((await summaries()).map((t) => t.ref.item)).toEqual(['a', 'b', 'c']);

  const ended = await oneRun('r1');
  expect(Exit.isFailure(ended) && Cause.squash(ended.cause)).toBe(NEEDS_AN_AGENT_STOOD_DOWN);
  expect(agentRan).toEqual([]);
  expect(openAgentRecords()).toBe(0);
  const a = (await summaries()).find((t) => t.ref.item === 'a')!;
  expect({ status: a.status, needsAgent: a.needsAgent, why: a.why, tries: a.tries }).toEqual({ status: 'queued', needsAgent: "its agents' limit is 0", why: "needs an agent: its agents' limit is 0", tries: 0 });
  expect(queueOrder(await summaries()).map((t) => t.ref.item)).toEqual(['b', 'c', 'a']);
}, 20_000);

test('1. the spending limit holding ends the run the same way, with its own words', async () => {
  setAgents(1);
  week = { good: { usedPercent: 96, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  const ended = await oneRun('r2');
  expect(Exit.isFailure(ended) && Cause.squash(ended.cause)).toBe(NEEDS_AN_AGENT_STOOD_DOWN);
  expect((await marks()).b).toBe("the week's use is 96%, at or past the spending limit of 95%");
  expect(agentRan).toEqual([]);
  week = { good: { usedPercent: 10, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
}, 20_000);

test('2. while no agent can be had its Pick passes over marked tasks, and takes them in queue order once one can', async () => {
  setAgents(0);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: NAME, work: { lines: [{ label: 'to write', items: ['a', 'b', 'c', 'd'] }], waits: [] }, everyItem: true }));
  expect(queueOrder(await summaries()).map((t) => t.ref.item)).toEqual(['c', 'a', 'b', 'd']);
  // c is unmarked, so a run takes it and marks it; d, unmarked, is then all a Pick sees.
  await oneRun('r3');
  expect(await headOfQueue()).toEqual(['d']);
  setAgents(1);
  expect(await headOfQueue()).toEqual(['a', 'b', 'd', 'c']);
}, 20_000);

test('3. an agent step that ran on a marked task clears its mark', async () => {
  // With an agent to be had, the queue's head is a, marked: a run takes it, its agent runs, and its mark clears; then b.
  const ended = await oneRun('r4');
  expect(Exit.isSuccess(ended)).toBe(true);
  expect(agentRan).toEqual(['a']);
  const ran = await oneRun('r5');
  expect(Exit.isSuccess(ran)).toBe(true);
  expect(agentRan).toEqual(['a', 'b']);
  expect(await marks()).toMatchObject({ a: null, b: null });
}, 20_000);

test('3. something new from outside its workflow clears the mark; a note of its own workflow does not', async () => {
  const mark = (item: string) => Effect.runPromise(platform.tasks.markNeedsAgent({ task: { workflow: NAME, item }, by: { workflow: NAME, run: 'rx', step: 'Write' }, why: "its agents' limit is 0" }));
  for (const item of ['a', 'b', 'c', 'd']) await mark(item);
  await Effect.runPromise(platform.tasks.requeue({ task: { workflow: NAME, item: 'a' }, by: { workflow: 'Other', run: 'o1', step: 'Fix' }, why: 'its gap was fixed' }));
  await Effect.runPromise(platform.tasks.moveToFront({ workflow: NAME, items: ['b'], by: BY_HAND, why: 'wanted first' }));
  await Effect.runPromise(platform.tasks.appendTaskNote({ task: { workflow: NAME, item: 'c' }, by: { workflow: 'Other', run: 'o2', step: 'Check' }, kind: 'edit verified', why: 'its file changed' }));
  await Effect.runPromise(platform.tasks.appendTaskNote({ task: { workflow: NAME, item: 'd' }, by: { workflow: NAME, run: 'r9', step: 'Pick' }, kind: 'claim not credible', why: 'its own note' }));
  expect(await marks()).toEqual({ a: null, b: null, c: null, d: "its agents' limit is 0" });
});

test('4. the open workflow\'s figures count marked tasks by reason, and its status table says how many queued tasks need agent', async () => {
  const tasks = await summaries();
  expect(needsAgentReasons(tasks)).toEqual([{ why: "its agents' limit is 0", tasks: 1 }]);
  setAgents(0);
  const figures = await Effect.runPromise(platform.figures({ workflow: NAME, now: Date.now() / 1000, hours: 1 }));
  expect(figures?.needingAnAgent).toEqual({ reasons: [{ why: "its agents' limit is 0", tasks: 1 }], passedOverBecause: "its agents' limit is 0" });

  await Effect.runPromise(platform.queueCounts.count(NAME));
  const view = await Effect.runPromise(platform.view({ now: Date.now() / 1000, phases: ['main'], top: { name: 'Test', description: 'Test.' } }));
  const w = view.groups.flatMap((g) => g.workflows).find((x) => x.name === NAME)!;
  expect(w.queuedNeedingAnAgent).toBe(1);
  expect(queueSum(w.queue!, w.queuedNeedingAnAgent).addends.map(addendLabel)).toEqual(['queued (1 needs agent)', 'in progress', 'blocked', 'done']);
  expect(queueSum({ queued: 804, 'in progress': 0, blocked: 0, done: 3 }, 12).addends.map((a) => `${a.text} ${addendLabel(a)}`)[0]).toBe('804 queued (12 need agent)');
  // A workflow with no agent step can mark nothing, and its table says nothing of it.
  expect(queueSum({ queued: 804, 'in progress': 0, blocked: 0, done: 3 }, null).addends.map(addendLabel)[0]).toBe('queued');
}, 20_000);

test('5. a run whose item is not a task its Pick reads is not marked: in a test the run fails saying so, so the mark never lands where no Pick passes over it', async () => {
  const OFF = 'Off its list test';
  const offPick = defineStep({ name: 'Pick', runs: 'deterministic', description: 'Names an item its list does not hold.', at: import.meta.path, success: Schema.String, picked: () => true, subject: (item) => item });
  const offAgent = defineStep({ name: 'Write', runs: 'agentic', description: 'An agent works on it.', at: import.meta.path, success: Schema.String });
  const OffFlow = defineWorkflow({
    phase: 'main', item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Test.', steps: () => [offPick, offAgent],
    items: () => Effect.succeed(['listed']),
    outcomes: (written: string) => [{ outcome: written, finished: false }],
    graph: () => [{ from: RUN_STARTS, to: offPick.name, when: 'each run' }, { from: offPick.name, to: offAgent.name, when: 'it found an item' }, { from: offAgent.name, to: RUN_ENDS, when: 'always' }],
  })(OFF, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
  const offLive = OffFlow.toLayer(() => Effect.gen(function* () {
    yield* offPick.run(Effect.succeed('not on its list'));
    return yield* offAgent.run(Effect.succeed('written'));
  }));
  const offRuntime = ManagedRuntime.make(pipe(offLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
  try {
    budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(OFF, 1, Date.now() / 1000);
    budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(OFF, 0, Date.now() / 1000);
    await Effect.runPromise(platform.tasks.recordListing({ workflow: OFF, work: { lines: [{ label: 'to write', items: ['listed'] }], waits: [] }, everyItem: true }));
    const ended = await offRuntime.runPromiseExit(OffFlow.execute({ run: 'off1' }));
    expect(Exit.isFailure(ended) && String(Cause.squash(ended.cause))).toContain('not on its list, which is not a task its Pick reads');
    const marked = (await Effect.runPromise(platform.tasks.taskNotes({ workflow: OFF, item: 'not on its list' }))).filter((n) => n.kind === 'needs an agent');
    expect(marked).toEqual([]);
  } finally {
    await offRuntime.dispose();
  }
}, 20_000);
