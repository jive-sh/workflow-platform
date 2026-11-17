/**
 * ONE DATABASE, FOUR WRITERS AT ONCE, FOR A MINUTE (`STORAGE.md`): the engine on its lock-retrying storage
 * (`engine-storage.ts`), a step writer through the platform's store (`sqlite-store.ts`), the CPU limit's slot line
 * (`cpu-limit/limiter.ts`), and a project connection holding a write transaction while it yields, as the first project's
 * database module does: 5 ms every 100 ms, and every 10 s one of 500 ms, 14 times the longest the live database held (35 ms,
 * 2026-11-14). With 800 ms a writer arriving at its start waited 1,087 ms on a GitHub runner (2026-11-17), the hold itself
 * and not the retrying. (A writer that takes the lock again the moment it lets go starves every retrying writer, inside
 * SQLite as outside it; this test's first draft did, holding it 95% of the time, which no project connection does.) On
 * 2026-11-01 a connection waiting inside SQLite held the thread whose transaction it waited on, and every writer failed for
 * twelve minutes. Here none waits inside SQLite: every write must succeed, and none wait 1 s.
 */
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Crypto, Duration, Effect, Layer, ManagedRuntime, Option, pipe, Schema } from 'effect';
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

const RUN_FOR_MS = 60_000;
const LONGEST_WAIT_MS = 1_000;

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

const isLocked = (e: unknown) => /database is locked|SQLITE_BUSY/i.test(e instanceof Error ? e.message : String(e));

test('the engine, a step writer, the slot line and a yielding transaction share one file for a minute, none failing or waiting 1 s', async () => {
  new Database(file, { create: true }).exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY, at REAL)');
  const until = Date.now() + RUN_FOR_MS;
  // Each writer paced as a real one is, each pause a timer: a loop of synchronous writes never yields to the timer queue,
  // so it would starve every timer in the process, the others' retries among them, which no service does.
  const yieldFor = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // The engine: one workflow after another, four activities each.
  const engine = tally();
  const runtime = pipe(
    ContendedLive,
    Layer.provideMerge(ClusterWorkflowEngine.layer),
    Layer.provideMerge(lockRetryingSingleRunner({ runnerAddress: Option.some(RunnerAddress.make('contention', process.pid)) })),
    Layer.provideMerge(SqliteClient.layer({ filename: file, busyTimeout: Duration.zero })),
    Layer.provideMerge(CryptoLive),
  );
  const managed = ManagedRuntime.make(runtime);
  const engineLoop = (async () => {
    for (let n = 0; Date.now() < until; n += 1) await timed(engine, () => managed.runPromise(Contended.execute({ n })));
  })();

  // A step writer, through the platform's store.
  const steps = tally();
  const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } }).stepRecords;
  const stepLoop = (async () => {
    for (let n = 0; Date.now() < until; n += 1) {
      await yieldFor(10);
      await timed(steps, () => Effect.runPromise(Effect.flatMap(
        store.openStepRun({ workflow: 'Contended', run: `r${n}`, step: 'Step', call: null, agent: false, subject: null }),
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
  console.log(`[contention] ${JSON.stringify(Object.fromEntries(Object.entries(all).map(([k, t]) => [k, { ops: t.ops, failed: t.failed, longestMs: Math.round(t.longest), firstFailure: t.firstFailure.slice(0, 160) }])))}`);
  for (const [name, t] of Object.entries(all)) {
    expect({ name, failed: t.failed, firstFailure: t.firstFailure }).toEqual({ name, failed: 0, firstFailure: '' });
    expect(t.ops, name).toBeGreaterThan(10);
    expect(t.longest, name).toBeLessThan(LONGEST_WAIT_MS);
  }
}, RUN_FOR_MS + 60_000);
