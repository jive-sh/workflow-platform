/**
 * EACH STEP'S TIME DISTRIBUTION, FROM EVERY TASK'S DATA (`step-times.ts`):
 *
 *   1. Only the records of the version asked for are read (`step_runs.version`, through its index), and a run keeps the
 *      version it started on.
 *   2. A task's calls of a step within one run are one value, their times added up.
 *   3. A value counts once the run has left the step: a record of another step is newer, or the run has ended; and the held
 *      values gain it at the next refresh, reading only what was written since.
 */
import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makeStepTimes, taskTimes } from './step-times';
import { sqliteStore } from './storage/sqlite-store';
import type { TimedRecord } from './storage/step-records';

const scratch = path.join(import.meta.dir, '..', '.scratch', `step-times-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const store = sqliteStore({ file: () => path.join(scratch, 'records.db'), processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } }).stepRecords;
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e as Effect.Effect<A>);
const close = (id: number | null) => run(store.closeStepRun({
  id: id!, outcome: 'success', reason: null, error: null, spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, compiles: 0, requests: 0 }, subject: null,
  used: { childCpuSeconds: 0, ownCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0, compiles: 0 }, scope: 'undeclared',
}));
const open = (r: { readonly run: string; readonly step: string; readonly version: string; readonly subject?: string }) =>
  run(store.openStepRun({ workflow: 'Timed', run: r.run, step: r.step, call: null, agent: false, subject: r.subject ?? 'f1', version: r.version }));

const record = (r: Partial<TimedRecord> & Pick<TimedRecord, 'id' | 'run' | 'step' | 'started' | 'ended'>): TimedRecord =>
  ({ workflow: 'W', version: 'v', subject: 'f1', scope: 'function', ...r });

test('1. only the version asked for is read, and a run resumed under newer code keeps the version it started on', async () => {
  await close(await open({ run: 'old', step: 'Write', version: 'v1' }));
  // The same run, its next record opened by code of a newer version: it stays v1.
  await close(await open({ run: 'old', step: 'Check', version: 'v2' }));
  await close(await open({ run: 'new', step: 'Write', version: 'v2' }));
  const v1 = await run(store.versionRecords({ workflow: 'Timed', version: 'v1' }));
  const v2 = await run(store.versionRecords({ workflow: 'Timed', version: 'v2' }));
  expect({ v1: v1.records.map((r) => `${r.run} ${r.step}`), v2: v2.records.map((r) => `${r.run} ${r.step}`) }).toEqual({ v1: ['old Write', 'old Check'], v2: ['new Write'] });
  expect(await run(store.previousVersion({ workflow: 'Timed', version: 'v2' }))).toMatchObject({ version: 'v1' });
});

test("2. a task's calls of a step within one run are one value, their times added up; another task's are its own", () => {
  const times = taskTimes({
    records: [
      record({ id: 1, run: 'r', step: 'Write', started: 0, ended: 10 }),
      record({ id: 2, run: 'r', step: 'Check', started: 10, ended: 11 }),
      record({ id: 3, run: 'r', step: 'Write', started: 11, ended: 31 }),
      record({ id: 4, run: 'r', step: 'Write', started: 31, ended: 36, subject: 'f2' }),
      record({ id: 5, run: 'r', step: 'Finish', started: 36, ended: 37 }),
    ],
    parts: [], unfinished: new Set(),
  });
  expect(times.get('Write')).toEqual([5, 30]);
});

test('3. a value counts once its run has left the step, and the held values gain it at the next refresh', async () => {
  const inWrite = [record({ id: 1, run: 'r', step: 'Write', started: 0, ended: 10 })];
  expect(taskTimes({ records: inWrite, parts: [], unfinished: new Set(['r']) }).get('Write')).toBeUndefined();
  expect(taskTimes({ records: [...inWrite, record({ id: 2, run: 'r', step: 'Check', started: 10, ended: null })], parts: [], unfinished: new Set(['r']) }).get('Write')).toEqual([10]);
  expect(taskTimes({ records: inWrite, parts: [], unfinished: new Set() }).get('Write')).toEqual([10]);

  // Held in memory: a run in Write shows nothing; once its next step's record is written, the next read has its value.
  const times = makeStepTimes({
    records: store, engine: { unfinishedRuns: () => Effect.succeed([{ workflow: 'Timed', run: 'going' }]) },
    versionOf: () => ({ version: 'v3', since: 0 }), stepsOf: () => ['Write', 'Check'],
  });
  await close(await open({ run: 'going', step: 'Write', version: 'v3' }));
  const before = await run(times.timesOf('Timed'));
  await open({ run: 'going', step: 'Check', version: 'v3' });
  const after = await run(times.timesOf('Timed'));
  expect({ before: before.steps.find((s) => s.step === 'Write')?.values.length, after: after.steps.find((s) => s.step === 'Write')?.values.length }).toEqual({ before: 0, after: 1 });
  // A run of another version written since is no value of this one.
  await close(await open({ run: 'other version', step: 'Write', version: 'v9' }));
  await open({ run: 'other version', step: 'Check', version: 'v9' });
  expect((await run(times.timesOf('Timed'))).steps.find((s) => s.step === 'Write')?.values.length).toBe(1);
});
