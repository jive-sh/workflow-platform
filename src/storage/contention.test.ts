/**
 * ONE DATABASE, FOUR WRITERS AT ONCE, FOR A MINUTE (`STORAGE.md`): the engine on its lock-retrying storage
 * (`engine-storage.ts`), a step writer through the platform's store (`sqlite-store.ts`), the CPU limit's slot line
 * (`cpu-limit/limiter.ts`), and a project connection holding a write transaction while it yields, as the first project's
 * database module does: 5 ms every 100 ms, and every 10 s one of 500 ms, 14 times the longest the live database held (35 ms,
 * 2026-11-14). With 800 ms a writer arriving at its start waited 1,087 ms on a GitHub runner (2026-11-17), the hold itself
 * and not the retrying. (A writer that takes the lock again the moment it lets go starves every retrying writer, inside
 * SQLite as outside it; this test's first draft did, holding it 95% of the time, which no project connection does.) On
 * 2026-11-01 a connection waiting inside SQLite held the thread whose transaction it waited on, and every writer failed for
 * twelve minutes. Here none waits inside SQLite: every write must succeed, and none wait 1 s: each write of the step writer,
 * the slot line and the project, and each of the engine's storage calls, its tries on a held lock included. The engine's
 * whole run (a workflow of four activities) is its own round trip besides, through its message delivery and its reply polls
 * (effect/cluster's `entityReplyPollInterval`, 200 ms): it took 2,077 ms once on a GitHub runner (2026-11-17), and only a
 * stall is held against it, `ENGINE_RUN_STALL_MS`, far under the 30 s a storage call keeps trying.
 */
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Crypto, Duration, Effect, Layer, ManagedRuntime, Option, pipe, Schema, Tracer } from 'effect';
import { ClusterWorkflowEngine, RunnerAddress } from 'effect/cluster';
import { Activity, Workflow } from 'effect/workflow';
import fs from 'node:fs';
import path from 'node:path';
import { makeCpuLimiter } from '../cpu-limit/limiter';
import { lockRetryingSingleRunner } from './engine-storage';
import { sqliteStore } from './sqlite-store';

const scratch = path.join(import.meta.dir, '..', '..', '.scratch', `contention-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
const file = path.join(scratch, 'one.db');
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const RUN_FOR_MS = Number(process.env["CONTENTION_RUN_FOR_MS"] ?? 60_000);
const LONGEST_WAIT_MS = 1_000;
const ENGINE_RUN_STALL_MS = 5_000;

/** Each writer's operations: how many, how many failed, and the longest one. */
const tally = () => ({ ops: 0, failed: 0, longest: 0, firstFailure: '' });
const timed = async (t: ReturnType<typeof tally>, op: () => Promise<unknown>) => {
  const began = performance.now();
  try {
    await op();
  } catch (e) {
    t.failed += 1;
    t.firstFailure ||= e instanceof Error ? e.message : String(e);
  }
  t.ops += 1;
  t.longest = Math.max(t.longest, performance.now() - began);
};

const CryptoLive = Layer.succeed(Crypto.Crypto, Crypto.make({
  randomBytes: (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
  digest: (algorithm, data) => Effect.promise(async () => new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, new Uint8Array(data)))),
}));

const Contended = Workflow.make('Contended', { payload: { n: Schema.Number }, success: Schema.Number, idempotencyKey: ({ n }: { readonly n: number }) => String(n) });
const ContendedLive = Contended.toLayer(({ n }) => Effect.gen(function* () {
  let sum = 0;
  for (let k = 0; k < 4; k += 1) sum += yield* Activity.make({ name: `step-${k}`, success: Schema.Number, execute: Effect.succeed(n + k) });
  return sum;
}));

/**
 * WHERE THE SLOWEST ENGINE OPERATION'S TIME WENT, printed every run so a failure on a runner explains itself: the engine opens
 * a span for each run and each activity, on the client's side and the entity's, and a tracer of the test's own keeps them.
 * Each span that began inside the operation, by when it began and how long it took.
 */
const recordedSpans: Array<Tracer.NativeSpan> = [];
const RecordingTracer = Layer.succeed(Tracer.Tracer, Tracer.make({
  span: (options) => {
    const span = new Tracer.NativeSpan(options);
    recordedSpans.push(span);
    return span;
  },
}));
const breakdownOf = (window: { readonly began: number; readonly ended: number }) => {
  const ms = (nanos: bigint) => Number(nanos / 1_000_000n);
  return recordedSpans
    .filter((s) => s.status._tag === 'Ended' && ms(s.startTime) >= window.began - 5 && ms(s.startTime) <= window.ended)
    .map((s) => ({ span: s.name.replace(/\([0-9a-f]{32}\)/, ''), at: ms(s.startTime) - window.began, ms: ms((s.status as { readonly endTime: bigint }).endTime) - ms(s.startTime) }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 12);
};

const isLocked = (e: unknown) => /database is locked|SQLITE_BUSY/i.test(e instanceof Error ? e.message : String(e));

test('the engine, a step writer, the slot line and a yielding transaction share one file for a minute, none failing, no write or storage call waiting 1 s', async () => {
  new Database(file, { create: true }).exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY, at REAL)');
  const until = Date.now() + RUN_FOR_MS;
  // Each writer paced as a real one is, each pause a timer: a loop of synchronous writes never yields to the timer queue,
  // so it would starve every timer in the process, the others' retries among them, which no service does.
  const yieldFor = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // The engine: one workflow after another, four activities each.
  const engine = tally();
  let slowestEngineOp = { began: 0, ended: 0 };
  const runtime = pipe(
    ContendedLive,
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provideMerge(lockRetryingSingleRunner({ runnerAddress: Option.some(RunnerAddress.make('contention', process.pid)) })),
    Layer.provideMerge(SqliteClient.layer({ filename: file, busyTimeout: Duration.zero })),
    Layer.provideMerge(CryptoLive),
    Layer.provideMerge(RecordingTracer),
  );
  const managed = ManagedRuntime.make(runtime);
  const engineLoop = (async () => {
    for (let n = 0; Date.now() < until; n += 1) {
      const began = Date.now();
      await timed(engine, () => managed.runPromise(Contended.execute({ n })));
      if (Date.now() - began > slowestEngineOp.ended - slowestEngineOp.began) slowestEngineOp = { began, ended: Date.now() };
    }
  })();

  // A step writer, through the platform's store.
  const steps = tally();
  const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } }).stepRecords;
  const stepLoop = (async () => {
    for (let n = 0; Date.now() < until; n += 1) {
      await yieldFor(10);
      await timed(steps, () => Effect.runPromise(Effect.flatMap(
        store.openStepRun({ workflow: 'Contended', run: `r${n}`, step: 'Step', call: null, agent: false, subject: null, version: 'v1' }),
        (id) => (id === null ? Effect.void : store.closeStepRun({ id, outcome: 'success', reason: null, error: null, spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, compiles: 0, requests: 0 }, subject: null, used: { childCpuSeconds: 0, ownCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0, compiles: 0 }, scope: 'shared' })),
      )));
    }
  })();

  // The slot line: a slot taken and given back, its 250 ms looks writing the same file.
  const slots = tally();
  const limiter = makeCpuLimiter({
    name: `contention-${process.pid}`, livePool: path.join(scratch, 'not-live.db'), poolFile: () => file, defaultLimit: 2,
    env: { slotHeld: 'CONTENTION_SLOT_HELD', batch: 'CONTENTION_BATCH', stepRecord: 'CONTENTION_STEP' },
    isLight: () => false, projectRoot: scratch, kinds: { ofTheService: () => false, notProjectWork: () => true },
    sourceOf: (f) => path.basename(f), wrapperFiles: [], stopped: () => false, refusal: (label) => new Error(label),
  });
  const slotLoop = (async () => {
    while (Date.now() < until) {
      await yieldFor(50);
      await timed(slots, async () => (await limiter.takeSlot('contention')).release());
    }
  })();

  // A project connection holding a write transaction while it yields, retrying a held lock while yielding too.
  const project = tally();
  const db = new Database(file);
  db.exec('PRAGMA busy_timeout = 0');
  const projectLoop = (async () => {
    for (let n = 1; Date.now() < until; n += 1) {
      await yieldFor(100);
      const holdMs = n % 100 === 0 ? 500 : 5;
      await timed(project, async () => {
        for (;;) {
          try {
            db.exec('BEGIN IMMEDIATE');
            break;
          } catch (e) {
            if (!isLocked(e)) throw e;
            await yieldFor(20);
          }
        }
        db.query('INSERT INTO project (at) VALUES (?)').run(Date.now());
        await yieldFor(holdMs);
        db.exec('COMMIT');
      });
    }
  })();

  await Promise.all([engineLoop, stepLoop, slotLoop, projectLoop]);
  await managed.dispose();
  db.close();
  const all = { engine, steps, slots, project };
  // The engine's storage calls, each over all its tries (`engine-storage.ts`).
  const storageCalls = recordedSpans.filter((s) => /^(Message|Runner)Storage\./.test(s.name) && s.status._tag === 'Ended')
    .map((s) => ({ call: s.name, ms: Number(((s.status as { readonly endTime: bigint }).endTime - s.startTime) / 1_000_000n) }));
  const longestStorageCall = storageCalls.reduce((a, c) => (c.ms > a.ms ? c : a), { call: '(none)', ms: 0 });
  console.log(`[contention] ${JSON.stringify(Object.fromEntries(Object.entries(all).map(([k, t]) => [k, { ops: t.ops, failed: t.failed, longestMs: Math.round(t.longest), firstFailure: t.firstFailure.slice(0, 160) }])))}`);
  console.log(`[contention] the engine's storage calls: ${storageCalls.length}, the longest ${JSON.stringify(longestStorageCall)}`);
  console.log(`[contention] the slowest engine operation, ${slowestEngineOp.ended - slowestEngineOp.began} ms: ${JSON.stringify(breakdownOf(slowestEngineOp))}`);
  for (const [name, t] of Object.entries(all)) {
    expect({ name, failed: t.failed, firstFailure: t.firstFailure }).toEqual({ name, failed: 0, firstFailure: '' });
    expect(t.ops, name).toBeGreaterThan(10);
    expect(t.longest, name).toBeLessThan(name === 'engine' ? ENGINE_RUN_STALL_MS : LONGEST_WAIT_MS);
  }
  expect(storageCalls.length).toBeGreaterThan(1_000);
  expect(longestStorageCall.ms, longestStorageCall.call).toBeLessThan(LONGEST_WAIT_MS);
}, RUN_FOR_MS + 60_000);
