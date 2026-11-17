/**
 * THE MOVE OF THE STEP RECORDS INTO THE PROJECT'S ONE DATABASE (`move-store.ts`): every row copied with its id, what the
 * old code wrote after the copy caught up with new ids, nothing copied twice, and the old file renamed only once quiet.
 */
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catchUpMove, moveRecordsInto, QUIET_BEFORE_RENAME_SECONDS } from './move-store';
import { applyStepRecordsSchema } from './sqlite-store';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'move-store-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const stepRun = (db: Database, r: { readonly id?: number; readonly run: string; readonly ended: number | null }) =>
  Number(db.query('INSERT INTO step_runs (id, workflow, run, step, agent, started, ended, beat, outcome) VALUES (?, ?, ?, ?, 0, 1, ?, 1, ?)')
    .run(r.id ?? null, 'W', r.run, 'Step', r.ended, r.ended === null ? null : 'success').lastInsertRowid);

test('every row moves with its id; the old code\'s later rows and ends catch up; the old file is renamed once quiet', () => {
  const from = path.join(dir, 'step-runs.db');
  const into = path.join(dir, 'project.db');
  const old = new Database(from, { create: true });
  applyStepRecordsSchema(old);
  old.transaction(() => { for (let i = 1; i <= 12_000; i += 1) stepRun(old, { id: i, run: `r${i}`, ended: i === 12_000 ? null : 2 }); })();
  old.query('INSERT INTO step_functions (step_run, subject, started) VALUES (?, ?, ?)').run(11_999, '0x1', 1);
  old.query(`INSERT INTO tasks (id, workflow, item, item_key, created_at) VALUES (1, 'W', '0xA', '0xa', 1)`).run();
  old.query(`INSERT INTO task_notes (task, at, kind, by_run, why) VALUES (1, 1, 'outcome', 'r1', 'done')`).run();
  new Database(into, { create: true }).close();

  expect(moveRecordsInto({ file: into, from, now: 100 })).toMatchObject({ stepRuns: 0, renamed: false });
  const db = new Database(into);
  expect((db.query('SELECT COUNT(*) AS n, MAX(id) AS top FROM step_runs').get() as { n: number; top: number })).toEqual({ n: 12_000, top: 12_000 });
  expect((db.query('SELECT step_run FROM step_functions').get() as { step_run: number }).step_run).toBe(11_999);
  // Written after the copy: the new code's in the new file, above every old id; the old code's in the old file.
  expect(stepRun(db, { run: 'new', ended: 3 })).toBe(12_001);
  const late = stepRun(old, { run: 'late', ended: 4 });
  expect(late).toBe(12_001);
  old.query('INSERT INTO step_functions (step_run, subject, started) VALUES (?, ?, ?)').run(late, '0x2', 4);
  old.query('UPDATE step_runs SET ended = 5, outcome = ? WHERE id = 12000').run('failure');
  old.query(`INSERT INTO task_notes (task, at, kind, by_run, why) VALUES (1, 5, 'outcome', 'late', 'parked')`).run();
  old.close();

  expect(catchUpMove(db, from, 200)).toEqual({ stepRuns: 1, closed: 1, tasks: 0, notes: 1, renamed: false });
  expect(db.query(`SELECT run FROM step_runs WHERE run IN ('new', 'late') ORDER BY id`).all()).toEqual([{ run: 'new' }, { run: 'late' }]);
  const lateNow = (db.query(`SELECT id FROM step_runs WHERE run = 'late'`).get() as { id: number }).id;
  expect(db.query('SELECT subject FROM step_functions WHERE step_run = ?').all(lateNow)).toEqual([{ subject: '0x2' }]);
  expect(db.query('SELECT outcome FROM step_runs WHERE id = 12000').get()).toEqual({ outcome: 'failure' });
  expect(db.query('SELECT why FROM task_notes ORDER BY id').all()).toEqual([{ why: 'done' }, { why: 'parked' }]);
  // Again, nothing new: nothing copied twice.
  expect(catchUpMove(db, from, 300)).toEqual({ stepRuns: 0, closed: 0, tasks: 0, notes: 0, renamed: false });
  // Quiet long enough: caught up once more and renamed, never deleted.
  expect(catchUpMove(db, from, Date.now() / 1000 + QUIET_BEFORE_RENAME_SECONDS + 1)).toMatchObject({ renamed: true });
  expect(fs.existsSync(from)).toBe(false);
  expect(fs.existsSync(`${from}.moved`)).toBe(true);
  expect(catchUpMove(db, from, 400)).toBeNull();
  db.close();
});
