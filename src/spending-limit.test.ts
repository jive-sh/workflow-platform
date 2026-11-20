/**
 * THE SPENDING LIMIT: while the newest good reading of the week is at or past it, every agent step waits before its agent
 * call, its record saying why, and goes on by itself once a reading is below it. A failed, old or unreadable reading never
 * lifts it, and a project that reads no week has none.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Deferred, Effect, Fiber, Layer, Logger, ManagedRuntime, pipe, Schema } from 'effect';
import { WorkflowEngine } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { heldSteps, heldStepsWords, spendingStaleWords, spendingVerdictWords } from './dashboard/spending-words';
import { createWorkflowPlatform, RUN_ENDS, RUN_STARTS, sqliteStorage, type WeekUsage, type WeekUsageNow } from './index';
import { DEFAULT_SPENDING_LIMIT_PERCENT, isSpendingLimitWait, judgeSpending, spendingWait } from './spending-limit';
import { SET_SPENDING_LIMIT_SQL } from './storage/budgets';
import { StorageError } from './storage/storage-error';
import { runsNow } from './views/runs-now';

const NOW = 1_000_000;
const STALE_AFTER = 750;
const reading = (usedPercent: number, readAt: number = NOW - 60) => ({ usedPercent, readAt, resetsAt: NOW + 86_400 });

test.each([
  { name: 'no reading yet', limit: null, usage: { good: null, failedSince: null }, limitPercent: DEFAULT_SPENDING_LIMIT_PERCENT, holds: false, stale: false },
  { name: '94.96% under the default', limit: null, usage: { good: reading(94.96), failedSince: null }, limitPercent: 95, holds: false, stale: false },
  { name: '95% at the default', limit: null, usage: { good: reading(95), failedSince: null }, limitPercent: 95, holds: true, stale: false },
  { name: '81% past a limit set at 80', limit: { weekPercent: 80, changedAt: 5 }, usage: { good: reading(81), failedSince: null }, limitPercent: 80, holds: true, stale: false },
  { name: 'an hour-old reading past it', limit: null, usage: { good: reading(96, NOW - 3600), failedSince: null }, limitPercent: 95, holds: true, stale: true },
  { name: 'a failed read after one past it', limit: null, usage: { good: reading(96), failedSince: { at: NOW - 5, error: '401 Unauthorized' } }, limitPercent: 95, holds: true, stale: true },
  { name: 'a failed read after one below it', limit: null, usage: { good: reading(50), failedSince: { at: NOW - 5, error: '401 Unauthorized' } }, limitPercent: 95, holds: false, stale: true },
  { name: 'a failed read and no good one ever', limit: null, usage: { good: null, failedSince: { at: NOW - 5, error: '401 Unauthorized' } }, limitPercent: 95, holds: false, stale: false },
])('the limit judges the newest good reading: $name', ({ limit, usage, limitPercent, holds, stale }) => {
  const judged = judgeSpending({ limit, usage, staleAfterSeconds: STALE_AFTER, now: NOW });
  expect({ limitPercent: judged.limitPercent, holds: judged.holds, stale: judged.stale, setAt: judged.setAt }).toEqual({ limitPercent, holds, stale, setAt: limit === null ? null : limit.changedAt });
});

test('a step held by it says so in words, and the page counts it and names its step', () => {
  const why = spendingWait({ usedPercent: 96.48, limitPercent: 95 });
  expect(why).toBe("waits: the week's use is 96.4%, at or past the spending limit of 95%");
  expect(isSpendingLimitWait(why)).toBe(true);
  expect(isSpendingLimitWait("waits for an agent: its agents' limit is 0")).toBe(false);
  const now = runsNow({
    phases: ['main'], undefinedPhase: 'main',
    declared: [{ name: 'Decompile', phase: 'main', steps: () => [{ name: 'Write C', runs: 'agentic' }] }],
    unfinished: [{ workflow: 'Decompile', run: 'a' }, { workflow: 'Decompile', run: 'b' }, { workflow: 'Decompile', run: 'c' }],
    newest: [
      { run: 'a', step: 'Write C', agent: 1, started: 1, ended: null, waiting: why },
      { run: 'b', step: 'Write C', agent: 1, started: 1, ended: null, waiting: why },
      { run: 'c', step: 'Write C', agent: 1, started: 1, ended: null, waiting: "waits for an agent: 1 of its 1 in use" },
    ],
  });
  expect(now[0]!.workflows[0]!.steps[0]!.heldBySpendingLimit).toBe(2);
  expect(now[0]!.onAgents).toBe(0);
  const held = heldSteps(now);
  expect(heldStepsWords({ holds: true }, held)).toBe('Waiting on it: Decompile, step Write C (2 runs).');
  expect(heldStepsWords({ holds: true }, [])).toBe('No agent step has reached it yet.');
  expect(heldStepsWords({ holds: false }, [])).toBe(null);
});

test('the page says a stale reading keeps the last good verdict, and why it is stale', () => {
  const failed = judgeSpending({ limit: null, usage: { good: reading(96), failedSince: { at: NOW - 5, error: '401 Unauthorized' } }, staleAfterSeconds: STALE_AFTER, now: NOW });
  expect(spendingVerdictWords(failed, NOW)).toStartWith("Holding every agent step: the week's use is 96%, read ");
  expect(spendingStaleWords(failed, NOW)).toContain("(401 Unauthorized). The limit keeps the last good reading's verdict until a read succeeds.");
  const old = judgeSpending({ limit: null, usage: { good: reading(40, NOW - 3600), failedSince: null }, staleAfterSeconds: STALE_AFTER, now: NOW });
  expect(spendingVerdictWords(old, NOW)).toStartWith("Holds nothing: the week's use is 40%, read ");
  expect(spendingStaleWords(old, NOW)).toBe("The reading is stale: none came since. The limit keeps that reading's verdict until a new one.");
  const current = judgeSpending({ limit: null, usage: { good: reading(40), failedSince: null }, staleAfterSeconds: STALE_AFTER, now: NOW });
  expect(spendingStaleWords(current, NOW)).toBe(null);
});

// Real platforms, their limits in a file of their own.
const scratch = path.join(import.meta.dir, '..', '.scratch', `spending-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const budgetsFile = path.join(scratch, 'budgets.db');
const budgetsDb = new Database(budgetsFile, { create: true });
budgetsDb.exec('CREATE TABLE workflow_budgets (workflow TEXT PRIMARY KEY, budget INTEGER NOT NULL, runs INTEGER, changed_at REAL NOT NULL)');
budgetsDb.exec('CREATE TABLE spending_limit (id INTEGER PRIMARY KEY CHECK (id = 1), week_percent INTEGER NOT NULL CHECK (week_percent BETWEEN 0 AND 100), changed_at REAL NOT NULL)');
const engineDb = new Database(path.join(scratch, 'engine.db'), { create: true });
engineDb.exec('CREATE TABLE cluster_messages (request_id INTEGER, entity_type TEXT, entity_id TEXT, tag TEXT, processed INTEGER NOT NULL DEFAULT 0); CREATE TABLE cluster_replies (request_id INTEGER);');
const processes = { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true };

/** What the project reads of its week now, as each test sets it; a reason in `unreadable` fails the read. */
let week: WeekUsageNow = { good: null, failedSince: null };
let unreadable: string | null = null;
const weekUsage: WeekUsage = {
  now: () => (unreadable === null ? Effect.succeed(week) : Effect.fail(new StorageError({ operation: 'week usage: now', reason: unreadable }))),
  staleAfterSeconds: STALE_AFTER,
};

/** A platform with one workflow of a code step and an agent step, whose agent call waits for `release`. */
const platformWith = (r: { readonly name: string; readonly weekUsage: WeekUsage | null }) => {
  const platform = createWorkflowPlatform<'main', never>({
    project: {
      sourceRoot: scratch, tree: { root: scratch, snapshots: path.join(scratch, 'snapshots'), notTree: [] },
      texts: { write: () => '', read: () => '' },
      runLightNow: () => ({ code: 0, stdout: '', stdoutBytes: new Uint8Array(), stderr: '' }),
      processes, stepRecordVariable: 'TEST_STEP_RECORD', isTransientFailure: () => false, cpu: { limit: () => 1, newestUse: () => null },
      ...(r.weekUsage === null ? {} : { weekUsage: r.weekUsage }),
    },
    storage: sqliteStorage({ stepRecordsFile: () => path.join(scratch, 'records.db'), engineFile: () => path.join(scratch, 'engine.db'), budgetsFile: () => budgetsFile, processes }),
  });
  const { defineStep, defineWorkflow } = platform.steps;
  const agentBegun: string[] = [];
  const release = Effect.runSync(Deferred.make<void>());
  const CODE = defineStep({ name: 'Code', runs: 'deterministic', shared: true, description: 'Code before the agent.', at: import.meta.path, success: Schema.Number });
  const AGENT = defineStep({ name: 'Agent', runs: 'agentic', shared: true, description: 'An agent call.', at: import.meta.path, success: Schema.Number });
  const Flow = defineWorkflow({
    phase: 'main', item: null, at: import.meta.path, description: 'Test.', steps: () => [CODE, AGENT],
    graph: () => [{ from: RUN_STARTS, to: CODE.name, when: 'each run' }, { from: CODE.name, to: AGENT.name, when: 'always' }, { from: AGENT.name, to: RUN_ENDS, when: 'always' }],
  })(r.name, { payload: { run: Schema.String }, idempotencyKey: ({ run }) => run, success: Schema.Number, error: Schema.String });
  const live = Flow.toLayer(({ run }) => Effect.gen(function* () {
    yield* CODE.run(Effect.succeed(1));
    yield* AGENT.run(Effect.gen(function* () {
      agentBegun.push(run);
      yield* Deferred.await(release);
      return 1;
    }));
    return 1;
  }));
  const runtime = ManagedRuntime.make(pipe(live as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>, Layer.provideMerge(WorkflowEngine.layerMemory)));
  afterAll(() => runtime.dispose());
  /** What its open agent-step records wait on. */
  const waiting = () => {
    const db = new Database(path.join(scratch, 'records.db'), { readonly: true });
    try {
      return (db.query('SELECT waiting FROM step_runs WHERE workflow = ? AND step = ? AND ended IS NULL').all(r.name, AGENT.name) as ReadonlyArray<{ waiting: string | null }>).map((x) => x.waiting);
    } finally {
      db.close();
    }
  };
  return { platform, agentBegun, release, start: (run: string) => runtime.runFork(Flow.execute({ run })), waiting };
};
const settle = () => new Promise((r) => setTimeout(r, 50));
const view = (platform: ReturnType<typeof platformWith>['platform']) => Effect.runPromise(platform.view({ now: Date.now() / 1000, phases: ['main'], top: { name: 'Test', description: 'Test.' } }));

/** Sets the limit as the project's route does, its log captured. */
const setByTheRoute = async (platform: ReturnType<typeof platformWith>['platform'], weekPercent: unknown, from: string) => {
  const logged: string[] = [];
  const capture = Logger.make((o) => { logged.push(String(o.message)); });
  const written: Array<{ readonly sql: string; readonly params: ReadonlyArray<number> }> = [];
  const result = await Effect.runPromise(pipe(
    platform.spending.set({ weekPercent, from, write: (statement) => Effect.sync(() => { written.push(statement); budgetsDb.query(statement.sql).run(...statement.params); }) }),
    Effect.provide(Logger.layer([capture])),
  ));
  return { result, logged, written };
};

const held = platformWith({ name: 'Spending test', weekUsage });

test('the route sets the limit, says in the log where the change came from, and refuses what is not a whole percent', async () => {
  for (const asked of [101, -1, 12.5, '90', null]) {
    const refused = await setByTheRoute(held.platform, asked, '203.0.113.7');
    expect(refused.result).toEqual({ ok: false, error: 'weekPercent must be a whole number from 0 to 100' });
    expect(refused.written).toEqual([]);
    expect(refused.logged).toEqual([]);
  }
  expect((await view(held.platform)).spending).toMatchObject({ limitPercent: DEFAULT_SPENDING_LIMIT_PERCENT, setAt: null });
  const set = await setByTheRoute(held.platform, 90, '203.0.113.7');
  expect(set.result).toEqual({ ok: true, weekPercent: 90 });
  expect(set.written.map((w) => w.sql)).toEqual([SET_SPENDING_LIMIT_SQL]);
  expect(set.logged).toEqual(['[spending limit] 90%, from 203.0.113.7']);
  expect((await view(held.platform)).spending).toMatchObject({ limitPercent: 90, holds: false, reading: null });
});

test('at or past the limit an agent step waits before its agent call, a stale, failed or unreadable reading keeps it waiting, and a reading below lets it go', async () => {
  week = { good: { usedPercent: 92, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  await Effect.runPromise(held.platform.spending.readingTaken());
  const run = held.start('held-1');
  await settle();
  expect(held.agentBegun).toEqual([]);
  expect(held.waiting()).toEqual(["waits: the week's use is 92%, at or past the spending limit of 90%"]);
  expect((await view(held.platform)).spending).toMatchObject({ holds: true, stale: false });

  // The read fails, and the reading it rests on grows old: it still holds.
  week = { good: { usedPercent: 92, readAt: Date.now() / 1000 - 3600, resetsAt: null }, failedSince: { at: Date.now() / 1000, error: '401 Unauthorized' } };
  await Effect.runPromise(held.platform.spending.readingTaken());
  held.platform.wakes.wakeEveryPick('a test');
  await settle();
  expect(held.agentBegun).toEqual([]);
  expect((await view(held.platform)).spending).toMatchObject({ holds: true, stale: true });

  // The week cannot be read at all: it holds, and says so.
  unreadable = 'database is locked';
  held.platform.wakes.wakeEveryPick('a test');
  await settle();
  expect(held.agentBegun).toEqual([]);
  expect(held.waiting()).toEqual(["waits: the week's use could not be read (database is locked), so the spending limit holds every agent step"]);

  // A reading below the limit is the event: the step takes its agent with no other wake.
  unreadable = null;
  week = { good: { usedPercent: 3, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  await Effect.runPromise(held.platform.spending.readingTaken());
  await settle();
  expect(held.agentBegun).toEqual(['held-1']);
  expect(held.waiting()).toEqual([null]);
  await Effect.runPromise(Deferred.succeed(held.release, undefined));
  await Effect.runPromise(Fiber.await(run));
}, 20_000);

test('a limit raised past the reading lets a waiting step go at once', async () => {
  week = { good: { usedPercent: 92, readAt: Date.now() / 1000, resetsAt: null }, failedSince: null };
  await Effect.runPromise(held.platform.spending.readingTaken());
  const begun = held.agentBegun.length;
  const run = held.start('held-2');
  await settle();
  expect(held.agentBegun.length).toBe(begun);
  await setByTheRoute(held.platform, 93, 'this machine');
  await settle();
  expect(held.agentBegun.length).toBe(begun + 1);
  await Effect.runPromise(Fiber.await(run));
}, 20_000);

test('a project that reads no week has no spending limit: its agent steps run at a limit of 0', async () => {
  budgetsDb.query(SET_SPENDING_LIMIT_SQL).run(0, Date.now() / 1000);
  const free = platformWith({ name: 'No week test', weekUsage: null });
  expect((await view(free.platform)).spending).toBe(null);
  const run = free.start('free-1');
  await settle();
  expect(free.agentBegun).toEqual(['free-1']);
  await Effect.runPromise(Deferred.succeed(free.release, undefined));
  await Effect.runPromise(Fiber.await(run));
}, 20_000);
