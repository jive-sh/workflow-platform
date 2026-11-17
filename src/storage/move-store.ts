/**
 * THE STEP RECORDS AND TASKS MOVE INTO THE PROJECT'S ONE DATABASE, LIVE, from the file they had of their own. Alex,
 * 2026-11-14: "the workflow platform should only have 1 [database]"; the design is `STORAGE.md`.
 *
 * Every process opens the new file. The first open copies the old file's rows across, highest ids first, so the new
 * file's next id is above every old one from its first chunk on and a row written meanwhile never takes an old row's id;
 * each chunk is a transaction of its own, so no writer waits on the copy for long, and copying again changes nothing.
 * A process still on the old code (a runner draining for up to 600 s) keeps writing the old file: `catchUpMove` copies
 * what it wrote after, with new ids, and the rows it closed after the copy. Once the old file has been quiet for
 * `QUIET_BEFORE_RENAME_SECONDS`, it is caught up once more and renamed `.moved`, never deleted.
 */
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import { applyStepRecordsSchema } from './sqlite-store';

/** Rows copied per transaction: a chunk of step records is tens of milliseconds. */
const CHUNK = 5_000;

/** How long the old file must go unwritten before it is renamed: past any old runner's 600 s handover. */
export const QUIET_BEFORE_RENAME_SECONDS = 20 * 60;

const MOVES_SCHEMA = `
CREATE TABLE IF NOT EXISTS store_moves (
  from_file      TEXT PRIMARY KEY,
  copied_at      REAL NOT NULL,
  step_runs_max  INTEGER NOT NULL,
  step_items_max INTEGER NOT NULL,
  tasks_max      INTEGER NOT NULL,
  notes_max      INTEGER NOT NULL,
  renamed_at     REAL
);`;

/** The tables moved, in the order a row's references are copied before it. */
const MOVED: ReadonlyArray<{ readonly table: string; readonly key: string | null }> = [
  { table: 'step_runs', key: 'id' },
  { table: 'step_functions', key: 'id' },
  { table: 'tasks', key: 'id' },
  { table: 'task_notes', key: 'id' },
  { table: 'input_runs', key: null },
  { table: 'cleared_but_listed', key: null },
  { table: 'undeclared_writes', key: null },
];

const columnsOf = (db: Database, table: string): ReadonlyArray<string> =>
  (db.query(`SELECT name FROM pragma_table_info(?, 'main')`).all(table) as Array<{ name: string }>).map((c) => c.name);

const oldColumns = (db: Database, table: string): ReadonlyArray<string> =>
  (db.query(`PRAGMA old.table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

/** The columns both files have, as `a, b, c`: the old file may predate a column. */
const shared = (db: Database, table: string): string => {
  const old = new Set(oldColumns(db, table));
  return columnsOf(db, table).filter((c) => old.has(c)).map((c) => `"${c}"`).join(', ');
};

const maxOf = (db: Database, schema: 'main' | 'old', table: string): number =>
  (db.query(`SELECT COALESCE(MAX(id), 0) AS n FROM ${schema}.${table}`).get() as { n: number }).n;

const withOld = <A>(db: Database, from: string, go: () => A): A => {
  db.exec(`ATTACH DATABASE '${from.replaceAll("'", "''")}' AS old`);
  try {
    return go();
  } finally {
    db.exec('DETACH DATABASE old');
  }
};

const recorded = (db: Database, from: string) =>
  db.query('SELECT copied_at, step_runs_max, step_items_max, tasks_max, notes_max, renamed_at FROM store_moves WHERE from_file = ?').get(from) as
    | { copied_at: number; step_runs_max: number; step_items_max: number; tasks_max: number; notes_max: number; renamed_at: number | null }
    | null;

/**
 * The first copy, on a writer's first open of the new file: a no-op once recorded, or with no old file. `db` has the
 * platform's tables; the caller retries a lock it meets.
 */
export const copyOldStore = (db: Database, from: string): void => {
  db.exec(MOVES_SCHEMA);
  if (!fs.existsSync(from) || recorded(db, from) !== null) return;
  withOld(db, from, () => {
    const max = { step_runs: maxOf(db, 'old', 'step_runs'), step_functions: maxOf(db, 'old', 'step_functions'), tasks: maxOf(db, 'old', 'tasks'), task_notes: maxOf(db, 'old', 'task_notes') };
    for (const { table, key } of MOVED) {
      const columns = shared(db, table);
      if (key === null) {
        db.transaction(() => db.exec(`INSERT OR IGNORE INTO main.${table} (${columns}) SELECT ${columns} FROM old.${table}`))();
        continue;
      }
      // Highest first, up to the highest when the copy began: the first chunk puts the new file's next id above every old
      // one, and a row the old code writes meanwhile is the catch-up's, with a new id.
      for (let below = max[table as keyof typeof max] + 1; ;) {
        const n = db.transaction(() => {
          const rows = db.query(`SELECT ${key} AS k FROM old.${table} WHERE ${key} < ? ORDER BY ${key} DESC LIMIT ${CHUNK}`).all(below) as Array<{ k: number }>;
          if (rows.length === 0) return { n: 0, low: below };
          const low = rows[rows.length - 1]!.k;
          db.query(`INSERT OR IGNORE INTO main.${table} (${columns}) SELECT ${columns} FROM old.${table} WHERE ${key} >= ? AND ${key} < ?`).run(low, below);
          return { n: rows.length, low };
        })();
        if (n.n === 0) break;
        below = n.low;
      }
    }
    db.query('INSERT OR IGNORE INTO store_moves (from_file, copied_at, step_runs_max, step_items_max, tasks_max, notes_max) VALUES (?, ?, ?, ?, ?, ?)')
      .run(from, Date.now() / 1000, max.step_runs, max.step_functions, max.tasks, max.task_notes);
  });
};

/** What a catch-up copied, and whether it renamed the old file. */
export interface CatchUp {
  readonly stepRuns: number;
  readonly closed: number;
  readonly tasks: number;
  readonly notes: number;
  readonly renamed: boolean;
}

/**
 * WHAT THE OLD CODE WROTE AFTER THE COPY: its new rows, with new ids and their references mapped (a step record's items,
 * a note's task), and the records it closed. Run while the old file may still be written; once it has been quiet long
 * enough, the last catch-up renames it. A no-op before the first copy and after the rename.
 */
export const catchUpMove = (db: Database, from: string, now: number): CatchUp | null => {
  db.exec(MOVES_SCHEMA);
  const was = recorded(db, from);
  if (was === null || was.renamed_at !== null || !fs.existsSync(from)) return null;
  // Quiet means no row came across for that long: the old file's times say nothing, since opening it to read changes them.
  const done = withOld(db, from, () => db.transaction(() => {
    const runColumns = shared(db, 'step_runs').split(', ').filter((c) => c !== '"id"').join(', ');
    // Records the old code opened after the copy: new ids, each old id's new one kept for its items.
    const late = db.query(`SELECT id FROM old.step_runs WHERE id > ? ORDER BY id`).all(was.step_runs_max) as Array<{ id: number }>;
    const newIds = new Map<number, number>();
    for (const r of late) {
      const inserted = db.query(`INSERT INTO main.step_runs (${runColumns}) SELECT ${runColumns} FROM old.step_runs WHERE id = ?`).run(r.id);
      newIds.set(r.id, Number(inserted.lastInsertRowid));
    }
    const itemColumns = shared(db, 'step_functions').split(', ').filter((c) => c !== '"id"' && c !== '"step_run"').join(', ');
    for (const [oldId, newId] of newIds) {
      db.query(`INSERT INTO main.step_functions (step_run, ${itemColumns}) SELECT ?, ${itemColumns} FROM old.step_functions WHERE step_run = ?`).run(newId, oldId);
    }
    // Records copied open that the old code closed after: their ends.
    const closedColumns = ['ended', 'outcome', 'error', 'reason', 'fresh', 'cache_write', 'cache_read', 'output', 'compiles', 'requests', 'model', 'subject', 'files', 'scope', 'cpu_seconds', 'child_cpu_seconds', 'own_cpu_seconds', 'peak_memory_mb', 'files_written', 'beat', 'waiting']
      .filter((c) => shared(db, 'step_runs').includes(`"${c}"`));
    const closed = db.query(
      `UPDATE main.step_runs SET (${closedColumns.join(', ')}) = (SELECT ${closedColumns.join(', ')} FROM old.step_runs o WHERE o.id = main.step_runs.id)
        WHERE ended IS NULL AND id <= ? AND id IN (SELECT id FROM old.step_runs WHERE ended IS NOT NULL AND id <= ?)`,
    ).run(was.step_runs_max, was.step_runs_max).changes;
    // Tasks by their workflow and item, and notes with their tasks mapped the same way; an outcome already moved is kept once.
    const tasks = db.query(
      `INSERT OR IGNORE INTO main.tasks (workflow, item, item_key, created_at, listed, listed_at)
        SELECT workflow, item, item_key, created_at, listed, listed_at FROM old.tasks WHERE id > ?`,
    ).run(was.tasks_max).changes;
    const noteColumns = shared(db, 'task_notes').split(', ').filter((c) => !['"id"', '"task"', '"about"'].includes(c));
    const notes = db.query(
      `INSERT OR IGNORE INTO main.task_notes (task, about, ${noteColumns.join(', ')})
        SELECT (SELECT m.id FROM main.tasks m WHERE m.workflow = t.workflow AND m.item_key = t.item_key),
               (SELECT m.id FROM main.tasks m JOIN old.tasks a ON a.workflow = m.workflow AND a.item_key = m.item_key WHERE a.id = n.about),
               ${noteColumns.map((c) => `n.${c}`).join(', ')}
          FROM old.task_notes n JOIN old.tasks t ON t.id = n.task WHERE n.id > ? ORDER BY n.id`,
    ).run(was.notes_max).changes;
    for (const table of ['input_runs', 'cleared_but_listed']) {
      const columns = shared(db, table);
      db.exec(`INSERT OR REPLACE INTO main.${table} (${columns}) SELECT ${columns} FROM old.${table}`);
    }
    const writes = shared(db, 'undeclared_writes');
    db.exec(`INSERT OR IGNORE INTO main.undeclared_writes (${writes}) SELECT ${writes} FROM old.undeclared_writes`);
    const changed = late.length + closed + tasks + notes > 0;
    const quiet = !changed && now - was.copied_at >= QUIET_BEFORE_RENAME_SECONDS;
    db.query('UPDATE store_moves SET step_runs_max = (SELECT COALESCE(MAX(id), 0) FROM old.step_runs), tasks_max = (SELECT COALESCE(MAX(id), 0) FROM old.tasks), notes_max = (SELECT COALESCE(MAX(id), 0) FROM old.task_notes), copied_at = ?, renamed_at = ? WHERE from_file = ?')
      .run(changed ? now : was.copied_at, quiet ? now : null, from);
    return { stepRuns: late.length, closed, tasks, notes, quiet };
  })());
  const quiet = done.quiet;
  if (quiet) for (const f of [from, `${from}-wal`, `${from}-shm`]) if (fs.existsSync(f)) fs.renameSync(f, `${f}.moved`);
  return { stepRuns: done.stepRuns, closed: done.closed, tasks: done.tasks, notes: done.notes, renamed: quiet };
};

/**
 * The move, as the project's job runner makes it once at its start, before any turn: the first copy, then a catch-up.
 * Every process reads and writes the old file until the copy is recorded in `file` (`sqliteStore` `movedFrom`). A
 * held lock throws, for the caller to retry; copying again changes nothing.
 */
export const moveRecordsInto = (r: { readonly file: string; readonly from: string; readonly now: number }): CatchUp | null => {
  if (!fs.existsSync(r.from) || !fs.existsSync(r.file)) return null;
  const db = new Database(r.file);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    applyStepRecordsSchema(db);
    copyOldStore(db, r.from);
    return catchUpMove(db, r.from, r.now);
  } finally {
    db.close();
  }
};

/**
 * WHETHER THE ENGINE'S OLD FILE IS FREE TO MOVE: no runner but `self` holds a shard lock there refreshed in the last
 * minute. A runner refreshes its locks every few seconds while its engine lives and releases them when it hands its work
 * over, so the old runner's engine has stopped writing once this is true.
 */
export const engineFileFree = (r: { readonly from: string; readonly self: string }): boolean => {
  if (!fs.existsSync(r.from)) return true;
  const db = new Database(r.from, { readonly: true });
  try {
    if (db.query(`SELECT 1 FROM sqlite_master WHERE name = 'cluster_locks'`).get() === null) return true;
    const held = db.query(`SELECT COUNT(*) AS n FROM cluster_locks WHERE address <> ? AND acquired_at > datetime('now', '-60 seconds')`).get(r.self) as { n: number };
    return held.n === 0;
  } finally {
    db.close();
  }
};

/** The engine's tables, every row; its locks and runners are this moment's only, and start clean. */
const ENGINE_RUNTIME_TABLES = new Set(['cluster_locks', 'cluster_runners']);

/**
 * THE ENGINE'S RECORDS MOVE INTO THE PROJECT'S ONE DATABASE, once its old file is free (\`engineFileFree\`): its tables
 * made from the old file's own definitions, every row copied by rowid in chunks, so no writer waits on the copy for long,
 * its indexes, and the move recorded; then the old file is renamed \`.moved\`, never deleted. A held lock throws, for the
 * caller to retry; copying again changes nothing. What it copied.
 */
export const moveEngineInto = (r: { readonly file: string; readonly from: string; readonly now: number }): { readonly tables: number; readonly rows: number } | null => {
  if (!fs.existsSync(r.from) || !fs.existsSync(r.file)) return null;
  const db = new Database(r.file);
  let rows = 0;
  let tables = 0;
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec(MOVES_SCHEMA);
    if (recorded(db, r.from) !== null) return null;
    withOld(db, r.from, () => {
      const objects = db.query(`SELECT type, name, sql FROM old.sqlite_master WHERE name LIKE 'cluster_%' AND sql IS NOT NULL ORDER BY type DESC`).all() as Array<{ type: string; name: string; sql: string }>;
      for (const o of objects.filter((x) => x.type === 'table')) {
        db.exec(o.sql.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?/i, 'CREATE TABLE IF NOT EXISTS '));
        tables += 1;
        if (ENGINE_RUNTIME_TABLES.has(o.name)) continue;
        // Each chunk the rows after the last rowid already copied, the ids never leaving SQLite: the engine's are snowflakes
        // (2.5e17 on 2026-11-17), sparse and past a JavaScript number's exact range. A try again after a held lock starts
        // where the last stopped.
        const copy = db.query(`INSERT OR IGNORE INTO main."${o.name}" SELECT * FROM old."${o.name}"
          WHERE (SELECT MAX(rowid) FROM main."${o.name}") IS NULL OR rowid > (SELECT MAX(rowid) FROM main."${o.name}") ORDER BY rowid LIMIT ${CHUNK}`);
        for (;;) {
          const copied = db.transaction(() => copy.run().changes)();
          if (copied === 0) break;
          rows += copied;
        }
      }
      for (const o of objects.filter((x) => x.type === 'index')) db.exec(o.sql.replace(/^CREATE (UNIQUE )?INDEX\s+(?:IF NOT EXISTS\s+)?/i, 'CREATE $1INDEX IF NOT EXISTS '));
    });
    db.query('INSERT OR IGNORE INTO store_moves (from_file, copied_at, step_runs_max, step_items_max, tasks_max, notes_max, renamed_at) VALUES (?, ?, 0, 0, 0, 0, ?)').run(r.from, r.now, r.now);
  } finally {
    db.close();
  }
  for (const f of [r.from, `${r.from}-wal`, `${r.from}-shm`]) if (fs.existsSync(f)) fs.renameSync(f, `${f}.moved`);
  return { tables, rows };
};

/** Whether a file's records moved into \`file\`: its move is recorded there. */
export const movedInto = (r: { readonly file: string; readonly from: string }): boolean => {
  if (!fs.existsSync(r.file)) return false;
  const db = new Database(r.file, { readonly: true });
  try {
    return db.query(`SELECT 1 FROM sqlite_master WHERE name = 'store_moves'`).get() !== null && db.query('SELECT 1 FROM store_moves WHERE from_file = ?').get(r.from) !== null;
  } finally {
    db.close();
  }
};
