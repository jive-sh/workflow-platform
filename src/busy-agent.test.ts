/**
 * A RUN WHOSE FIRST AGENT CALL FINDS EVERY AGENT IN USE GIVES ITS RUN SLOT UP. Alex, 2026-11-21: "when agents are limited on
 * a workflow, the task is supposed to move back to the end of the queue this is what we agreed on. we don't just keep it
 * stuck on the agent step. we mark the task as needing an agent and put it back so the next one can start."
 *
 *   1. With an agents' limit of 1 held by one run, a second run's first agent call marks its task, ends, and frees its run
 *      slot; the next task starts.
 *   2. While every agent is in use its Pick passes over marked tasks and waits, taking none however often it is woken; an
 *      agent step ending lets it take them in their queue's order.
 *   3. A run past its first agent call waits for the agent in use, its task unmarked: what a run in its loop does is Alex's
 *      to decide, and until he does it waits.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Deferred, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, NEEDS_AN_AGENT_STOOD_DOWN, RUN_ENDS, RUN_STARTS, sqliteStorage } from './index';
import { SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';
import { queueOrder } from './tasks';

const scratch = path.join(import.meta.dir, '..', '.scratch', `busy-agent-${process.pid}`);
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
const { defineStep, defineWorkflow, queueNow } = platform.steps;

let started = 0;
/** A run counts among its workflow's unfinished runs from its first line, as the engine's records count it once it began. */
const begins = (workflow: string, id: string) => Effect.sync(() => {
  started += 1;
  engineDb.query("INSERT INTO cluster_messages VALUES (?, ?, ?, 'run', 0)").run(started, `Workflow/${workflow}`, id);
});
const ends = (id: string) => Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(id); });
const unfinishedRuns = (workflow: string) => (engineDb.query('SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_type = ? AND processed = 0').get(`Workflow/${workflow}`) as { n: number }).n;
const records = <A>(sql: string, ...params: ReadonlyArray<string>): ReadonlyArray<A> => {
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  try {
    return db.query(sql).all(...params) as ReadonlyArray<A>;
  } finally {
    db.close();
  }
};
/** Until `holds` is true, or `ms` have passed: whether it came true. */
const until = async (holds: () => boolean, ms = 5000) => {
  for (const began = Date.now(); Date.now() - began < ms; await new Promise((r) => setTimeout(r, 20))) if (holds()) return true;
  return holds();
};
/** The run's result, or `still waiting` where it has not ended in `ms`. */
const endsWithin = (ms: number, ended: Promise<Exit.Exit<string, unknown>>) =>
  Promise.race([ended.then((e) => (Exit.isSuccess(e) ? e.value : `failed: ${String(Cause.squash(e.cause))}`)), new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), ms))]);
const failedWith = (e: Exit.Exit<string, unknown>) => (Exit.isFailure(e) ? Cause.squash(e.cause) : null);

// ------------------------------------------------------------------------------------------------- one agent call a run

const NAME = 'Busy test';
/** Each agent call, by item, held until a test lets it go. */
const holding = new Map<string, Deferred.Deferred<void>>();
const agentRan: string[] = [];
/** Every item a Pick claimed, in order; and how many times a Pick read its queue. */
const claimed: string[] = [];
let picks = 0;
const PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: "Its queue's head.", at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null, subject: (item) => item });
const WRITE = defineStep({ name: 'Write', runs: 'agentic', model: 'test-model', description: 'An agent works on it.', at: import.meta.path, success: Schema.String });
const Flow = defineWorkflow({
  item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Test.', steps: () => [PICK, WRITE], model: 'a test model',
  items: () => Effect.succeed(['a', 'b', 'c', 'd']),
  outcomes: (written: string) => [{ outcome: written, finished: false }],
  graph: () => [{ from: RUN_STARTS, to: PICK.name, when: 'each run' }, { from: PICK.name, to: WRITE.name, when: 'it found an item' }, { from: PICK.name, to: RUN_ENDS, when: 'nothing' }, { from: WRITE.name, to: RUN_ENDS, when: 'always' }],
})(NAME, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const live = Flow.toLayer((_, executionId) => pipe(
  Effect.gen(function* () {
    yield* begins(NAME, executionId);
    const item = yield* PICK.run(Effect.map(queueNow({ workflow: NAME, run: executionId }), (queue) => {
      picks += 1;
      const head = queue[0]?.ref.item ?? null;
      if (head !== null) claimed.push(head);
      return head;
    }));
    if (item === null) return 'nothing';
    return yield* WRITE.run(Effect.gen(function* () {
      agentRan.push(item);
      const held = yield* Deferred.make<void>();
      holding.set(item, held);
      yield* Deferred.await(held);
      return `${item}: an agent wrote it`;
    }));
  }),
  Effect.ensuring(ends(executionId)),
));
const runtime = ManagedRuntime.make(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
afterAll(() => runtime.dispose());
/** Starts a run as its trigger does: through its run limit. */
const start = (run: string) => runtime.runPromiseExit(Flow.execute({ run }));
const letGo = (item: string) => Effect.runPromise(Deferred.succeed(holding.get(item)!, undefined));
const summaries = () => Effect.runPromise(platform.tasks.taskSummaries({ workflow: NAME }));
const marks = async () => Object.fromEntries((await summaries()).map((t) => [t.ref.item, t.needsAgent]));

test("1. with its agents' limit of 1 in use, a second run's first agent call marks its task, ends and frees its run slot, and the next task starts", async () => {
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(NAME, 2, Date.now() / 1000);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(NAME, 1, Date.now() / 1000);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: NAME, work: { lines: [{ label: 'to write', items: ['a', 'b', 'c', 'd'] }], waits: [] }, everyItem: true }));

  // The first run takes the one agent and holds it.
  const first = start('r1');
  expect(await until(() => holding.has('a'))).toBe(true);

  // The second takes b, and its first agent call finds the agent in use: b goes to the back of the queue, marked with why.
  const second = await start('r2');
  expect(failedWith(second)).toBe(NEEDS_AN_AGENT_STOOD_DOWN);
  expect(agentRan).toEqual(['a']);
  const b = (await summaries()).find((t) => t.ref.item === 'b')!;
  expect({ status: b.status, needsAgent: b.needsAgent, why: b.why, tries: b.tries }).toEqual({ status: 'queued', needsAgent: 'its agent is in use', why: 'needs an agent: its agent is in use', tries: 0 });
  expect(queueOrder(await summaries()).map((t) => t.ref.item)).toEqual(['c', 'd', 'b']);
  // Its record ended, waiting on nothing, and its run slot is free: only the first run is going.
  expect(records<{ ended: number | null; waiting: string | null }>('SELECT ended, waiting FROM step_runs WHERE workflow = ? AND step = ? ORDER BY id', NAME, WRITE.name).map((r) => ({ ended: r.ended !== null, waiting: r.waiting }))).toEqual([{ ended: false, waiting: null }, { ended: true, waiting: null }]);
  expect(unfinishedRuns(NAME)).toBe(1);

  // So the next run starts within the run limit of 2, and takes the next task.
  const third = await start('r3');
  expect(claimed).toEqual(['a', 'b', 'c']);
  expect(failedWith(third)).toBe(NEEDS_AN_AGENT_STOOD_DOWN);

  await letGo('a');
  expect(Exit.isSuccess(await first)).toBe(true);
}, 20_000);

test('2. while every agent is in use its Pick passes over marked tasks and waits, taking none however often it is woken; an agent step ending lets it take them in queue order', async () => {
  // d, unmarked, is the queue's head: a run takes it and holds the agent.
  const holder = start('r4');
  expect(await until(() => holding.has('d'))).toBe(true);
  // a, unmarked, is taken next, and marked at its first agent call.
  expect(failedWith(await start('r5'))).toBe(NEEDS_AN_AGENT_STOOD_DOWN);
  expect(await marks()).toEqual({ a: 'its agent is in use', b: 'its agent is in use', c: 'its agent is in use', d: null });

  // Every queued task is marked: the next run's Pick passes over them all and waits.
  const claimedBefore = [...claimed];
  const waiter = start('r6');
  expect(await until(() => records('SELECT 1 FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL AND waiting IS NOT NULL', NAME, PICK.name).length === 1)).toBe(true);
  // Past the wakes the runs before it raise a second after they end, so only this test's wakes are counted.
  await new Promise((r) => setTimeout(r, 1200));
  const picksBefore = picks;
  // Woken over and over by notes and wakes that free no agent, it reads its queue again each time and takes nothing.
  for (let k = 0; k < 5; k += 1) {
    platform.wakes.wakePicksOf(NAME, 'a test');
    await new Promise((r) => setTimeout(r, 30));
  }
  expect(await endsWithin(300, waiter)).toBe('still waiting');
  expect(picks - picksBefore).toBe(5);
  expect(claimed).toEqual(claimedBefore);
  expect(agentRan).toEqual(['a', 'd']);
  expect(records<{ n: number }>('SELECT COUNT(*) AS n FROM step_runs WHERE workflow = ? AND step = ?', NAME, PICK.name)[0]!.n).toBe(6);
  const [said] = records<{ waiting: string }>('SELECT waiting FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL', NAME, PICK.name);
  expect(said!.waiting).toBe('no task it can claim (3 queued, none it can claim now, 3 of them passed over as needing an agent or with nothing new since their last run); it waits for a task returned to its queue, a new item, an agent step ending, a run ending or a limit change');

  // The agent step ends: the waiting Pick takes the queue's head, b, the first marked, and its agent runs on it.
  await letGo('d');
  expect(Exit.isSuccess(await holder)).toBe(true);
  expect(await until(() => holding.has('b'))).toBe(true);
  expect(claimed).toEqual([...claimedBefore, 'b']);
  await letGo('b');
  expect(await endsWithin(5000, waiter)).toBe('b: an agent wrote it');
  expect((await marks()).b).toBeNull();
}, 20_000);

// ---------------------------------------------------------------------------------------------- two agent calls a run

const LOOP = 'Busy loop test';
const loopHolding = new Map<string, Deferred.Deferred<void>>();
/** The agent calls and the steps between them that a test holds, by item and call: `x 1`. */
const toHold = new Set<string>();
const held = (key: string) => Effect.gen(function* () {
  if (!toHold.has(key)) return;
  const d = yield* Deferred.make<void>();
  loopHolding.set(key, d);
  yield* Deferred.await(d);
});
const LOOP_PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: "Its queue's head.", at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null, subject: (item) => item });
const LOOP_WRITE = defineStep({ name: 'Write', runs: 'agentic', model: 'test-model', description: 'An agent works on it.', at: import.meta.path, success: Schema.Number });
const LOOP_VERIFY = defineStep({ name: 'Verify', runs: 'deterministic', description: 'Compiles what it wrote.', at: import.meta.path, success: Schema.Number });
const Loop = defineWorkflow({
  item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Test.', steps: () => [LOOP_PICK, LOOP_WRITE, LOOP_VERIFY], model: 'a test model',
  items: () => Effect.succeed(['x', 'y']),
  outcomes: (written: string) => [{ outcome: written, finished: false }],
  graph: () => [
    { from: RUN_STARTS, to: LOOP_PICK.name, when: 'each run' }, { from: LOOP_PICK.name, to: LOOP_WRITE.name, when: 'it found an item' },
    { from: LOOP_WRITE.name, to: LOOP_VERIFY.name, when: 'always' }, { from: LOOP_VERIFY.name, to: LOOP_WRITE.name, when: 'a write is left' }, { from: LOOP_VERIFY.name, to: RUN_ENDS, when: 'no write is left' },
  ],
})(LOOP, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const loopLive = Loop.toLayer((_, executionId) => pipe(
  Effect.gen(function* () {
    yield* begins(LOOP, executionId);
    const item = yield* LOOP_PICK.run(Effect.map(queueNow({ workflow: LOOP, run: executionId }), (queue) => queue[0]?.ref.item ?? null));
    if (item === null) return 'nothing';
    for (let call = 1; call <= 2; call += 1) {
      yield* LOOP_WRITE.run(Effect.as(held(`${item} ${call}`), call), { call });
      yield* LOOP_VERIFY.run(Effect.as(held(`${item} verify ${call}`), call), { call });
    }
    return `${item}: written twice`;
  }),
  Effect.ensuring(ends(executionId)),
));
const loopRuntime = ManagedRuntime.make(pipe(loopLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
afterAll(() => loopRuntime.dispose());

test('3. a run past its first agent call waits for the agent in use, its task unmarked, and goes on once the agent is free', async () => {
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(LOOP, 2, Date.now() / 1000);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(LOOP, 1, Date.now() / 1000);
  await Effect.runPromise(platform.tasks.recordListing({ workflow: LOOP, work: { lines: [{ label: 'to write', items: ['x', 'y'] }], waits: [] }, everyItem: true }));
  toHold.add('x verify 1').add('y 1');

  // x's run writes once, and is held compiling, its agent free; y's run takes the agent for its first write, and holds it.
  const onX = loopRuntime.runPromiseExit(Loop.execute({ run: 'l1' }));
  expect(await until(() => loopHolding.has('x verify 1'))).toBe(true);
  const onY = loopRuntime.runPromiseExit(Loop.execute({ run: 'l2' }));
  expect(await until(() => loopHolding.has('y 1'))).toBe(true);

  // x's second write finds the agent in use: past its first agent call, it waits, saying so, and x is not marked.
  await Effect.runPromise(Deferred.succeed(loopHolding.get('x verify 1')!, undefined));
  expect(await until(() => records('SELECT 1 FROM step_runs WHERE workflow = ? AND step = ? AND call = 2 AND ended IS NULL AND waiting IS NOT NULL', LOOP, LOOP_WRITE.name).length === 1)).toBe(true);
  expect(await endsWithin(300, onX)).toBe('still waiting');
  expect(records<{ waiting: string }>('SELECT waiting FROM step_runs WHERE workflow = ? AND step = ? AND call = 2 AND ended IS NULL', LOOP, LOOP_WRITE.name).map((r) => r.waiting)).toEqual(['waits for an agent: 1 of its 1 in use']);
  expect((await Effect.runPromise(platform.tasks.taskSummaries({ workflow: LOOP }))).map((t) => t.needsAgent)).toEqual([null, null]);

  // y's agent step ends: x's run takes the agent, and both runs write twice.
  await Effect.runPromise(Deferred.succeed(loopHolding.get('y 1')!, undefined));
  expect((await Promise.all([onX, onY])).map((e) => (Exit.isSuccess(e) ? e.value : String(Cause.squash(e.cause))))).toEqual(['x: written twice', 'y: written twice']);
  expect((await Effect.runPromise(platform.tasks.taskSummaries({ workflow: LOOP }))).map((t) => t.needsAgent)).toEqual([null, null]);
}, 20_000);
