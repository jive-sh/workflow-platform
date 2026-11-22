/**
 * RETENTION (`retention.ts`), on the SQLite store:
 *
 *   1. A run's records go once every record of it ended longer ago than its steps keep them, 7 days set at the top; a run
 *      ended more recently stays whole, and so does one the engine has not finished.
 *   2. A step's own retention keeps its records longer than its siblings', and a sub-workflow step's hands down to the
 *      workflow it runs.
 *   3. Each batch record's per-item parts go with it.
 *   4. A workflow whose tasks are its runs loses those tasks with their notes; an item's task is never deleted, nor a run's
 *      task another task's note names.
 *   5. A note is still never deleted alone, and a task's delete takes its notes with SQLite's foreign keys on too.
 *   6. Records of a workflow no longer declared go after the platform's 7 days.
 *   7. Where no workflow sets it, the app's retention holds, for a workflow no longer declared too.
 *   8. Each step keeps its newest 10,000 runs however old: a stalled step whose runs are all old keeps its newest 10,000, and
 *      a busy step past 10,000 runs still loses its old ones. A workflow whose tasks are its runs keeps its newest the same way.
 *   9. A value set while the app runs wins over the code's: stored at a step, it is what that step keeps.
 */
import { Database } from 'bun:sqlite';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makeRetention, type RetentionDeclared } from './retention';
import { sqliteStore } from './storage/sqlite-store';
import type { InheritedSettings } from './settings';

const scratch = path.join(import.meta.dir, '..', '.scratch', `retention-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
// A file of its own for each test: the store keeps its connection to a file open.
let tests = 0;
let file = path.join(scratch, 'records-0.db');
const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } });
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e as Effect.Effect<A>);

const NOW = 1_800_000_000;
const DAY = 86_400;

/** A declared workflow: what it sets, its item, and its steps. */
const workflow = (name: string, r: InheritedSettings & { readonly item?: string | null; readonly steps: ReadonlyArray<{ readonly name: string; readonly workflow?: string; readonly runsOnItsOwnTrigger?: true } & InheritedSettings> }): RetentionDeclared =>
  ({ name, item: r.item ?? null, ...(r.retentionDays === undefined ? {} : { retentionDays: r.retentionDays }), steps: () => r.steps });

// Top (7 days) › Work: a list of functions; its step Check keeps 30 days; its sub-workflow step Write keeps 2 days for Write.
// Chores: a workflow of its own whose tasks are its runs, under Top.
const declared: ReadonlyArray<RetentionDeclared> = [
  workflow('Write', { steps: [{ name: 'Draft' }] }),
  workflow('Work', { item: 'function', steps: [{ name: 'Pick' }, { name: 'Write', workflow: 'Write', retentionDays: 2 }, { name: 'Check', retentionDays: 30 }] }),
  workflow('Chores', { steps: [{ name: 'Sweep' }] }),
  workflow('Top', { retentionDays: 7, steps: [{ name: 'Work', workflow: 'Work', runsOnItsOwnTrigger: true }, { name: 'Chores', workflow: 'Chores', runsOnItsOwnTrigger: true }] }),
];
let unfinished: ReadonlyArray<string> = [];
const queuesChanged: string[] = [];
// Sections 1 to 7 test the days alone: no run is kept for being one of its step's newest.
const retention = makeRetention({
  app: { keepAtLeastRuns: 0 }, stored: () => Effect.succeed([]),
  declared: () => declared, records: store.stepRecords, tasks: store.tasks,
  engine: { unfinishedRuns: () => Effect.succeed(unfinished.map((r) => ({ workflow: 'Work', run: r }))) },
  queueChanged: (w) => { queuesChanged.push(w); },
});

const db = () => new Database(file);
/** A record of `step` in `run`, ended `daysAgo` before now (none: still open), with an item part where asked. */
const record = async (r: { readonly workflow: string; readonly run: string; readonly step: string; readonly daysAgo: number | null; readonly part?: string }) => {
  const id = (await run(store.stepRecords.openStepRun({ workflow: r.workflow, run: r.run, step: r.step, call: null, agent: false, subject: 'f1', version: 'v1' })))!;
  if (r.part !== undefined) await run(store.stepRecords.openStepItem({ stepRun: id, subject: r.part }));
  const d = db();
  const ended = r.daysAgo === null ? null : NOW - r.daysAgo * DAY;
  d.query('UPDATE step_runs SET started = ?, ended = ?, outcome = ? WHERE id = ?').run((ended ?? NOW) - 60, ended, ended === null ? null : 'success', id);
  d.query('UPDATE step_functions SET started = ?, ended = ? WHERE step_run = ?').run((ended ?? NOW) - 30, ended, id);
  d.close();
  return id;
};
const left = (sql: string, ...params: ReadonlyArray<string>): ReadonlyArray<string> => {
  const d = db();
  try {
    return (d.query(sql).all(...params) as ReadonlyArray<{ k: string }>).map((x) => x.k);
  } finally {
    d.close();
  }
};
const recordsLeft = () => left(`SELECT run || ' ' || step AS k FROM step_runs ORDER BY id`);

beforeEach(() => {
  tests += 1;
  file = path.join(scratch, `records-${tests}.db`);
  unfinished = [];
  queuesChanged.length = 0;
});

test('1. a run goes once all of it ended over 7 days ago; one ended since, or unfinished, stays whole', async () => {
  await record({ workflow: 'Work', run: 'old', step: 'Pick', daysAgo: 9 });
  await record({ workflow: 'Work', run: 'recent', step: 'Pick', daysAgo: 9 });
  await record({ workflow: 'Work', run: 'recent', step: 'Pick', daysAgo: 6 });
  await record({ workflow: 'Work', run: 'going', step: 'Pick', daysAgo: 9 });
  await record({ workflow: 'Work', run: 'open', step: 'Pick', daysAgo: 9 });
  await record({ workflow: 'Work', run: 'open', step: 'Pick', daysAgo: null });
  unfinished = ['going'];
  const pass = await run(retention.prune(NOW));
  expect(recordsLeft()).toEqual(['recent Pick', 'recent Pick', 'going Pick', 'open Pick', 'open Pick']);
  expect(pass.records).toBe(1);
});

test('2. a step keeps its own retention, and a sub-workflow step hands its own down', async () => {
  await record({ workflow: 'Work', run: 'r', step: 'Pick', daysAgo: 10 });
  await record({ workflow: 'Work', run: 'r', step: 'Check', daysAgo: 10 });
  await record({ workflow: 'Work', run: 'r', step: 'Write', daysAgo: 10 });
  // Write's own run, ended 3 days ago: past the 2 days its step in Work hands down, well inside the top's 7.
  await record({ workflow: 'Write', run: 'w', step: 'Draft', daysAgo: 3 });
  await record({ workflow: 'Write', run: 'w2', step: 'Draft', daysAgo: 1 });
  await run(retention.prune(NOW));
  expect(recordsLeft()).toEqual(['r Check', 'w2 Draft']);
});

test('3. a batch record\'s per-item parts go with it', async () => {
  await record({ workflow: 'Work', run: 'b', step: 'Pick', daysAgo: 8, part: 'f2' });
  await record({ workflow: 'Work', run: 'c', step: 'Pick', daysAgo: 1, part: 'f3' });
  const pass = await run(retention.prune(NOW));
  expect(left('SELECT subject AS k FROM step_functions')).toEqual(['f3']);
  expect({ records: pass.records, parts: pass.parts }).toEqual({ records: 1, parts: 1 });
});

test('4. the tasks that were runs go with their notes; an item\'s task stays, and so does a run\'s task another task names', async () => {
  const by = { workflow: 'Chores', run: null, step: null };
  await run(store.tasks.append([
    { task: { workflow: 'Chores', item: 'run-old' }, by, kind: 'outcome', why: 'succeeded', finished: true },
    { task: { workflow: 'Chores', item: 'run-new' }, by, kind: 'outcome', why: 'succeeded', finished: true },
    { task: { workflow: 'Chores', item: 'run-named' }, by, kind: 'outcome', why: 'succeeded', finished: true },
    { task: { workflow: 'Work', item: 'f1' }, by: { workflow: 'Work', run: null, step: null }, kind: 'outcome', why: 'done', finished: true },
    { task: { workflow: 'Work', item: 'f9' }, by: { workflow: 'Work', run: null, step: null }, kind: 'queued', why: 'waits on a run of Chores', about: { workflow: 'Chores', item: 'run-named' } },
  ]));
  const d = db();
  d.exec(`UPDATE tasks SET created_at = ${NOW - 20 * DAY}`);
  // The trigger keeps notes from being changed; their times are set as the rows were written, so old ones are written anew.
  d.exec('DROP TRIGGER task_notes_append_only_update');
  d.query(`UPDATE task_notes SET at = ? WHERE task IN (SELECT id FROM tasks WHERE item <> 'run-new')`).run(NOW - 9 * DAY);
  d.query(`UPDATE task_notes SET at = ? WHERE task IN (SELECT id FROM tasks WHERE item = 'run-new')`).run(NOW - 2 * DAY);
  d.close();
  const pass = await run(retention.prune(NOW));
  expect(left('SELECT workflow || \' \' || item AS k FROM tasks ORDER BY id')).toEqual(['Chores run-new', 'Chores run-named', 'Work f1', 'Work f9']);
  expect(left(`SELECT t.item AS k FROM task_notes n JOIN tasks t ON t.id = n.task ORDER BY n.id`)).toEqual(['run-new', 'run-named', 'f1', 'f9']);
  expect({ runTasks: pass.runTasks, runTaskNotes: pass.runTaskNotes, queuesChanged }).toEqual({ runTasks: 1, runTaskNotes: 1, queuesChanged: ['Chores'] });
});

test('5. a note is never deleted alone, and a task\'s delete takes its notes with foreign keys on', async () => {
  await run(store.tasks.append([{ task: { workflow: 'Chores', item: 'run-1' }, by: { workflow: 'Chores', run: null, step: null }, kind: 'outcome', why: 'succeeded', finished: true }]));
  const d = db();
  try {
    expect(() => d.exec('DELETE FROM task_notes')).toThrow('task notes are append-only');
    d.exec('PRAGMA foreign_keys = ON');
    d.exec("DELETE FROM tasks WHERE item = 'run-1'");
    expect((d.query('SELECT COUNT(*) AS n FROM task_notes').get() as { n: number }).n).toBe(0);
  } finally {
    d.close();
  }
});

test('6. a workflow no longer declared keeps its records the platform\'s 7 days', async () => {
  await record({ workflow: 'Retired', run: 'x', step: 'Old', daysAgo: 8 });
  await record({ workflow: 'Retired', run: 'y', step: 'Old', daysAgo: 6 });
  await run(retention.prune(NOW));
  expect(recordsLeft()).toEqual(['y Old']);
});

test('7. where no workflow sets it, the app\'s retention holds, for a workflow no longer declared too', async () => {
  // Nothing at the top: the app's 3 days are what Work's Pick and a retired workflow keep; Check still keeps its own 30.
  const untopped = declared.map((d) => (d.name === 'Top' ? workflow('Top', { steps: d.steps() }) : d));
  const appKeeps3 = makeRetention({
    app: { retentionDays: 3, keepAtLeastRuns: 0 }, stored: () => Effect.succeed([]), declared: () => untopped, records: store.stepRecords, tasks: store.tasks,
    engine: { unfinishedRuns: () => Effect.succeed([]) }, queueChanged: () => undefined,
  });
  await record({ workflow: 'Work', run: 'four', step: 'Pick', daysAgo: 4 });
  await record({ workflow: 'Work', run: 'two', step: 'Pick', daysAgo: 2 });
  await record({ workflow: 'Work', run: 'checked', step: 'Check', daysAgo: 4 });
  await record({ workflow: 'Retired', run: 'gone', step: 'Old', daysAgo: 4 });
  await run(appKeeps3.prune(NOW));
  expect(recordsLeft()).toEqual(['two Pick', 'checked Check']);
});

/** `runs` ended runs of one step, `daysAgo` before now, each newer than the one before, written at once. */
const manyRuns = async (r: { readonly workflow: string; readonly step: string; readonly prefix: string; readonly runs: number; readonly daysAgo: number }) => {
  // The store makes its tables at its first write; this one closes no record.
  await run(store.stepRecords.closeStepRunsLeftOpen(0));
  const d = db();
  try {
    const insert = d.query('INSERT INTO step_runs (workflow, run, step, agent, started, ended, beat, outcome) VALUES (?, ?, ?, 0, ?, ?, ?, ?)');
    d.transaction(() => {
      for (let i = 0; i < r.runs; i += 1) {
        const ended = NOW - r.daysAgo * DAY + i;
        insert.run(r.workflow, `${r.prefix}${i}`, r.step, ended - 60, ended, ended, 'success');
      }
    })();
  } finally {
    d.close();
  }
};
const countLeft = (sql: string, ...params: ReadonlyArray<string>): number => {
  const d = db();
  try {
    return (d.query(sql).get(...params) as { n: number }).n;
  } finally {
    d.close();
  }
};

describe('8. each step keeps its newest 10,000 runs however old', () => {
  // The platform's defaults: 7 days, and each step's newest 10,000 runs.
  const retention = makeRetention({ app: {}, stored: () => Effect.succeed([]), declared: () => declared, records: store.stepRecords, tasks: store.tasks, engine: { unfinishedRuns: () => Effect.succeed([]) }, queueChanged: () => undefined });
  test('a stalled step whose runs are all old keeps its newest 10,000', async () => {
    await manyRuns({ workflow: 'Work', step: 'Pick', prefix: 'stalled-', runs: 10_005, daysAgo: 30 });
    const pass = await run(retention.prune(NOW));
    expect(pass.records).toBe(5);
    expect(countLeft("SELECT COUNT(*) AS n FROM step_runs WHERE run IN ('stalled-0', 'stalled-4')")).toBe(0);
    expect(countLeft("SELECT COUNT(*) AS n FROM step_runs WHERE run IN ('stalled-5', 'stalled-10004')")).toBe(2);
  });
  test('a busy step past 10,000 runs still loses its old ones', async () => {
    await manyRuns({ workflow: 'Work', step: 'Pick', prefix: 'old-', runs: 20, daysAgo: 9 });
    await manyRuns({ workflow: 'Work', step: 'Pick', prefix: 'recent-', runs: 10_000, daysAgo: 1 });
    const pass = await run(retention.prune(NOW));
    expect({ records: pass.records, old: countLeft("SELECT COUNT(*) AS n FROM step_runs WHERE run LIKE 'old-%'"), recent: countLeft("SELECT COUNT(*) AS n FROM step_runs WHERE run LIKE 'recent-%'") })
      .toEqual({ records: 20, old: 0, recent: 10_000 });
  });
  test('the floor is per step: a step with few runs keeps them all, while its busy sibling loses its old ones', async () => {
    await manyRuns({ workflow: 'Work', step: 'Pick', prefix: 'pick-', runs: 10_003, daysAgo: 20 });
    await record({ workflow: 'Work', run: 'checked', step: 'Check', daysAgo: 40 });
    await run(retention.prune(NOW));
    expect({ pick: countLeft("SELECT COUNT(*) AS n FROM step_runs WHERE step = 'Pick'"), check: countLeft("SELECT COUNT(*) AS n FROM step_runs WHERE step = 'Check'") }).toEqual({ pick: 10_000, check: 1 });
  });
  test('a workflow whose tasks are its runs keeps its newest 10,000 tasks however old', async () => {
    const by = { workflow: 'Chores', run: null, step: null };
    await run(store.tasks.append(Array.from({ length: 10_002 }, (_, i) => ({ task: { workflow: 'Chores', item: `chore-${i}` }, by, kind: 'outcome' as const, why: 'succeeded', finished: true }))));
    const d = db();
    d.exec('DROP TRIGGER task_notes_append_only_update');
    d.query("UPDATE tasks SET created_at = ? + CAST(substr(item, 7) AS INTEGER) WHERE workflow = 'Chores'").run(NOW - 30 * DAY);
    d.query("UPDATE task_notes SET at = ? WHERE task IN (SELECT id FROM tasks WHERE workflow = 'Chores')").run(NOW - 30 * DAY);
    d.close();
    const pass = await run(retention.prune(NOW));
    expect({ runTasks: pass.runTasks, left: countLeft("SELECT COUNT(*) AS n FROM tasks WHERE workflow = 'Chores'"), oldestGone: countLeft("SELECT COUNT(*) AS n FROM tasks WHERE item IN ('chore-0', 'chore-1')") })
      .toEqual({ runTasks: 2, left: 10_000, oldestGone: 0 });
  });
});

test('9. a value set while the app runs wins over the code\'s: stored at a step, it is what that step keeps', async () => {
  // Check keeps 30 days in code; stored, 1 day and 0 runs at least.
  const storedForCheck = makeRetention({
    app: {}, declared: () => declared, records: store.stepRecords, tasks: store.tasks, engine: { unfinishedRuns: () => Effect.succeed([]) }, queueChanged: () => undefined,
    stored: () => Effect.succeed([
      { level: { kind: 'step', workflow: 'Work', step: 'Check' }, name: 'retentionDays', value: 1, changedAt: NOW },
      { level: { kind: 'step', workflow: 'Work', step: 'Check' }, name: 'keepAtLeastRuns', value: 0, changedAt: NOW },
    ]),
  });
  await record({ workflow: 'Work', run: 'checked two days ago', step: 'Check', daysAgo: 2 });
  await record({ workflow: 'Work', run: 'picked two days ago', step: 'Pick', daysAgo: 2 });
  await run(storedForCheck.prune(NOW));
  expect(recordsLeft()).toEqual(['picked two days ago Pick']);
});
