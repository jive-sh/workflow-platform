/**
 * WHAT A PAGE READS AT EACH REQUEST (`views/workflows-view.ts`, `queue-counts.ts`): one workflow's records alone, the runs
 * that began in a window without reading every record, each queue's newest count, and a queue counted once per change.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makePickWakes } from './pick-wakes';
import { makeQueueCounts, QUEUED_NEEDING_AN_AGENT } from './queue-counts';
import { applyStepRecordsSchema, sqliteStore, stepRecordsSchemaApplied } from './storage/sqlite-store';
import type { TaskSummary } from './tasks';
import { historyByStatus, queuesNow } from './views/workflows-view';

const scratch = path.join(import.meta.dir, '..', '.scratch', `direct-reads-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const file = path.join(scratch, 'records.db');
const db = new Database(file, { create: true });

test('a file is at this schema only once the newest change to it is there', () => {
  db.exec('CREATE TABLE step_runs (id INTEGER PRIMARY KEY, workflow TEXT NOT NULL, run TEXT NOT NULL, step TEXT NOT NULL, call INTEGER, agent INTEGER NOT NULL, started REAL NOT NULL, ended REAL, beat REAL NOT NULL, outcome TEXT, error TEXT, fresh INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, compiles INTEGER NOT NULL DEFAULT 0)');
  expect(stepRecordsSchemaApplied(db)).toBe(false);
  applyStepRecordsSchema(db);
  expect(stepRecordsSchemaApplied(db)).toBe(true);
});

// Runs of two workflows around a window that starts at 100: `old` began before it and went on into it.
const record = (r: { readonly workflow: string; readonly run: string; readonly step: string; readonly started: number; readonly outcome?: string }) =>
  db.query('INSERT INTO step_runs (workflow, run, step, agent, started, ended, beat, outcome, cpu_seconds) VALUES (?, ?, ?, 0, ?, ?, ?, ?, 1)').run(r.workflow, r.run, r.step, r.started, r.started + 1, r.started, r.outcome ?? 'success');
const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } });
const read = <A>(e: Effect.Effect<A, unknown>): A => Effect.runSync(e);

test('a window\'s runs are those whose first step began in it, and one workflow\'s reading holds only its own', () => {
  record({ workflow: 'A', run: 'old', step: 'Pick', started: 50 });
  record({ workflow: 'A', run: 'old', step: 'Work', started: 150 });
  record({ workflow: 'A', run: 'a1', step: 'Pick', started: 110 });
  record({ workflow: 'A', run: 'a1', step: 'Work', started: 120, outcome: 'failure' });
  record({ workflow: 'B', run: 'b1', step: 'Tick', started: 130 });
  const runsOf = (costs: ReadonlyArray<{ readonly workflow: string; readonly run: string }>) => costs.map((c) => `${c.workflow} ${c.run}`).sort();
  expect(runsOf(read(store.stepRecords.runCostsSince(100)))).toEqual(['A a1', 'B b1']);
  expect(runsOf(read(store.stepRecords.runCostsSince(100, 'A')))).toEqual(['A a1']);
  expect(runsOf(read(store.stepRecords.runCostsSince(0, 'A')))).toEqual(['A a1', 'A old']);
  expect(read(store.stepRecords.funnelRecordsSince(100, 'A')).records.map((r) => `${r.run} ${r.step}`)).toEqual(['a1 Pick', 'a1 Work']);
  expect(read(store.stepRecords.funnelRecordsSince(100)).records.map((r) => r.run)).toEqual(['a1', 'a1', 'b1']);
  // Every record that started in the window, whenever its run began.
  expect(read(store.stepRecords.stepRunsSince(100, 'A')).map((r) => `${r.run} ${r.step}`).sort()).toEqual(['a1 Pick', 'a1 Work', 'old Work']);
  expect(read(store.stepRecords.stepRunsSince(100)).length).toBe(4);
  expect(read(store.stepRecords.stepEdgesSince(100, 'B')).lasts.map((l) => `${l.workflow} ${l.step}`)).toEqual(['B Tick']);
  // A move made in the window counts, whenever its run began: `old` and `a1` each went from Pick to Work in it.
  expect(read(store.stepRecords.stepEdgesSince(100, 'A')).edges.filter((e) => e.from === 'Pick').map((e) => `${e.from} to ${e.to}: ${e.runs}`)).toEqual(['Pick to Work: 2']);
});

test('a queue\'s counts now are its newest recorded, and a status never counted is 0', () => {
  read(store.tasks.recordQueueCounts({ at: 10, counts: [{ workflow: 'A', bucket: 'queued', tasks: 5 }, { workflow: 'A', bucket: 'done', tasks: 1 }] }));
  read(store.tasks.recordQueueCounts({ at: 20, counts: [{ workflow: 'A', bucket: 'queued', tasks: 3 }, { workflow: 'A', bucket: 'done', tasks: 1 }] }));
  const history = read(store.tasks.queueCountsSince(15));
  // A count that did not move is not written again (done, at 20), and each bucket's last before the window comes with it.
  expect(history.map((h) => `${h.at} ${h.bucket} ${h.tasks}`).sort()).toEqual(['10 done 1', '10 queued 5', '20 queued 3']);
  expect(queuesNow(history).get('A')).toEqual({ queued: 3, 'in progress': 0, blocked: 0, done: 1 });
});

test('a queue is counted once at the start and once for every change within the wait, and only a workflow with a queue', async () => {
  const wakes = makePickWakes();
  const counted: string[] = [];
  const recorded: Array<{ readonly workflow: string; readonly bucket: string; readonly tasks: number }> = [];
  const task = (status: TaskSummary['status'], needsAgent: string | null = null) => ({ status, needsAgent }) as TaskSummary;
  const counts = makeQueueCounts({
    store: { recordQueueCounts: (r) => Effect.sync(() => { recorded.push(...r.counts); }) },
    tasks: { taskSummaries: ({ workflow }) => Effect.sync(() => { counted.push(workflow); return [task('queued', "its agents' limit is 0"), task('queued'), task('done')]; }) },
    wakes, withQueues: () => ['A'], countAfterMs: 20,
  });
  // Before it records, a change counts nothing: only the process that runs the workflows counts.
  counts.changed('A');
  await new Promise((r) => setTimeout(r, 40));
  expect(counted).toEqual([]);
  counts.record((count) => Effect.runPromise(count));
  await new Promise((r) => setTimeout(r, 40));
  expect(counted).toEqual(['A']);
  expect(recorded.filter((c) => c.tasks > 0)).toEqual([{ workflow: 'A', bucket: 'queued', tasks: 2 }, { workflow: 'A', bucket: 'done', tasks: 1 }, { workflow: 'A', bucket: QUEUED_NEEDING_AN_AGENT, tasks: 1 }]);
  wakes.wakePicksOf('A', 'a note on one of its tasks: outcome');
  wakes.wakePicksOf('A', 'one of its runs ended');
  counts.changed('A');
  wakes.wakePicksOf('No queue', 'one of its runs ended');
  await new Promise((r) => setTimeout(r, 60));
  expect(counted).toEqual(['A', 'A']);
  wakes.wakeEveryPick('every budget was set');
  await new Promise((r) => setTimeout(r, 60));
  expect(counted).toEqual(['A', 'A', 'A']);
});

test('counts recorded under the six older names are read as the four statuses, until a status has a count of its own', () => {
  const row = (at: number, bucket: string, tasks: number) => ({ at, workflow: 'A', bucket, tasks });
  const history = historyByStatus([
    row(10, 'queued', 5), row(10, 'running', 1), row(10, 'waiting', 2), row(10, 'stuck', 1), row(10, 'held', 0), row(10, 'done', 1),
    // Only the waiting count moved: blocked is waiting, stuck and held together.
    row(20, 'waiting', 4),
    // The first count under the four: each status's own count replaces what the older names added up to.
    row(30, 'in progress', 2), row(30, 'blocked', 3),
    row(40, 'queued', 4),
    // Code still running as the newer began counts once more under the older names: not read.
    row(50, 'waiting', 9), row(50, 'done', 2),
  ]);
  expect(history.map((h) => `${h.at} ${h.bucket} ${h.tasks}`)).toEqual([
    '10 queued 5', '10 in progress 1', '10 blocked 3', '10 done 1',
    '20 blocked 5',
    '30 in progress 2', '30 blocked 3',
    '40 queued 4',
    '50 done 2',
  ]);
  expect(queuesNow(history).get('A')).toEqual({ queued: 4, 'in progress': 2, blocked: 3, done: 2 });
});
