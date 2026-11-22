/**
 * RECORDS FROM BEFORE VERSIONS WERE KEPT COUNT AS THEIR WORKFLOW'S FIRST VERSION (`sqlite-store.ts` `fillUnversionedRecords`).
 * Alex, 2026-11-21: "i guess yeah just treat them all as the initial version or something like that."
 *
 *   1. The schema's migration gives each unversioned record its workflow's first recorded version, and records the fill.
 *   2. It is repeatable: run again it changes nothing, and a record that has a version never changes.
 *   3. A workflow with no versioned record keeps its records unversioned, until its first versioned record is written: they
 *      then take that version, the one it records next.
 *   4. A step's time distribution then counts its records from before versions with its first version's.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makeStepTimes } from '../step-times';
import { applyStepRecordsSchema, sqliteStore } from './sqlite-store';

const scratch = path.join(import.meta.dir, '..', '..', '.scratch', `version-backfill-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e as Effect.Effect<A>);

/** A records file as one from before versions: its rows written straight, each with the version given, none for none. */
const fileWith = (name: string, rows: ReadonlyArray<{ readonly workflow: string; readonly run: string; readonly version: string | null }>): string => {
  const file = path.join(scratch, name);
  const db = new Database(file, { create: true });
  applyStepRecordsSchema(db);
  const insert = db.query("INSERT INTO step_runs (workflow, run, step, agent, started, ended, beat, outcome, version) VALUES (?, ?, 'Step', 0, ?, ?, ?, 'success', ?)");
  rows.forEach((r, i) => insert.run(r.workflow, r.run, 100 + i, 101 + i, 101 + i, r.version));
  db.close();
  return file;
};
const read = <A>(file: string, sql: string): ReadonlyArray<A> => {
  const db = new Database(file, { readonly: true });
  try {
    return db.query(sql).all() as ReadonlyArray<A>;
  } finally {
    db.close();
  }
};
const migrate = (file: string) => {
  const db = new Database(file);
  applyStepRecordsSchema(db);
  db.close();
};

test('1. each unversioned record takes its workflow\'s first recorded version, and the fill is recorded', () => {
  const file = fileWith('first.db', [
    { workflow: 'W', run: 'a', version: null }, { workflow: 'W', run: 'b', version: null },
    { workflow: 'W', run: 'c', version: 'v1' }, { workflow: 'W', run: 'd', version: 'v2' },
    { workflow: 'X', run: 'e', version: null }, { workflow: 'X', run: 'f', version: 'x1' },
  ]);
  migrate(file);
  expect(read<{ run: string; version: string }>(file, 'SELECT run, version FROM step_runs ORDER BY id')).toEqual([
    { run: 'a', version: 'v1' }, { run: 'b', version: 'v1' }, { run: 'c', version: 'v1' }, { run: 'd', version: 'v2' },
    { run: 'e', version: 'x1' }, { run: 'f', version: 'x1' },
  ]);
  expect(read<{ workflow: string; version: string; records: number }>(file, 'SELECT workflow, version, records FROM version_backfills ORDER BY workflow'))
    .toEqual([{ workflow: 'W', version: 'v1', records: 2 }, { workflow: 'X', version: 'x1', records: 1 }]);
});

test('2. run again it changes nothing, and a record that has a version never changes', () => {
  const file = fileWith('again.db', [{ workflow: 'W', run: 'a', version: null }, { workflow: 'W', run: 'b', version: 'v1' }, { workflow: 'W', run: 'c', version: 'v2' }]);
  migrate(file);
  const once = read(file, 'SELECT id, version FROM step_runs ORDER BY id');
  migrate(file);
  expect(read(file, 'SELECT id, version FROM step_runs ORDER BY id')).toEqual(once);
  expect(read<{ n: number }>(file, 'SELECT COUNT(*) AS n FROM version_backfills')).toEqual([{ n: 1 }]);
});

test('3. a workflow with no versioned record takes the version it records next, once it records it', async () => {
  const file = fileWith('next.db', [{ workflow: 'New', run: 'a', version: null }, { workflow: 'New', run: 'b', version: null }]);
  migrate(file);
  expect(read<{ version: string | null }>(file, 'SELECT version FROM step_runs ORDER BY id')).toEqual([{ version: null }, { version: null }]);
  const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } }).stepRecords;
  await run(store.openStepRun({ workflow: 'New', run: 'c', step: 'Step', call: null, agent: false, subject: null, version: 'n1' }));
  expect(read<{ run: string; version: string }>(file, 'SELECT run, version FROM step_runs ORDER BY id')).toEqual([
    { run: 'a', version: 'n1' }, { run: 'b', version: 'n1' }, { run: 'c', version: 'n1' },
  ]);
});

test('4. a step\'s time distribution counts the records from before versions with its first version\'s', async () => {
  const file = fileWith('times.db', [{ workflow: 'W', run: 'a', version: null }, { workflow: 'W', run: 'b', version: null }, { workflow: 'W', run: 'c', version: 'v1' }]);
  const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } }).stepRecords;
  const times = makeStepTimes({
    records: store, engine: { unfinishedRuns: () => Effect.succeed([]) },
    versionOf: () => ({ version: 'v1', since: 0 }), stepsOf: () => ['Step'],
  });
  const got = await run(times.timesOf('W'));
  expect(got.steps).toEqual([{ step: 'Step', values: [1, 1, 1] }]);
});
