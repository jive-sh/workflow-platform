/**
 * A RUN CLAIMS ITS AGENTS AT ITS FIRST AGENT STEP, AND HOLDS THEM TO ITS END (`steps.ts` `claimAgentsOrEnd`). Alex, 2026-11-22: "a subworkflow write C claims
 * one on decompiles agents so while that task's own workflow is doing all these different things, some are agentic steps and
 * deterministic steps but as that's going on decompile is down one agent", and "the running task that gets blocked on
 * needing an agent is marked as needing an agent then stopped and moved back to the queue's end".
 *
 *   1. A run of a sub-workflow with an agent step (Write C's shape) holds its claim across its compiles, against the agents'
 *      limit of the workflow above it, and its claim's start and end are recorded.
 *   2. A second run that reaches it with the limit at 1 never waits: its task goes to the back of the queue, marked.
 *   3. The Pick above passes over marked tasks until the claim ends, and then takes them in queue order.
 *   4. A claim ends when its run fails.
 *   5. While the spending limit holds no claim is given, and a run holding one ends before its next agent call.
 *   6. A run claims at its first agent step, what comes before it run with none; a run under a run that holds a claim takes none.
 *   7. A sub-workflow step that keeps its agent until its run ends (Decompile's Write C) has its claim held by the run above,
 *      through the check between its calls: no other run takes the agent in between, and its next call takes no new claim.
 *   8. A claim holds through a handover, counting only while the run above it is unfinished.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Cause, Deferred, Effect, Exit, Layer, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkflowPlatform, NEEDS_AN_AGENT_STOOD_DOWN, RUN_ENDS, RUN_STARTS, runsNow, sqliteStorage, type WeekUsageNow } from './index';
import { SET_WORKFLOW_BUDGET_SQL, SET_WORKFLOW_RUNS_SQL } from './storage/budgets';
import { queueOrder } from './tasks';

const scratch = path.join(import.meta.dir, '..', '.scratch', `agent-claims-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
// The engine's records of its runs, as `effect/cluster` keeps them: the in-memory engine this test runs keeps none.
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER, payload TEXT);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };
/** The project's week, as a test sets it: below the default spending limit until one says otherwise. */
let week: WeekUsageNow = { good: { usedPercent: 10, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
const platform = createWorkflowPlatform<never>({
  project: {
    sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
    texts: { write: () => '', read: () => '' },
    runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
    processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
    weekUsage: { now: () => Effect.sync(() => week), staleAfterSeconds: 3600 },
  },
  storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => budgetsFile, processes }),
});
const { defineStep, defineSubWorkflow, defineWorkflow, queueNow } = platform.steps;

// ------------------------------------------------------------------------------------- the workflows, Decompile's shape

/** The calls and compiles a test holds, by item and call (`a write 1`, `a verify 1`, or any item's: `* write 1`), until it lets them go. */
const toHold = new Set<string>();
const holding = new Map<string, Deferred.Deferred<void>>();
const held = (key: string) => Effect.gen(function* () {
  const anyItem = key.replace(/^\S+ /, '* ');
  const name = toHold.has(key) ? key : toHold.has(anyItem) ? anyItem : null;
  if (name === null) return;
  const d = yield* Deferred.make<void>();
  holding.set(name, d);
  yield* Deferred.await(d);
});
/** Lets a held call go, and forgets it, so a later wait for the same key waits for a new hold. */
const letGo = (key: string) => {
  const d = holding.get(key)!;
  holding.delete(key);
  return Effect.runPromise(Deferred.succeed(d, undefined));
};
/** Items whose first compile fails. */
const failing = new Set<string>();
const agentCalls: string[] = [];

const WRITE = defineStep({ name: 'Write', runs: 'agentic', model: 'test-model', description: 'An agent writes.', at: import.meta.path, success: Schema.Number });
const VERIFY = defineStep({ name: 'Verify', runs: 'deterministic', description: 'Compiles what it wrote.', at: import.meta.path, success: Schema.Number });
const WRITER = 'Claims writer';
const Writer = defineWorkflow({
  item: null, at: import.meta.path, description: 'Writes twice, compiling each.', steps: () => [WRITE, VERIFY],
  graph: () => [
    { from: RUN_STARTS, to: WRITE.name, when: 'each run' }, { from: WRITE.name, to: VERIFY.name, when: 'always' },
    { from: VERIFY.name, to: WRITE.name, when: 'a write is left' }, { from: VERIFY.name, to: RUN_ENDS, when: 'no write is left' },
  ],
})(WRITER, { payload: { parent: Schema.String, item: Schema.String }, idempotencyKey: ({ parent }) => parent, success: Schema.Number, error: Schema.String });
const writerLive = Writer.toLayer(({ item }) => Effect.gen(function* () {
  for (let call = 1; call <= 2; call += 1) {
    yield* WRITE.run(Effect.andThen(held(`${item} write ${call}`), Effect.sync(() => { agentCalls.push(`${item} ${call}`); return call; })), { call });
    yield* VERIFY.run(Effect.andThen(held(`${item} verify ${call}`), failing.has(item) ? Effect.fail('the compile broke') : Effect.succeed(call)), { call });
  }
  return 2;
}));

const PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: "Its queue's head.", at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null, subject: (item) => item });
const WRITER_STEP = defineSubWorkflow({ workflow: Writer, at: import.meta.path, success: Schema.Number });
const TOP = 'Claims top';
const Top = defineWorkflow({
  item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Picks, then writes as a sub-workflow.', steps: () => [PICK, WRITER_STEP],
  items: () => Effect.succeed(['a', 'b', 'c']),
  outcomes: (written: string) => [{ outcome: written, finished: false }],
  graph: () => [
    { from: RUN_STARTS, to: PICK.name, when: 'each run' }, { from: PICK.name, to: WRITER_STEP.name, when: 'it found an item' }, { from: PICK.name, to: RUN_ENDS, when: 'nothing' },
    { from: WRITER_STEP.name, to: RUN_ENDS, when: 'always' },
  ],
})(TOP, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const topLive = Top.toLayer((_, executionId) => pipe(
  Effect.gen(function* () {
    const item = yield* PICK.run(Effect.map(queueNow({ workflow: TOP, run: executionId }), (queue) => queue[0]?.ref.item ?? null));
    if (item === null) return 'nothing';
    yield* WRITER_STEP.run({ parent: executionId, item });
    return `${item}: written`;
  }),
  // A run the engine suspends (a handover) is unfinished, as the engine's records keep it: only an end marks it finished.
  Effect.onExit((exit) => (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) ? Effect.void : Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(executionId); }))),
));

// A workflow with an agent step of its own, after its Pick, and Writer under it.
const SOLO = 'Claims solo';
const SOLO_PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: "Its queue's head.", at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null, subject: (item) => item });
const SOLO_PLAN = defineStep({ name: 'Plan', runs: 'agentic', model: 'test-model', description: 'An agent plans.', at: import.meta.path, success: Schema.Number });
const SOLO_WRITER = defineSubWorkflow({ workflow: Writer, at: import.meta.path, success: Schema.Number });
const Solo = defineWorkflow({
  item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Plans with an agent, then writes.', steps: () => [SOLO_PICK, SOLO_PLAN, SOLO_WRITER],
  items: () => Effect.succeed(['s']),
  outcomes: (written: string) => [{ outcome: written, finished: false }],
  graph: () => [
    { from: RUN_STARTS, to: SOLO_PICK.name, when: 'each run' }, { from: SOLO_PICK.name, to: SOLO_PLAN.name, when: 'it found an item' }, { from: SOLO_PICK.name, to: RUN_ENDS, when: 'nothing' },
    { from: SOLO_PLAN.name, to: SOLO_WRITER.name, when: 'always' }, { from: SOLO_WRITER.name, to: RUN_ENDS, when: 'always' },
  ],
})(SOLO, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const soloLive = Solo.toLayer((_, executionId) => pipe(
  Effect.gen(function* () {
    const item = yield* SOLO_PICK.run(Effect.map(queueNow({ workflow: SOLO, run: executionId }), (queue) => queue[0]?.ref.item ?? null));
    if (item === null) return 'nothing';
    yield* SOLO_PLAN.run(Effect.andThen(held(`${item} plan`), Effect.succeed(1)));
    yield* SOLO_WRITER.run({ parent: executionId, item });
    return `${item}: written`;
  }),
  Effect.ensuring(Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(executionId); })),
));

// Decompile's shape with rounds: each round calls a one-write sub-workflow, then a check with no agent, and the sub-workflow
// step keeps its agent until the run above ends (`agentKeptUntilThisRunEnds`).
const ROUND_WRITE = defineStep({ name: 'Write', runs: 'agentic', model: 'test-model', description: 'An agent writes once.', at: import.meta.path, success: Schema.Number });
const ROUND_WRITER = 'Claims round writer';
const RoundWriter = defineWorkflow({
  item: null, at: import.meta.path, description: 'Writes once.', steps: () => [ROUND_WRITE],
  graph: () => [{ from: RUN_STARTS, to: ROUND_WRITE.name, when: 'each run' }, { from: ROUND_WRITE.name, to: RUN_ENDS, when: 'always' }],
})(ROUND_WRITER, { payload: { parent: Schema.String, item: Schema.String, round: Schema.Number }, idempotencyKey: ({ parent, round }) => `${parent}/${round}`, success: Schema.Number, error: Schema.String });
const roundWriterLive = RoundWriter.toLayer(({ item, round }) =>
  ROUND_WRITE.run(Effect.sync(() => { agentCalls.push(`${item} round ${round}`); return round; })));
const ROUNDS_PICK = defineStep({ name: 'Pick', runs: 'deterministic', description: "Its queue's head.", at: import.meta.path, success: Schema.NullOr(Schema.String), picked: (item) => item !== null, subject: (item) => item });
const ROUNDS_WRITER = defineSubWorkflow({ workflow: RoundWriter, at: import.meta.path, success: Schema.Number, agentKeptUntilThisRunEnds: true });
const ROUNDS_CHECK = defineStep({ name: 'Check', runs: 'deterministic', description: 'Checks what it wrote, with no agent.', at: import.meta.path, success: Schema.Number });
const ROUNDS = 'Claims rounds';
const Rounds = defineWorkflow({
  item: 'function', finishedWord: 'written', at: import.meta.path, description: 'Picks, then two rounds of a write and a check.', steps: () => [ROUNDS_PICK, ROUNDS_WRITER, ROUNDS_CHECK],
  items: () => Effect.succeed(['x', 'y']),
  outcomes: (written: string) => [{ outcome: written, finished: false }],
  graph: () => [
    { from: RUN_STARTS, to: ROUNDS_PICK.name, when: 'each run' }, { from: ROUNDS_PICK.name, to: ROUNDS_WRITER.name, when: 'it found an item' }, { from: ROUNDS_PICK.name, to: RUN_ENDS, when: 'nothing' },
    { from: ROUNDS_WRITER.name, to: ROUNDS_CHECK.name, when: 'always' }, { from: ROUNDS_CHECK.name, to: ROUNDS_WRITER.name, when: 'a round is left' }, { from: ROUNDS_CHECK.name, to: RUN_ENDS, when: 'no round is left' },
  ],
})(ROUNDS, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.String, error: Schema.String });
const roundsLive = Rounds.toLayer((_, executionId) => pipe(
  Effect.gen(function* () {
    const item = yield* ROUNDS_PICK.run(Effect.map(queueNow({ workflow: ROUNDS, run: executionId }), (queue) => queue[0]?.ref.item ?? null));
    if (item === null) return 'nothing';
    for (let round = 1; round <= 2; round += 1) {
      yield* ROUNDS_WRITER.run({ parent: executionId, item, round }, { call: round });
      yield* ROUNDS_CHECK.run(Effect.andThen(held(`${item} check ${round}`), Effect.succeed(round)), { call: round });
    }
    return `${item}: written`;
  }),
  Effect.ensuring(Effect.sync(() => { engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(executionId); })),
));

const runtime = ManagedRuntime.make(pipe(
  Layer.mergeAll(
    topLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, writerLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, soloLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
    roundWriterLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, roundsLive as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
  ),
  Layer.provideMerge(WorkflowEngine.layerMemory),
));
afterAll(() => runtime.dispose());

// ---------------------------------------------------------------------------------------------------------- helpers

let started = 0;
/** Starts a run as its trigger does, with the engine's record of it, which its end marks finished. */
const start = async (workflow: { readonly execute: (p: { readonly run: string }) => Effect.Effect<string, unknown, WorkflowEngine.WorkflowEngine>; readonly executionId: (p: { readonly run: string }) => Effect.Effect<string> }, name: string, run: string) => {
  started += 1;
  const id = await Effect.runPromise(workflow.executionId({ run }));
  engineDb.query("INSERT INTO cluster_messages VALUES (?, ?, ?, 'run', 0)").run(started, `Workflow/${name}`, id);
  return { id, ended: runtime.runPromiseExit(workflow.execute({ run })) };
};
const startTop = (run: string) => start(Top, TOP, run);
const records = <A>(sql: string, ...params: ReadonlyArray<string>): ReadonlyArray<A> => {
  const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
  try {
    return db.query(sql).all(...params) as ReadonlyArray<A>;
  } finally {
    db.close();
  }
};
const until = async (holds: () => boolean, ms = 5000) => {
  for (const began = Date.now(); Date.now() - began < ms; await new Promise((r) => setTimeout(r, 20))) if (holds()) return true;
  return holds();
};
const endsWithin = (ms: number, ended: Promise<Exit.Exit<string, unknown>>) =>
  Promise.race([ended.then((e) => (Exit.isSuccess(e) ? e.value : `failed: ${String(Cause.squash(e.cause))}`)), new Promise<string>((resolve) => setTimeout(() => resolve('still going'), ms))]);
const claimsNow = () => Effect.runPromise(platform.steps.agentClaimsNow());
const summaries = (workflow: string) => Effect.runPromise(platform.tasks.taskSummaries({ workflow }));
const marks = async (workflow: string) => Object.fromEntries((await summaries(workflow)).map((t) => [t.ref.item, t.needsAgent]));
const setLimits = (workflow: string, limits: { readonly runs: number; readonly agents: number }) => {
  budgetsDb.query(SET_WORKFLOW_RUNS_SQL).run(workflow, limits.runs, Date.now() / 1000);
  budgetsDb.query(SET_WORKFLOW_BUDGET_SQL).run(workflow, limits.agents, Date.now() / 1000);
  platform.wakes.runPlanChanged({ workflow, source: 'its limits set' });
};

// ------------------------------------------------------------------------------------------------------------ tests

test("1. a sub-workflow run with an agent step holds its claim across its compiles, against the agents' limit of the workflow above, recorded from start to end", async () => {
  setLimits(TOP, { runs: 4, agents: 1 });
  await Effect.runPromise(platform.tasks.recordListing({ workflow: TOP, work: { lines: [{ label: 'to write', items: ['a', 'b', 'c'] }], waits: [] }, everyItem: true }));
  toHold.add('a verify 1').add('a verify 2');

  const first = await startTop('r1');
  // In its compile, a step with no agent: the run still holds Top's one agent.
  expect(await until(() => holding.has('a verify 1'))).toBe(true);
  const [claim] = await claimsNow();
  expect(claim).toMatchObject({ workflow: WRITER, top: { run: first.id, workflow: TOP }, agents: 1, ended: null });
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(TOP))).toBe('its agent is in use');
  // The run above reads as holding an agent, at its sub-workflow step, as the page counts it.
  const unfinished = await Effect.runPromise(platform.storage.engine.unfinishedRuns());
  const newest = await Effect.runPromise(platform.storage.stepRecords.newestStepRecords([...unfinished.map((u) => u.run), claim!.run]));
  const top = runsNow({ declared: platform.steps.declaredWorkflows(), unfinished: [...unfinished, { workflow: WRITER, run: claim!.run }], newest, claims: await claimsNow() }).find((w) => w.workflow === TOP)!;
  expect({ doing: top.doing, onAgents: top.onAgents }).toEqual({ doing: [{ doing: { kind: 'holding an agent' }, runs: 1 }], onAgents: 1 });

  // Its second write takes no agent of its own and never waits: no agent record says it waits on anything.
  toHold.delete('a verify 1');
  await letGo('a verify 1');
  expect(await until(() => holding.has('a verify 2'))).toBe(true);
  expect(agentCalls).toEqual(['a 1', 'a 2']);
  expect(records('SELECT 1 FROM step_runs WHERE workflow = ? AND waiting IS NOT NULL', WRITER)).toEqual([]);
  expect((await claimsNow()).map((c) => c.run)).toEqual([claim!.run]);
  toHold.delete('a verify 2');
  await letGo('a verify 2');
  expect(await endsWithin(5000, first.ended)).toBe('a: written');
  // Its claim's start and end are recorded, with how its run ended.
  const [ended] = await Effect.runPromise(platform.storage.claims.agentClaimsSince(0));
  expect({ run: ended!.run, outcome: ended!.outcome, hasEnded: ended!.ended !== null && ended!.ended >= ended!.started }).toEqual({ run: claim!.run, outcome: 'success', hasEnded: true });
  expect(await claimsNow()).toEqual([]);
}, 20_000);

test('2. a second run that reaches the sub-workflow with the limit at 1 goes to the back of the queue, marked, and ends: no run waits', async () => {
  toHold.add('b verify 1');
  const holder = await startTop('r2');
  expect(await until(() => holding.has('b verify 1'))).toBe(true);
  // c is the head now: its run reaches the sub-workflow, which claims none, and its task goes to the back, marked.
  const second = await startTop('r3');
  expect(await endsWithin(3000, second.ended)).toBe(`failed: ${NEEDS_AN_AGENT_STOOD_DOWN}`);
  const c = (await summaries(TOP)).find((t) => t.ref.item === 'c')!;
  expect({ status: c.status, needsAgent: c.needsAgent, tries: c.tries }).toEqual({ status: 'queued', needsAgent: 'its agent is in use', tries: 0 });
  expect(queueOrder(await summaries(TOP)).map((t) => t.ref.item)).toEqual(['a', 'c']);
  // Its sub-workflow's run ended at its first agent step, which made no call, and only the run holding the agent goes on.
  expect(records<{ step: string; outcome: string }>('SELECT step, outcome FROM step_runs WHERE workflow = ? AND subject = ?', WRITER, 'c')).toEqual([{ step: WRITE.name, outcome: 'failure' }]);
  expect(agentCalls.filter((x) => x.startsWith('c'))).toEqual([]);
  toHold.delete('b verify 1');
  await letGo('b verify 1');
  expect(await endsWithin(5000, holder.ended)).toBe('b: written');
}, 20_000);

test('3. while the claim is held the Pick above passes over marked tasks and waits; the claim ending lets it take them in queue order', async () => {
  // a is the head: its run takes the agent. b, next, is marked as its run finds none; c and b, marked, leave the next Pick nothing.
  expect(queueOrder(await summaries(TOP)).map((t) => t.ref.item)).toEqual(['a', 'c', 'b']);
  toHold.add('a write 1');
  const holder = await startTop('r4');
  expect(await until(() => holding.has('a write 1'))).toBe(true);
  expect(await endsWithin(3000, (await startTop('r5')).ended)).toBe(`failed: ${NEEDS_AN_AGENT_STOOD_DOWN}`);
  expect(await marks(TOP)).toEqual({ a: null, b: 'its agent is in use', c: 'its agent is in use' });
  const waiter = await startTop('r5b');
  expect(await until(() => records('SELECT 1 FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL AND waiting IS NOT NULL', TOP, PICK.name).length === 1)).toBe(true);
  for (let k = 0; k < 3; k += 1) { platform.wakes.wakePicksOf(TOP, 'a test'); await new Promise((r) => setTimeout(r, 30)); }
  expect(await endsWithin(300, waiter.ended)).toBe('still going');
  expect(agentCalls.filter((x) => x.startsWith('c'))).toEqual([]);
  const [said] = records<{ waiting: string }>('SELECT waiting FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL', TOP, PICK.name);
  expect(said!.waiting).toContain('it waits for a task returned to its queue, a new item, an agent claim ending');

  // The claim ends with its run: the waiting Pick takes c, its sub-workflow claims the agent, and c's mark clears.
  toHold.delete('a write 1');
  await letGo('a write 1');
  expect(await endsWithin(5000, holder.ended)).toBe('a: written');
  expect(await endsWithin(5000, waiter.ended)).toBe('c: written');
  expect(agentCalls.filter((x) => x.startsWith('c'))).toEqual(['c 1', 'c 2']);
  expect((await marks(TOP))['c']).toBeNull();
}, 20_000);

test('4. a claim ends when its run fails, so the next run can claim', async () => {
  for (const item of ['a', 'b', 'c']) failing.add(item);
  const failed = await startTop('r6');
  expect(await endsWithin(5000, failed.ended)).toContain('failed:');
  expect((await Effect.runPromise(platform.storage.claims.agentClaimsSince(0))).at(-1)).toMatchObject({ outcome: 'failure' });
  expect(await claimsNow()).toEqual([]);
  failing.clear();
  expect(await endsWithin(5000, (await startTop('r7')).ended)).toMatch(/: written$/);
}, 20_000);

test('5. while the spending limit holds no claim is given, and a run holding one ends before its next agent call, its current one finished', async () => {
  // A run holding the agent, in its first agent call.
  toHold.add('* write 1');
  const holder = await startTop('r8');
  expect(await until(() => holding.has('* write 1'))).toBe(true);
  expect((await claimsNow()).length).toBe(1);
  const item = (await summaries(TOP)).find((t) => t.status === 'in progress')!.ref.item;
  const triesBefore = (await summaries(TOP)).find((t) => t.ref.item === item)!.tries;
  week = { good: { usedPercent: 96, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  // Its call finishes; its next is not made: the run ends, its task back at the end of the queue, marked with why.
  const callsBefore = agentCalls.length;
  toHold.delete('* write 1');
  await letGo('* write 1');
  expect(await endsWithin(5000, holder.ended)).toBe(`failed: ${NEEDS_AN_AGENT_STOOD_DOWN}`);
  expect(agentCalls.length - callsBefore).toBe(1);
  const spendingWords = "the week's use is 96%, at or past the spending limit of 95%";
  const gaveBack = (await summaries(TOP)).find((t) => t.ref.item === item)!;
  // Given back as no try: its count of failed tries is what it was.
  expect({ needsAgent: gaveBack.needsAgent, tries: gaveBack.tries, last: queueOrder(await summaries(TOP)).at(-1)?.ref.item }).toEqual({ needsAgent: spendingWords, tries: triesBefore, last: item });
  expect(await claimsNow()).toEqual([]);
  // A run that reaches the sub-workflow now claims none.
  const refused = await startTop('r9');
  expect(await endsWithin(5000, refused.ended)).toBe(`failed: ${NEEDS_AN_AGENT_STOOD_DOWN}`);
  expect(Object.values(await marks(TOP)).filter((m) => m === spendingWords).length).toBeGreaterThanOrEqual(2);
  week = { good: { usedPercent: 10, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
}, 20_000);

test('6. a run claims at its first agent step, its Pick before it run with none; and a run under a run that holds a claim takes none', async () => {
  // Below the spending limit, whatever the test before left it at.
  week = { good: { usedPercent: 10, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  setLimits(SOLO, { runs: 2, agents: 1 });
  await Effect.runPromise(platform.tasks.recordListing({ workflow: SOLO, work: { lines: [{ label: 'to write', items: ['s'] }], waits: [] }, everyItem: true }));
  toHold.add('s plan');
  const solo = await start(Solo, SOLO, 'q1');
  expect(await until(() => holding.has('s plan'))).toBe(true);
  // Its Pick ran with no claim; it claimed its one agent at Plan, its first agent step, and holds it.
  expect((await claimsNow()).map((c) => ({ workflow: c.workflow, top: c.top.workflow }))).toEqual([{ workflow: SOLO, top: SOLO }]);
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(SOLO))).toBe('its agent is in use');
  // Its Writer, under it, claims nothing more: with the limit at 1 it still writes.
  toHold.delete('s plan');
  await letGo('s plan');
  expect(await endsWithin(5000, solo.ended)).toBe('s: written');
  expect(agentCalls.filter((x) => x.startsWith('s'))).toEqual(['s 1', 's 2']);
  expect((await Effect.runPromise(platform.storage.claims.agentClaimsSince(0))).filter((c) => c.top.workflow === SOLO).map((c) => c.workflow)).toEqual([SOLO]);
}, 20_000);

test('7. a sub-workflow step that keeps its agent until its run ends: the run above holds the claim through the check between rounds, and no other run takes it', async () => {
  week = { good: { usedPercent: 10, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  setLimits(ROUNDS, { runs: 3, agents: 1 });
  await Effect.runPromise(platform.tasks.recordListing({ workflow: ROUNDS, work: { lines: [{ label: 'to write', items: ['x', 'y'] }], waits: [] }, everyItem: true }));
  toHold.add('x check 1');
  const first = await start(Rounds, ROUNDS, 'k1');
  expect(await until(() => holding.has('x check 1'))).toBe(true);
  // Its first round's writer has ended, and the claim it took is held by the run above, in its check.
  expect(agentCalls.filter((x) => x.startsWith('x'))).toEqual(['x round 1']);
  const [claim] = (await claimsNow()).filter((c) => c.top.workflow === ROUNDS);
  expect(claim).toMatchObject({ run: first.id, workflow: ROUNDS, top: { run: first.id, workflow: ROUNDS }, agents: 1, ended: null });
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(ROUNDS))).toBe('its agent is in use');
  // A second run that reaches its writer in that gap finds the agent taken, and goes to the back of the queue.
  const second = await start(Rounds, ROUNDS, 'k2');
  expect(await endsWithin(3000, second.ended)).toBe(`failed: ${NEEDS_AN_AGENT_STOOD_DOWN}`);
  expect((await marks(ROUNDS))['y']).toBe('its agent is in use');
  // Its second round takes no new claim, and the one claim ends with the run above.
  toHold.delete('x check 1');
  await letGo('x check 1');
  expect(await endsWithin(5000, first.ended)).toBe('x: written');
  expect(agentCalls.filter((x) => x.startsWith('x'))).toEqual(['x round 1', 'x round 2']);
  const claims = (await Effect.runPromise(platform.storage.claims.agentClaimsSince(0))).filter((c) => c.top.workflow === ROUNDS);
  expect(claims.map((c) => ({ run: c.run, outcome: c.outcome, hasEnded: c.ended !== null }))).toEqual([{ run: first.id, outcome: 'success', hasEnded: true }]);
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(ROUNDS))).toBeNull();
}, 20_000);

// Last: the process it hands over stays handing over, so every run started after this one is suspended.
test('8. a claim holds through a handover: the run, suspended, keeps it, and it counts only while the run above it is unfinished', async () => {
  toHold.add('* write 1');
  const run = await startTop('r10');
  expect(await until(() => holding.has('* write 1'))).toBe(true);
  // The process hands its runs over: the step going finishes, and the run is suspended before its next.
  platform.wakes.releaseWaiting();
  toHold.delete('* write 1');
  await letGo('* write 1');
  expect(await until(() => records('SELECT 1 FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NOT NULL', WRITER, WRITE.name).length > 0)).toBe(true);
  await new Promise((r) => setTimeout(r, 300));
  // Suspended, it still holds Top's agent: no other run can claim it.
  expect((await claimsNow()).map((c) => c.top.run)).toEqual([run.id]);
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(TOP))).toBe('its agent is in use');
  // Its run above ends without it ever resuming (its process gone): the claim no longer counts, so it is never leaked.
  engineDb.query('UPDATE cluster_messages SET processed = 1 WHERE entity_id = ?').run(run.id);
  expect(await claimsNow()).toEqual([]);
  expect(await Effect.runPromise(platform.steps.whyNoAgentIsFree(TOP))).toBeNull();
}, 20_000);
