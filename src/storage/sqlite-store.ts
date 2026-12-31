/**
 * THE STEP RECORDS AND TASKS IN ONE SQLITE FILE: the store `StepRecords` and `TaskStore` describe, as the first project
 * keeps them. A file of its own, so a step's record never waits on a write lock of the project's database or the engine's.
 *
 * `file` is read on every call: none means nothing is written or read, so a test that names no file touches no live one.
 */
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import type { ProcessIdentity } from '../project';
import {
  stepErrorKept, type FunnelStepRecord, type ItemCost, type ItemHistoryRow, type LastStepNow, type NewestStepRecord, type RunCost, type RunOutcomeRow, type StepEdgeTaken,
  type StepFileCount, type RecordsSelection, type StepRecords, type StepRunRow, type TimedPart, type TimedRecord, type UndeclaredWrites, type WorkStep, AGENT_LIVE_SECONDS,
} from './step-records';
import { OUTSIDE_FAILURE_PATTERNS } from '../outside-failure';
import { AGENT_STEP_RAN, AGENT_TAKEN, LISTED_AGAIN, MOVED_TO_FRONT, NEEDS_AN_AGENT, STATUS_KINDS, STOOD_DOWN_OUTCOME, TRIES_START_AGAIN_KINDS, UNBLOCKED_INPUTS_CHANGED, type Listed, type NewNote, type QueueCount, type TaskNote, type TaskRef, type TaskState, type TaskStore } from './task-store';
import type { InputRecords, InputRun } from './input-records';
import type { AgentClaim, AgentClaims } from './agent-claims';
import { storeCall, storeCalls } from './storage-error';

const STEP_RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS step_runs (
  id          INTEGER PRIMARY KEY,
  workflow    TEXT NOT NULL,
  run         TEXT NOT NULL,
  step        TEXT NOT NULL,
  call        INTEGER,
  agent       INTEGER NOT NULL,
  started     REAL NOT NULL,
  ended       REAL,
  beat        REAL NOT NULL,
  outcome     TEXT,
  error       TEXT,
  fresh       INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  cache_read  INTEGER NOT NULL DEFAULT 0,
  output      INTEGER NOT NULL DEFAULT 0,
  compiles    INTEGER NOT NULL DEFAULT 0,
  subject     TEXT,
  requests    INTEGER NOT NULL DEFAULT 0,
  model       TEXT
);
CREATE TABLE IF NOT EXISTS cleared_but_listed (
  workflow TEXT NOT NULL,
  run      TEXT NOT NULL,
  item     TEXT NOT NULL,
  said     TEXT NOT NULL,
  at       REAL NOT NULL,
  PRIMARY KEY (workflow, run, item)
);
CREATE INDEX IF NOT EXISTS step_runs_by_start ON step_runs (started);
CREATE INDEX IF NOT EXISTS step_runs_open ON step_runs (beat) WHERE ended IS NULL AND agent = 1;
CREATE INDEX IF NOT EXISTS step_runs_by_run ON step_runs (run, id);
CREATE INDEX IF NOT EXISTS step_runs_by_workflow ON step_runs (workflow, started);`;

/**
 * TASKS AND THEIR NOTES (`tasks.ts`): one row per task, a workflow and its item, and its notes, which nothing updates or
 * deletes. `listed` is where its workflow's list last put it; null off the list.
 */
const TASKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id         INTEGER PRIMARY KEY,
  workflow   TEXT NOT NULL,
  item       TEXT NOT NULL,
  item_key   TEXT NOT NULL,
  created_at REAL NOT NULL,
  listed     TEXT,
  listed_at  REAL,
  UNIQUE (workflow, item_key)
);
CREATE INDEX IF NOT EXISTS tasks_by_item ON tasks (workflow, item);
CREATE TABLE IF NOT EXISTS task_notes (
  id          INTEGER PRIMARY KEY,
  task        INTEGER NOT NULL REFERENCES tasks (id),
  at          REAL NOT NULL,
  kind        TEXT NOT NULL,
  by_workflow TEXT,
  by_run      TEXT,
  by_step     TEXT,
  why         TEXT NOT NULL,
  about       INTEGER REFERENCES tasks (id),
  about_sha   TEXT,
  finished    INTEGER,
  before_sha  TEXT,
  after_sha   TEXT,
  flags       TEXT,
  diff        TEXT
);
CREATE INDEX IF NOT EXISTS task_notes_by_task ON task_notes (task, id);
CREATE INDEX IF NOT EXISTS task_notes_by_kind ON task_notes (kind, at);
CREATE INDEX IF NOT EXISTS task_notes_by_about ON task_notes (about) WHERE about IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_notes_one_outcome_per_run ON task_notes (task, by_run) WHERE kind = 'outcome';
CREATE TRIGGER IF NOT EXISTS task_notes_append_only_update BEFORE UPDATE ON task_notes BEGIN SELECT RAISE(ABORT, 'task notes are append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_notes_go_only_with_their_task BEFORE DELETE ON task_notes
  WHEN EXISTS (SELECT 1 FROM tasks t WHERE t.id = OLD.task) BEGIN SELECT RAISE(ABORT, 'task notes are append-only'); END;
CREATE TRIGGER IF NOT EXISTS tasks_take_their_notes AFTER DELETE ON tasks BEGIN DELETE FROM task_notes WHERE task = OLD.id; END;`;

/**
 * A NOTE IS DELETED ONLY WITH ITS TASK, which only retention deletes (`TaskStore.deleteRunTasksEndedBefore`): the notes
 * stay append-only while their task is there. The guard this replaces refused every delete.
 */
const NOTES_GUARD_REPLACED = 'task_notes_append_only_delete';

/**
 * WHICH VERSION A RECORD FROM BEFORE VERSIONS WERE KEPT COUNTS AS (Alex, 2026-11-21: "just treat them all as the initial
 * version"): its workflow's first recorded version, the version of its earliest record that has one. Each fill is
 * recorded here: the workflow, the version given, how many records took it, and when. A workflow with no versioned record
 * yet keeps its records unversioned until its first is written, and they take that one (`openStepRun`).
 */
const VERSION_BACKFILLS_SCHEMA = `
CREATE TABLE IF NOT EXISTS version_backfills (
  workflow TEXT NOT NULL,
  version  TEXT NOT NULL,
  records  INTEGER NOT NULL,
  at       REAL NOT NULL,
  PRIMARY KEY (workflow, at)
);`;

/**
 * GIVES EVERY UNVERSIONED RECORD ITS WORKFLOW'S FIRST RECORDED VERSION, `workflow`'s alone where it is named, and records
 * each fill (`version_backfills`). Repeatable: a record that has a version is never changed. Returns the records filled.
 */
export const fillUnversionedRecords = (db: Database, workflow?: string): number => {
  const unversioned = (workflow === undefined
    ? db.query('SELECT DISTINCT workflow FROM step_runs WHERE version IS NULL').all()
    : db.query('SELECT workflow FROM step_runs WHERE workflow = ? AND version IS NULL LIMIT 1').all(workflow)) as ReadonlyArray<{ workflow: string }>;
  const firstVersion = db.query('SELECT version FROM step_runs WHERE workflow = ? AND version IS NOT NULL ORDER BY id LIMIT 1');
  const fill = db.query('UPDATE step_runs SET version = ? WHERE workflow = ? AND version IS NULL');
  const record = db.query('INSERT OR REPLACE INTO version_backfills (workflow, version, records, at) VALUES (?, ?, ?, ?)');
  return unversioned.reduce((filled, { workflow: w }) => {
    const first = firstVersion.get(w) as { version: string } | null;
    if (first === null) return filled;
    return filled + db.transaction(() => {
      const n = fill.run(first.version, w).changes;
      if (n > 0) record.run(w, first.version, n, Date.now() / 1000);
      return n;
    })();
  }, 0);
};

/** Every run's outcome on its item, as the step records and the page read it: the outcome notes of every task. */
const RUN_OUTCOMES_VIEW = `
CREATE VIEW IF NOT EXISTS run_outcomes AS
  SELECT t.workflow AS workflow, n.by_run AS run, t.item AS subject, n.why AS outcome, n.finished AS finished, n.at AS at
    FROM task_notes n JOIN tasks t ON t.id = n.task WHERE n.kind = 'outcome'`;

/** One item's part of a batch step: its own time and CPU, under the step's one record. Its table keeps the first project's word. */
const STEP_ITEMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS step_functions (
  id             INTEGER PRIMARY KEY,
  step_run       INTEGER NOT NULL,
  subject        TEXT NOT NULL,
  started        REAL NOT NULL,
  ended          REAL,
  outcome        TEXT,
  cpu_seconds    REAL,
  peak_memory_mb REAL,
  compiles       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS step_functions_by_subject ON step_functions (subject);
CREATE INDEX IF NOT EXISTS step_functions_by_step ON step_functions (step_run);`;

/** Every step's records with an item, and each item's part of a batch step: one row per item worked on. A step with parts is its parts, so nothing counts twice. */
const FUNCTION_COSTS_VIEW = `
CREATE VIEW IF NOT EXISTS function_costs AS
  SELECT s.workflow AS workflow, s.run AS run, s.step AS step, s.started AS started, s.subject AS subject, s.fresh + s.cache_write + s.cache_read AS tokens, s.output AS output,
         COALESCE(s.ended - s.started, 0) AS seconds, s.compiles AS compiles, COALESCE(s.cpu_seconds, 0) AS cpu_seconds, COALESCE(s.peak_memory_mb, 0) AS peak_memory_mb
    FROM step_runs s WHERE s.subject IS NOT NULL AND COALESCE(s.scope, '') != 'functions'
  UNION ALL
  SELECT s.workflow, s.run, s.step, f.started, f.subject, 0, 0, COALESCE(f.ended - f.started, 0), f.compiles, COALESCE(f.cpu_seconds, 0), COALESCE(f.peak_memory_mb, 0)
    FROM step_functions f JOIN step_runs s ON s.id = f.step_run`;

/**
 * WRITES NO STEP DECLARED, by folder and hour: a step's file count is only what was written under the paths it declared,
 * since the system says what changed and never who changed it.
 */
const UNDECLARED_WRITES_SCHEMA = `
CREATE TABLE IF NOT EXISTS undeclared_writes (
  hour   REAL NOT NULL,
  folder TEXT NOT NULL,
  files  INTEGER NOT NULL,
  PRIMARY KEY (hour, folder)
);`;

/** What each run a trigger started ran on, and how it ended (`input-records.ts`). */
const INPUT_RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS input_runs (
  run      TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  inputs   TEXT NOT NULL,
  at       REAL NOT NULL,
  outcome  TEXT NOT NULL,
  result   TEXT
);
CREATE INDEX IF NOT EXISTS input_runs_by_workflow ON input_runs (workflow, at);`;

/**
 * EACH QUEUE'S COUNTS OVER TIME: a row where a workflow's tasks in one bucket changed, so a dashboard draws its history.
 * Written when a queue may have changed (`queue-counts.ts`), only where a count moved.
 */
const QUEUE_COUNTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS queue_counts (
  at       REAL NOT NULL,
  workflow TEXT NOT NULL,
  bucket   TEXT NOT NULL,
  tasks    INTEGER NOT NULL,
  PRIMARY KEY (workflow, bucket, at)
);
CREATE INDEX IF NOT EXISTS queue_counts_by_at ON queue_counts (at);`;

/**
 * EACH RUN'S CLAIM ON ITS TOP WORKFLOW'S AGENTS (`agent-claims.ts`): taken as the run starts, ended as it ends. `top_run`
 * and `top_workflow` are the run at the top of its run, whose agents' limit it counts against.
 */
const AGENT_CLAIMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_claims (
  id           INTEGER PRIMARY KEY,
  run          TEXT NOT NULL,
  workflow     TEXT NOT NULL,
  top_run      TEXT NOT NULL,
  top_workflow TEXT NOT NULL,
  agents       INTEGER NOT NULL,
  started      REAL NOT NULL,
  ended        REAL,
  outcome      TEXT
);
CREATE INDEX IF NOT EXISTS agent_claims_open ON agent_claims (top_workflow) WHERE ended IS NULL;
CREATE INDEX IF NOT EXISTS agent_claims_by_run ON agent_claims (run);
CREATE INDEX IF NOT EXISTS agent_claims_by_start ON agent_claims (started);`;

/** A claim's row as `agent_claims` holds it. */
interface ClaimRow {
  readonly run: string; readonly workflow: string; readonly top_run: string; readonly top_workflow: string;
  readonly agents: number; readonly started: number; readonly ended: number | null; readonly outcome: string | null;
}
const CLAIM_COLUMNS = 'run, workflow, top_run, top_workflow, agents, started, ended, outcome';
const claimOf = (r: ClaimRow): AgentClaim => ({ run: r.run, workflow: r.workflow, top: { run: r.top_run, workflow: r.top_workflow }, agents: r.agents, started: r.started, ended: r.ended, outcome: r.outcome });

/**
 * Whether a records file has the schema this code reads: every table and index the newest change to it added. A project
 * that applies the schema only when it must (a write takes the lock) asks this first.
 */
export const stepRecordsSchemaApplied = (db: Database): boolean => {
  const newest = ['step_runs', 'queue_counts', 'agent_claims_by_start', 'step_runs_by_workflow', 'step_runs_by_child', 'step_runs_by_version', 'version_backfills', 'task_notes_go_only_with_their_task', 'tasks_take_their_notes'];
  const present = new Set((db.query('SELECT name FROM sqlite_master').all() as Array<{ name: string }>).map((r) => r.name));
  return newest.every((name) => present.has(name));
};

/** Brings a records file up to the schema this code reads, as a writer or a first reader finds it. */
export const applyStepRecordsSchema = (db: Database): void => {
  db.exec(STEP_RUNS_SCHEMA);
  // The file's first hours had none of these columns.
  const columns = (db.query('PRAGMA table_info(step_runs)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!columns.includes('subject')) db.exec('ALTER TABLE step_runs ADD COLUMN subject TEXT');
  if (!columns.includes('model')) db.exec('ALTER TABLE step_runs ADD COLUMN model TEXT');
  if (!columns.includes('files')) db.exec('ALTER TABLE step_runs ADD COLUMN files TEXT');
  if (!columns.includes('requests')) db.exec('ALTER TABLE step_runs ADD COLUMN requests INTEGER NOT NULL DEFAULT 0');
  // What it used (`step-meter.ts`): none on a record from before these were measured, or one still running.
  if (!columns.includes('cpu_seconds')) db.exec('ALTER TABLE step_runs ADD COLUMN cpu_seconds REAL');
  if (!columns.includes('child_cpu_seconds')) db.exec('ALTER TABLE step_runs ADD COLUMN child_cpu_seconds REAL NOT NULL DEFAULT 0');
  if (!columns.includes('peak_memory_mb')) db.exec('ALTER TABLE step_runs ADD COLUMN peak_memory_mb REAL');
  if (!columns.includes('files_written')) db.exec('ALTER TABLE step_runs ADD COLUMN files_written INTEGER');
  // What it worked on (`StepScope`), as 'function' where one item.
  if (!columns.includes('scope')) db.exec('ALTER TABLE step_runs ADD COLUMN scope TEXT');
  // What an open step waits on that is not its agent.
  if (!columns.includes('waiting')) db.exec('ALTER TABLE step_runs ADD COLUMN waiting TEXT');
  // The process that opened it, so one it left open is closed once it is gone (`closeStepRunsLeftOpen`).
  if (!columns.includes('owner_pid')) db.exec('ALTER TABLE step_runs ADD COLUMN owner_pid INTEGER');
  if (!columns.includes('owner_started_at')) db.exec('ALTER TABLE step_runs ADD COLUMN owner_started_at REAL');
  // Why it ended as it did, in a line (`steps.ts` `reasonOf`): what the platform counts outcomes by.
  if (!columns.includes('reason')) db.exec('ALTER TABLE step_runs ADD COLUMN reason TEXT');
  // The run a sub-workflow step started (`steps.ts` `defineSubWorkflow`): what ties that run to the run above it.
  if (!columns.includes('child_run')) db.exec('ALTER TABLE step_runs ADD COLUMN child_run TEXT');
  // The version of its workflow its run started on (`steps.ts` `versionOf`): what each step's time distribution is read by.
  if (!columns.includes('version')) db.exec('ALTER TABLE step_runs ADD COLUMN version TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS step_runs_by_version ON step_runs (workflow, version, step)');
  db.exec('CREATE INDEX IF NOT EXISTS step_runs_by_child ON step_runs (child_run) WHERE child_run IS NOT NULL');
  db.exec(STEP_ITEMS_SCHEMA);
  db.exec(UNDECLARED_WRITES_SCHEMA);
  db.exec(INPUT_RUNS_SCHEMA);
  if (db.query(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(NOTES_GUARD_REPLACED) !== null) db.exec(`DROP TRIGGER ${NOTES_GUARD_REPLACED}`);
  db.exec(TASKS_SCHEMA);
  // New input another workflow or step gave a task, stored by hash (`tasks.ts` `giveNewInput`).
  const noteColumns = (db.query('PRAGMA table_info(task_notes)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!noteColumns.includes('input_sha')) db.exec('ALTER TABLE task_notes ADD COLUMN input_sha TEXT');
  // On an outcome, the fingerprint of the task's inputs as its run left them (`tasks.ts` `TaskInputs`).
  if (!noteColumns.includes('inputs')) db.exec('ALTER TABLE task_notes ADD COLUMN inputs TEXT');
  db.exec(QUEUE_COUNTS_SCHEMA);
  db.exec(AGENT_CLAIMS_SCHEMA);
  db.exec(RUN_OUTCOMES_VIEW);
  // After the columns it reads.
  db.exec(FUNCTION_COSTS_VIEW);
  db.exec('CREATE INDEX IF NOT EXISTS step_runs_by_subject ON step_runs (subject)');
  db.exec(VERSION_BACKFILLS_SCHEMA);
  fillUnversionedRecords(db);
};

const isoTime = (seconds: number): string => new Date(seconds * 1000).toISOString();

/**
 * CLOSES EVERY STEP RECORD LEFT OPEN BY A PROCESS THAT HAS ENDED: a step whose process stopped mid-step (a restart, the
 * machine slept or was switched off) never reaches its close, and its record stayed open with no end, outcome or cause.
 * Each is closed `interrupted`, ending at its last heartbeat, with a cause naming the process and that time. A record owned
 * by a live process is left alone. A record from before owners were kept is closed only if it was opened before the
 * service process now running started, since every runner exits with its service. Returns how many it closed.
 */
export const closeStepRunsOfEndedProcesses = (
  db: Database,
  r: { readonly self: ProcessIdentity; readonly serviceStartedAt: number; readonly isAlive: (owner: ProcessIdentity) => boolean },
  now: number = Date.now() / 1000,
): number => {
  const open = db.query(
    `SELECT id, agent, beat, started, owner_pid, owner_started_at FROM step_runs
      WHERE ended IS NULL AND NOT (owner_pid IS ? AND owner_started_at IS ?)`,
  ).all(r.self.pid, r.self.startedAt) as ReadonlyArray<{ id: number; agent: number; beat: number; started: number; owner_pid: number | null; owner_started_at: number | null }>;
  const lastSign = (row: { agent: number; beat: number }) =>
    row.agent === 1
      ? `its last heartbeat was at ${isoTime(row.beat)}`
      : `it beats only when it starts, so its last heartbeat was its start at ${isoTime(row.beat)}`;
  // Each owner asked about once, and before the write lock is taken: `ps` runs once per process, not per record.
  const alive = new Map<string, boolean>();
  const isAliveOnce = (owner: ProcessIdentity): boolean => {
    const key = `${owner.pid}@${owner.startedAt}`;
    const known = alive.get(key);
    if (known !== undefined) return known;
    const answer = r.isAlive(owner);
    alive.set(key, answer);
    return answer;
  };
  const closing = open.flatMap((row) => {
    const owner = row.owner_pid === null || row.owner_started_at === null ? null : { pid: row.owner_pid, startedAt: row.owner_started_at };
    const cause = owner === null
      ? row.started < r.serviceStartedAt
        ? `the service stopped while this step ran: it was opened before the service process now running started (${isoTime(r.serviceStartedAt)}), so the process that ran it has ended, and ${lastSign(row)}`
        : null
      : isAliveOnce(owner)
        ? null
        : `the service stopped while this step ran: process ${owner.pid}, started ${isoTime(owner.startedAt)}, has ended, and ${lastSign(row)}`;
    return cause === null ? [] : [{ id: row.id, ended: Math.max(row.beat, row.started), cause: `${cause}; closed by job runner ${r.self.pid} at ${isoTime(now)}` }];
  });
  const closeOne = db.query(`UPDATE step_runs SET ended = ?1, outcome = 'interrupted', error = ?2 WHERE id = ?3 AND ended IS NULL`);
  const closeParts = db.query(`UPDATE step_functions SET ended = ?1, outcome = 'interrupted' WHERE step_run = ?2 AND ended IS NULL`);
  return db.transaction(() =>
    closing.reduce((closed, c) => {
      closeParts.run(c.ended, c.id);
      return closed + closeOne.run(c.ended, c.cause, c.id).changes;
    }, 0))();
};

const keyOf = (item: string) => item.toLowerCase();

/** Rows retention deletes a transaction, so no writer waits on it for long. */
const RETENTION_CHUNK = 5_000;

/** A records selection (`RecordsSelection`) as SQL over `step_runs` aliased `s`, its parameters numbered from `first` on. Pure. */
const selectionSql = (select: RecordsSelection, first: number): { readonly where: string; readonly params: ReadonlyArray<string> } =>
  'step' in select ? { where: `s.workflow = ?${first} AND s.step = ?${first + 1}`, params: [select.workflow, select.step] }
    : 'stepsOtherThan' in select ? { where: `s.workflow = ?${first} AND s.step NOT IN (SELECT value FROM json_each(?${first + 1}))`, params: [select.workflow, JSON.stringify(select.stepsOtherThan)] }
      : { where: `s.workflow NOT IN (SELECT value FROM json_each(?${first}))`, params: [JSON.stringify(select.workflowsOtherThan)] };

/** Deletes, a chunk a transaction, the rows whose ids `next` gives until it gives fewer than a chunk; `remove` deletes one chunk's and counts it. */
const inChunks = <C extends Record<string, number>>(db: Database, r: { readonly next: () => ReadonlyArray<number>; readonly remove: (ids: string) => C; readonly none: C }): C => {
  let total = r.none;
  for (;;) {
    const ids = r.next();
    if (ids.length === 0) return total;
    const gone = db.transaction(() => r.remove(JSON.stringify(ids)))();
    total = Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v + (gone[k] ?? 0)])) as C;
    if (ids.length < RETENTION_CHUNK) return total;
  }
};

interface NoteRow {
  readonly id: number; readonly task_id: number; readonly at: number; readonly kind: string; readonly why: string;
  readonly workflow: string; readonly item: string;
  readonly by_workflow: string | null; readonly by_run: string | null; readonly by_step: string | null;
  readonly about_workflow: string | null; readonly about_item: string | null; readonly about_sha: string | null;
  readonly finished: number | null; readonly input_sha: string | null; readonly inputs: string | null; readonly before_sha: string | null; readonly after_sha: string | null; readonly flags: string | null; readonly diff: string | null;
}

const NOTE_SELECT = `SELECT n.id, n.task AS task_id, n.at, n.kind, n.why, t.workflow, t.item, n.by_workflow, n.by_run, n.by_step, a.workflow AS about_workflow, a.item AS about_item,
       n.about_sha, n.finished, n.input_sha, n.inputs, n.before_sha, n.after_sha, n.flags, n.diff
  FROM task_notes n JOIN tasks t ON t.id = n.task LEFT JOIN tasks a ON a.id = n.about`;

const noteOf = (r: NoteRow): TaskNote => ({
  id: r.id, task: { workflow: r.workflow, item: r.item }, at: r.at, kind: r.kind, why: r.why,
  by: { workflow: r.by_workflow, run: r.by_run, step: r.by_step },
  about: r.about_workflow === null || r.about_item === null ? null : { workflow: r.about_workflow, item: r.about_item },
  aboutSha: r.about_sha, finished: r.finished === null ? null : r.finished === 1, inputSha: r.input_sha, inputs: r.inputs,
  change: r.before_sha === null || r.after_sha === null ? null : { beforeSha: r.before_sha, afterSha: r.after_sha, flags: r.flags ?? '', diff: r.diff ?? '' },
});

/** What a step's time distribution reads of a record (`TimedRecord`). */
const TIMED_COLUMNS = 'id, workflow, version, run, step, subject, started, ended, scope';
/** Ids in lists short enough for one statement's parameters. */
const chunked = (ids: ReadonlyArray<number>): ReadonlyArray<ReadonlyArray<number>> =>
  Array.from({ length: Math.ceil(ids.length / 500) }, (_, i) => ids.slice(i * 500, i * 500 + 500));
/** The parts of each batch record among `records` (`step_functions`), through their index by record. */
const partsOf = (db: Database, records: ReadonlyArray<TimedRecord>): ReadonlyArray<TimedPart> =>
  chunked(records.filter((r) => r.scope === 'functions').map((r) => r.id)).flatMap((ids) =>
    db.query(`SELECT step_run AS stepRun, subject, started, ended FROM step_functions WHERE step_run IN (${ids.map(() => '?').join(', ')})`).all(...ids) as ReadonlyArray<TimedPart>);

const quoted = (kinds: ReadonlyArray<string>): string => kinds.map((k) => `'${k.replace(/'/g, "''")}'`).join(', ');
/** A note a task's status is read from (`task-store.ts` `STATUS_KINDS`): an outcome of a run that did not stand down, or one of the kinds. */
const IS_STATUS_NOTE = `((n.kind = 'outcome' AND n.why <> '${STOOD_DOWN_OUTCOME}') OR n.kind IN (${quoted(Object.keys(STATUS_KINDS))}))`;
/** An outcome `o` of a run an outside service failed (`outside-failure.ts`): no try. */
const IS_OUTSIDE_FAILURE = `(${OUTSIDE_FAILURE_PATTERNS.map((p) => `o.why LIKE '${p.replace(/'/g, "''")}'`).join(' OR ')})`;
/** A note after which a task's failed tries are counted again: its final check passing, or a return to its queue. */
const STARTS_TRIES_AGAIN = `((n.kind = 'outcome' AND n.finished = 1) OR n.kind IN (${quoted(TRIES_START_AGAIN_KINDS)}))`;
/**
 * A note `c` that clears task `t`'s `needs an agent` mark (`task-store.ts` `TaskState.needsAgent`): something new from outside
 * its workflow (a return to its queue, a move to the front, any note by a person or by another workflow), a run on it
 * that took an agent (an agent step that ran on it, on notes written before 2026-11-22), or its final check passing.
 */
const CLEARS_NEEDS_AN_AGENT = `(c.kind IN (${quoted([...TRIES_START_AGAIN_KINDS, MOVED_TO_FRONT, AGENT_TAKEN, AGENT_STEP_RAN])}) OR (c.kind = 'outcome' AND c.finished = 1)
  OR c.by_workflow IS NULL OR c.by_workflow <> t.workflow)`;

/**
 * A status note `n` that put its task in its queue (`TaskState.entered`): any but a block and a lapsed block's return, so
 * a task whose block for nothing new lapsed keeps the place it held before it.
 */
const ENTERS_THE_QUEUE = `(${IS_STATUS_NOTE} AND n.kind NOT IN (${quoted(Object.keys(STATUS_KINDS).filter((k) => STATUS_KINDS[k] === 'blocked'))})
  AND NOT (n.kind = 'unblocked' AND n.why = '${UNBLOCKED_INPUTS_CHANGED}'))`;

interface StateRow {
  readonly id: number; readonly workflow: string; readonly item: string; readonly listed: string | null; readonly created_at: number;
  readonly note: number | null; readonly front: number | null; readonly kind: string | null; readonly why: string | null; readonly at: number | null;
  readonly finished: number | null; readonly inputs: string | null; readonly about_workflow: string | null; readonly about_item: string | null;
  readonly entered: number | null; readonly entered_at: number | null;
  readonly tries: number; readonly changes: number; readonly start_kind: string | null; readonly needs_agent: string | null; readonly last_run_inputs: string | null;
}

/**
 * EVERY TASK MATCHING `where` AS ITS NOTES LEAVE IT, in one query: its newest status note, its failed tries since they last
 * started again, and whether the reorder call moved it since. Nothing stores a status; it is read from the notes each time
 * (0.3 s for a project's 20,000 tasks and 55,000 notes, 2026-11-19).
 */
const statesWhere = (db: Database, where: string, params: ReadonlyArray<string | number>): ReadonlyArray<TaskState> =>
  (db.query(`
    WITH s AS (
      SELECT t.id AS id,
             (SELECT MAX(n.id) FROM task_notes n WHERE n.task = t.id AND ${IS_STATUS_NOTE}) AS note,
             (SELECT MAX(n.id) FROM task_notes n WHERE n.task = t.id AND ${STARTS_TRIES_AGAIN}) AS start,
             (SELECT MAX(n.id) FROM task_notes n WHERE n.task = t.id AND ${ENTERS_THE_QUEUE}) AS entered,
             (SELECT MAX(n.id) FROM task_notes n WHERE n.task = t.id AND n.kind = '${MOVED_TO_FRONT}') AS front,
             (SELECT MAX(n.id) FROM task_notes n WHERE n.task = t.id AND n.kind = '${NEEDS_AN_AGENT}') AS mark,
             (SELECT MAX(n.id) FROM task_notes n WHERE n.task = t.id AND n.kind = 'outcome') AS last_run
        FROM tasks t WHERE ${where})
    SELECT t.id, t.workflow, t.item, t.listed, t.created_at, s.note, s.front, s.entered, (SELECT e.at FROM task_notes e WHERE e.id = s.entered) AS entered_at, n.kind, n.why, n.at, n.finished, n.inputs,
           a.workflow AS about_workflow, a.item AS about_item,
           CASE WHEN s.mark IS NULL OR EXISTS (SELECT 1 FROM task_notes c WHERE c.task = t.id AND c.id > s.mark AND ${CLEARS_NEEDS_AN_AGENT}) THEN NULL
                ELSE (SELECT m.why FROM task_notes m WHERE m.id = s.mark) END AS needs_agent,
           CASE WHEN s.last_run IS NULL OR EXISTS (SELECT 1 FROM task_notes i WHERE i.task = t.id AND i.id > s.last_run AND i.input_sha IS NOT NULL) THEN NULL
                ELSE (SELECT o.inputs FROM task_notes o WHERE o.id = s.last_run) END AS last_run_inputs,
           (SELECT COUNT(*) FROM task_notes o WHERE o.task = t.id AND o.kind = 'outcome' AND o.finished = 0 AND o.why <> '${STOOD_DOWN_OUTCOME}' AND NOT ${IS_OUTSIDE_FAILURE} AND o.id > COALESCE(s.start, 0)) AS tries,
           (SELECT COUNT(*) FROM task_notes c WHERE c.task = t.id AND c.before_sha IS NOT NULL) AS changes,
           (SELECT k.kind FROM task_notes k WHERE k.id = s.start) AS start_kind
      FROM s JOIN tasks t ON t.id = s.id LEFT JOIN task_notes n ON n.id = s.note LEFT JOIN tasks a ON a.id = n.about
     ORDER BY t.id`).all(...params) as ReadonlyArray<StateRow>).map((r): TaskState => ({
    id: r.id, ref: { workflow: r.workflow, item: r.item }, listed: r.listed === null ? null : (JSON.parse(r.listed) as Listed),
    status: r.kind === null ? 'queued' : r.kind === 'outcome' ? (r.finished === 1 ? 'done' : 'queued') : STATUS_KINDS[r.kind]!,
    why: r.why, kind: r.kind, since: r.at ?? r.created_at, note: r.note ?? 0,
    entered: { at: r.entered_at ?? r.created_at, note: r.entered ?? 0 },
    front: r.front !== null && r.front > (r.note ?? 0) ? r.front : null,
    tries: r.tries, inputs: r.inputs,
    about: r.about_workflow === null || r.about_item === null ? null : { workflow: r.about_workflow, item: r.about_item },
    changes: r.changes,
    returned: r.start_kind !== null && TRIES_START_AGAIN_KINDS.includes(r.start_kind),
    needsAgent: r.needs_agent,
    lastRunInputs: r.last_run_inputs,
  }));

/**
 * WHETHER A TASK IS ITS WORKFLOW'S NOW: on its list; or done; or put back in its queue by a step or a person and not
 * finished since (a task another needs redone is work whatever its list says). Never one `removed`.
 */
const isItsWorkflowsNow = (s: TaskState): boolean =>
  s.status !== 'removed' && (s.listed !== null || s.status === 'done' || s.returned);

/** A task's id, made the first time it is named. */
const taskIdIn = (db: Database, task: TaskRef, now: number): number => {
  db.query('INSERT OR IGNORE INTO tasks (workflow, item, item_key, created_at) VALUES (?, ?, ?, ?)').run(task.workflow, task.item, keyOf(task.item), now);
  return (db.query('SELECT id FROM tasks WHERE workflow = ? AND item_key = ?').get(task.workflow, keyOf(task.item)) as { id: number }).id;
};

/** Appends one note; an outcome a run already has is kept as it was. Its id, or null for that. */
const appendIn = (db: Database, n: NewNote, now: number): number | null => {
  const task = taskIdIn(db, n.task, now);
  const about = n.about === undefined ? null : taskIdIn(db, n.about, now);
  const r = db.query(
    `INSERT ${n.kind === 'outcome' ? 'OR IGNORE ' : ''}INTO task_notes (task, at, kind, by_workflow, by_run, by_step, why, about, about_sha, finished, input_sha, inputs, before_sha, after_sha, flags, diff)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(task, now, n.kind, n.by.workflow, n.by.run, n.by.step, n.why, about, n.aboutSha ?? null, n.finished === undefined ? null : n.finished ? 1 : 0, n.inputSha ?? null, n.inputs ?? null,
    n.change?.beforeSha ?? null, n.change?.afterSha ?? null, n.change?.flags ?? null, n.change?.diff ?? null);
  return r.changes === 0 ? null : Number(r.lastInsertRowid);
};

/**
 * The SQLite store, at the file `file` names when each call is made. `processes` say which process owns a new record and
 * whether an owner is still alive.
 */
export const sqliteStore = (options: {
  readonly file: () => string | null;
  readonly processes: { readonly thisProcess: () => ProcessIdentity; readonly isAlive: (p: ProcessIdentity) => boolean };
  /**
   * The file the records had of their own before they moved into `file` (`move-store.ts`): read and written until the
   * move's first copy is recorded in `file`. None once there is nothing to move.
   */
  readonly movedFrom?: () => string | null;
  /**
   * Whether a missing `file` is made here. The project's own database is made only by its boot, which rebuilds it from
   * its exported records when it is missing, and would see a file this made as present.
   */
  readonly creates?: (file: string) => boolean;
}): { readonly stepRecords: StepRecords; readonly tasks: TaskStore; readonly inputs: InputRecords; readonly claims: AgentClaims } => {
  const writers = new Map<string, Database>();
  const migrated = new Set<string>();
  /** The workflows whose unversioned records this process has filled (`fillUnversionedRecords`). */
  const filledFor = new Set<string>();
  const movedInto = new Set<string>();
  /** When each file was last found not yet moved into: read again only after `NOT_MOVED_READ_AGAIN_MS`. */
  const notMovedAt = new Map<string, number>();
  const NOT_MOVED_READ_AGAIN_MS = 10_000;

  /** The file in use now: `file`, once the move into it is recorded there; until then the old one. */
  const currentFile = (): string | null => {
    const file = options.file();
    const from = options.movedFrom?.() ?? null;
    if (file === null || from === null || movedInto.has(file) || !fs.existsSync(from) || !fs.existsSync(file)) return file;
    if (Date.now() - (notMovedAt.get(file) ?? 0) < NOT_MOVED_READ_AGAIN_MS) return from;
    const db = new Database(file, { readonly: true });
    try {
      const moved = db.query(`SELECT 1 FROM sqlite_master WHERE name = 'store_moves'`).get() !== null
        && db.query('SELECT 1 FROM store_moves WHERE from_file = ?').get(from) !== null;
      if (!moved) {
        notMovedAt.set(file, Date.now());
        return from;
      }
      movedInto.add(file);
      return file;
    } finally {
      db.close();
    }
  };

  const writer = (): Database | null => {
    const file = currentFile();
    if (file === null) return null;
    const open = writers.get(file);
    if (open !== undefined) return open;
    if (options.creates !== undefined && !options.creates(file) && !fs.existsSync(file)) throw new Error(`${file} is not there yet: the project's boot makes it`);
    const db = new Database(file, { create: true });
    // No wait inside SQLite: a held lock fails the call at once and `storeCall` retries it, yielding, so a transaction
    // this thread holds on another connection can finish meanwhile (`STORAGE.md`).
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 0;');
    applyStepRecordsSchema(db);
    writers.set(file, db);
    return db;
  };

  /** A write to the open file; none where no file is named (a test). What it throws is the caller's `StorageError`. */
  const tryWrite = <A>(write: (db: Database) => A): A | null => {
    const db = writer();
    return db === null ? null : write(db);
  };

  /** A reader may be first after a new column: it brings the file up to date once, as a writer would. */
  const migrateOnce = (path: string): void => {
    if (migrated.has(path)) return;
    const db = new Database(path);
    try {
      applyStepRecordsSchema(db);
      migrated.add(path);
    } finally {
      db.close();
    }
  };

  const read = <A>(reader: (db: Database) => A, empty: A): A => {
    const path = currentFile();
    if (path === null || !fs.existsSync(path)) return empty;
    migrateOnce(path);
    const db = new Database(path, { readonly: true });
    try {
      return db.query(`SELECT 1 FROM sqlite_master WHERE name = 'step_runs'`).get() === null ? empty : reader(db);
    } finally {
      db.close();
    }
  };

  /** This process, or none when `ps` cannot say: a record opened without its owner is still a record. */
  const ownerOfNewRecords = (): ProcessIdentity | null => {
    try {
      return options.processes.thisProcess();
    } catch {
      return null;
    }
  };

  /**
   * The runs whose first step started at or after `?1`, one workflow's (`?2`) where it is named: those with a record in the
   * window and none before it, read by the records' start (`step_runs_by_start`, `step_runs_by_workflow`) and each run's
   * own (`step_runs_by_run`). Grouping every record by run to find each one's first read the whole table: 0.5 s at 166,000
   * records, in each of the five readings that used it (2026-11-17). No DISTINCT, here or in `stepEdgesSince`: a list for
   * IN needs none, and with it the planner walked every record by run instead of the window's by start (446 ms against 73).
   */
  const runsBegunSince = (workflow: string | undefined): string =>
    `SELECT b.run FROM step_runs b WHERE b.started >= ?1 ${workflow === undefined ? '' : 'AND b.workflow = ?2'}
        AND NOT EXISTS (SELECT 1 FROM step_runs e WHERE e.run = b.run AND e.started < ?1)`;
  /** The parameters of a reading over a window, one workflow's where it is named. */
  const windowOf = (since: number, workflow: string | undefined): ReadonlyArray<number | string> => (workflow === undefined ? [since] : [since, workflow]);

  const stepRecords: StepRecords = storeCalls<StepRecords>('step records', {
    openStepRun: (r) => tryWrite((db) => {
      const now = Date.now() / 1000;
      if (r.resume === true) {
        const open = db.query('SELECT id FROM step_runs WHERE run = ? AND step = ? AND call IS ? AND ended IS NULL ORDER BY id DESC LIMIT 1').get(r.run, r.step, r.call) as { id: number } | null;
        if (open !== null) return open.id;
      }
      // What it works on: named, or what its run last worked on, or what the step that started its run as a sub-workflow works on.
      const inherited = r.subject
        ?? (db.query('SELECT subject FROM step_runs WHERE run = ? AND subject IS NOT NULL ORDER BY id DESC LIMIT 1').get(r.run) as { subject: string } | null)?.subject
        ?? (db.query('SELECT subject FROM step_runs WHERE child_run = ? AND subject IS NOT NULL ORDER BY id DESC LIMIT 1').get(r.run) as { subject: string } | null)?.subject
        ?? null;
      const owner = ownerOfNewRecords();
      const id = Number(db.query(
        // Its run's version, from the run's first record: a run resumed under newer code keeps the version it started on.
        'INSERT INTO step_runs (workflow, run, step, call, agent, started, beat, subject, owner_pid, owner_started_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT v.version FROM step_runs v WHERE v.run = ? AND v.version IS NOT NULL ORDER BY v.id LIMIT 1), ?))',
      ).run(r.workflow, r.run, r.step, r.call, r.agent ? 1 : 0, now, now, inherited, owner === null ? null : owner.pid, owner === null ? null : owner.startedAt, r.run, r.version).lastInsertRowid);
      // Its workflow's records from before versions were kept take its first recorded version, which it may have just
      // written: once a process, after its first record of the workflow (`fillUnversionedRecords`). A fill that meets a held
      // lock is tried again at the workflow's next record, never by failing this one: retried, the record would be written twice.
      if (!filledFor.has(r.workflow)) {
        try {
          fillUnversionedRecords(db, r.workflow);
          filledFor.add(r.workflow);
        } catch {
          // Tried again at the next record.
        }
      }
      return id;
    }),
    beatStepRun: (id) => {
      tryWrite((db) => db.query('UPDATE step_runs SET beat = ? WHERE id = ?').run(Date.now() / 1000, id));
    },
    updateStepSpend: ({ id, spend, model }) => {
      tryWrite((db) => db.query(
        'UPDATE step_runs SET fresh = ?, cache_write = ?, cache_read = ?, output = ?, requests = ?, model = COALESCE(?, model) WHERE id = ?',
      ).run(spend.fresh, spend.cacheWrite, spend.cacheRead, spend.output, spend.requests, model, id));
    },
    closeStepRun: ({ id, outcome, reason, error, spend, subject, used, scope }) => {
      const now = Date.now() / 1000;
      tryWrite((db) => db.query(
        `UPDATE step_runs SET ended = ?, beat = ?, outcome = ?, reason = ?, error = ?, fresh = ?, cache_write = ?, cache_read = ?, output = ?, compiles = compiles + ?, requests = ?, subject = COALESCE(?, subject),
           child_cpu_seconds = child_cpu_seconds + ?, cpu_seconds = child_cpu_seconds + ? + ?, peak_memory_mb = ?, files_written = ?,
           scope = CASE WHEN ? = 'functions' THEN 'functions' WHEN COALESCE(?, subject) IS NOT NULL THEN 'function' WHEN EXISTS (SELECT 1 FROM step_runs r WHERE r.run = step_runs.run AND r.scope = 'nothing') THEN 'nothing' WHEN ? = 'undeclared' THEN NULL ELSE ? END
         WHERE id = ?`,
      ).run(now, now, outcome, reason, error === null ? null : stepErrorKept(error), spend.fresh, spend.cacheWrite, spend.cacheRead, spend.output, used.compiles, spend.requests, subject,
        used.childCpuSeconds, used.childCpuSeconds, used.ownCpuSeconds, used.peakMemoryMb, used.filesWritten,
        scope, subject, scope, scope, id));
    },
    setStepWaiting: ({ id, waiting }) => {
      tryWrite((db) => db.query('UPDATE step_runs SET waiting = ? WHERE id = ?').run(waiting, id));
    },
    restartStepRun: (id) => {
      const now = Date.now() / 1000;
      tryWrite((db) => db.query('UPDATE step_runs SET started = ?, beat = ? WHERE id = ?').run(now, now, id));
    },
    addStepCompile: (id) => {
      tryWrite((db) => db.query('UPDATE step_runs SET compiles = compiles + 1 WHERE id = ?').run(id));
    },
    openStepItem: ({ stepRun, subject }) =>
      tryWrite((db) => Number(db.query('INSERT INTO step_functions (step_run, subject, started) VALUES (?, ?, ?)').run(stepRun, subject, Date.now() / 1000).lastInsertRowid)),
    closeStepItem: ({ id, outcome, used }) => {
      tryWrite((db) => db.query('UPDATE step_functions SET ended = ?, outcome = ?, cpu_seconds = ?, peak_memory_mb = ?, compiles = ? WHERE id = ?')
        .run(Date.now() / 1000, outcome, used.childCpuSeconds + used.ownCpuSeconds, used.peakMemoryMb, used.compiles, id));
    },
    recordStepFiles: ({ id, files }) => {
      tryWrite((db) => db.query('UPDATE step_runs SET files = ? WHERE id = ?').run(files, id));
    },
    recordClearedButListed: (r) => {
      tryWrite((db) => {
        db.query('INSERT OR REPLACE INTO cleared_but_listed (workflow, run, item, said, at) VALUES (?, ?, ?, ?, ?)').run(r.workflow, r.run, r.item, r.said, Date.now() / 1000);
      });
    },
    recordUndeclaredWrites: ({ hour, counts }) => {
      if (counts.size === 0) return;
      tryWrite((db) => db.transaction(() => {
        for (const [folder, files] of counts) {
          db.query('INSERT INTO undeclared_writes (hour, folder, files) VALUES (?, ?, ?) ON CONFLICT (hour, folder) DO UPDATE SET files = files + excluded.files').run(hour, folder, files);
        }
      })());
    },
    deleteRecordsOfRunsEndedBefore: ({ select, before, keepRuns, keepNewest }) => tryWrite((db) => {
      const { where, params } = selectionSql(select, 4);
      // Each step's newest runs, by when each started there, read once before any delete: each record of them stays. A run
      // is one text of its workflow, step and run, a unit separator between, which no name holds.
      const mine = selectionSql(select, 1);
      const newest = (db.query(`SELECT k FROM (SELECT s.workflow || char(31) || s.step || char(31) || s.run AS k, ROW_NUMBER() OVER (PARTITION BY s.workflow, s.step ORDER BY MAX(s.started) DESC) AS n
          FROM step_runs s WHERE ${mine.where} GROUP BY s.workflow, s.step, s.run) WHERE n <= ${Math.max(0, Math.floor(keepNewest))}`).all(...mine.params) as ReadonlyArray<{ k: string }>).map((x) => x.k);
      // A record of a run any record of which is open, or ended since `before`, stays: retention takes whole ended runs.
      const candidates = db.query(`SELECT s.id FROM step_runs s WHERE s.started < ?1 AND s.ended IS NOT NULL AND ${where}
          AND s.run NOT IN (SELECT value FROM json_each(?2))
          AND s.workflow || char(31) || s.step || char(31) || s.run NOT IN (SELECT value FROM json_each(?3))
          AND NOT EXISTS (SELECT 1 FROM step_runs o WHERE o.run = s.run AND (o.ended IS NULL OR o.ended >= ?1)) LIMIT ${RETENTION_CHUNK}`);
      const parts = db.query('DELETE FROM step_functions WHERE step_run IN (SELECT value FROM json_each(?))');
      const records = db.query('DELETE FROM step_runs WHERE id IN (SELECT value FROM json_each(?))');
      return inChunks(db, {
        next: () => (candidates.all(before, JSON.stringify(keepRuns), JSON.stringify(newest), ...params) as ReadonlyArray<{ id: number }>).map((x) => x.id),
        remove: (ids) => ({ parts: parts.run(ids).changes, records: records.run(ids).changes }),
        none: { records: 0, parts: 0 },
      });
    }) ?? { records: 0, parts: 0 },
    closeStepRunsLeftOpen: (serviceStartedAt) =>
      tryWrite((db) => closeStepRunsOfEndedProcesses(db, { self: options.processes.thisProcess(), serviceStartedAt, isAlive: options.processes.isAlive })) ?? 0,

    stepFilesOf: ({ run, step }) =>
      tryWrite((db) => (db.query('SELECT files FROM step_runs WHERE run = ? AND step = ? AND files IS NOT NULL ORDER BY id DESC LIMIT 1').get(run, step) as { files: string } | null)?.files ?? null),
    lastStepOf: (run) =>
      tryWrite((db) => {
        const r = db.query(`SELECT step, outcome, owner_pid, owner_started_at FROM step_runs WHERE run = ? AND ended IS NOT NULL AND COALESCE(outcome, '') != 'interrupted' ORDER BY id DESC LIMIT 1`)
          .get(run) as { step: string; outcome: string | null; owner_pid: number | null; owner_started_at: number | null } | null;
        return r === null ? null : { step: r.step, failed: r.outcome === 'failure', owner: r.owner_pid === null || r.owner_started_at === null ? null : { pid: r.owner_pid, startedAt: r.owner_started_at } };
      }),
    setStepChild: (r) => {
      tryWrite((db) => db.query('UPDATE step_runs SET child_run = ? WHERE id = ?').run(r.childRun, r.id));
    },
    rootOfRun: (run) =>
      read((db) => db.query(
        `WITH RECURSIVE up(run, workflow, depth) AS (
           SELECT p.run, p.workflow, 1 FROM step_runs p WHERE p.child_run = ?1
           UNION SELECT p.run, p.workflow, u.depth + 1 FROM up u JOIN step_runs p ON p.child_run = u.run WHERE u.depth < 32)
         SELECT run, workflow FROM up ORDER BY depth DESC LIMIT 1`,
      ).get(run) as { run: string; workflow: string } | null, null),
    parentOfRun: (run) =>
      read((db) => db.query('SELECT run, workflow, step FROM step_runs WHERE child_run = ? ORDER BY id DESC LIMIT 1')
        .get(run) as { run: string; workflow: string; step: string } | null, null),
    stepOfRun: (run) =>
      read((db) => db.query('SELECT step, subject, (SELECT MIN(started) FROM step_runs s WHERE s.run = ?1) AS started FROM step_runs WHERE run = ?1 ORDER BY id DESC LIMIT 1').get(run) as { step: string; subject: string | null; started: number } | null, null),
    subjectOfRun: (run) =>
      read((db) => (db.query('SELECT subject FROM step_runs WHERE run = ? AND subject IS NOT NULL ORDER BY id DESC LIMIT 1').get(run) as { subject: string } | null)?.subject ?? null, null),
    clearedButListedSince: (since) =>
      read((db) => db.query('SELECT workflow, item, said, COUNT(*) AS times FROM cleared_but_listed WHERE at >= ? GROUP BY workflow, item').all(since) as ReadonlyArray<{ workflow: string; item: string; said: string; times: number }>, []),
    newestStepOutcomes: () =>
      read((db) => new Map((db.query('SELECT workflow, step, outcome, error, MAX(id) AS newest FROM step_runs WHERE ended IS NOT NULL GROUP BY workflow').all() as ReadonlyArray<{ workflow: string; step: string; outcome: string; error: string | null }>)
        .map((r) => [r.workflow, { step: r.step, outcome: r.outcome, error: r.error }])), new Map()),
    newestRun: (workflow) =>
      read((db) => {
        const newest = db.query('SELECT run FROM step_runs WHERE workflow = ? ORDER BY id DESC LIMIT 1').get(workflow) as { run: string } | null;
        if (newest === null) return null;
        const r = db.query('SELECT MAX(COALESCE(ended, beat)) AS at, SUM(fresh + cache_write + cache_read + output + compiles) AS spent FROM step_runs WHERE run = ?').get(newest.run) as { at: number; spent: number };
        return { endedAt: r.at, spent: r.spent > 0 };
      }, null),
    newestStepActivity: (workflow) =>
      read((db) => {
        const r = db.query('SELECT MAX(MAX(started, beat, COALESCE(ended, 0))) AS active, MAX(ended) AS ended FROM step_runs WHERE workflow = ?').get(workflow) as { active: number | null; ended: number | null };
        return { activeAt: r.active, endedAt: r.ended };
      }, { activeAt: null, endedAt: null }),
    runCostsSince: (since, workflow) =>
      read((db) => (db.query(
        `SELECT workflow, run, MIN(started) AS started, MAX(COALESCE(ended, beat)) - MIN(started) AS seconds,
                SUM(fresh + cache_write + cache_read + output) AS tokens, COALESCE(SUM(cpu_seconds), 0) AS cpuSeconds,
                COALESCE(SUM(child_cpu_seconds), 0) AS childCpuSeconds, SUM(compiles) AS compiles, COALESCE(MAX(peak_memory_mb), 0) AS peakMemoryMb,
                SUM(ended IS NULL) > 0 AS going
           FROM step_runs WHERE run IN (${runsBegunSince(workflow)})
          GROUP BY workflow, run ORDER BY started`,
      ).all(...windowOf(since, workflow)) as ReadonlyArray<Omit<RunCost, 'going'> & { going: number }>).map((r) => ({ ...r, going: r.going === 1 })), []),
    stepRunsSince: (since, workflow) =>
      read((db) => db.query(
        `SELECT workflow, run, step, MAX(agent) AS agent, COUNT(*) AS calls, COALESCE(SUM(ended IS NULL), 0) AS open,
                COALESCE(SUM(outcome = 'failure'), 0) AS failed, COALESCE(SUM((ended - started) * 1000), 0) AS ms,
                SUM(fresh) AS fresh, SUM(cache_write) AS cache_write, SUM(cache_read) AS cache_read, SUM(output) AS output, SUM(compiles) AS compiles, subject, SUM(requests) AS requests,
                COALESCE(SUM(cpu_seconds), 0) AS cpu_seconds, COALESCE(SUM(files_written), 0) AS files_written, COALESCE(MAX(peak_memory_mb), 0) AS peak_memory_mb,
                MIN(CASE WHEN ended IS NULL AND agent = 1 AND requests = 0 AND fresh + cache_write + cache_read = 0 AND beat >= ?2 AND waiting IS NULL THEN started END) AS no_usage_since
           FROM step_runs WHERE started >= ?1 ${workflow === undefined ? '' : 'AND workflow = ?3'} GROUP BY workflow, run, step, subject`,
      ).all(since, Date.now() / 1000 - AGENT_LIVE_SECONDS, ...(workflow === undefined ? [] : [workflow])) as ReadonlyArray<StepRunRow>, []),
    agentModelsSince: (since) =>
      read((db) => db.query('SELECT model, COUNT(*) AS steps FROM step_runs WHERE started >= ? AND model IS NOT NULL GROUP BY model').all(since) as ReadonlyArray<{ model: string; steps: number }>, []),
    stepRunsBegin: () =>
      read((db) => (db.query('SELECT MIN(started) AS at FROM step_runs').get() as { at: number | null }).at, null),
    agentRunsEver: (workflow) =>
      read((db) => db.query(
        `SELECT workflow, run, MIN(started) AS started, SUM(fresh) AS fresh, SUM(cache_write) AS cacheWrite, SUM(cache_read) AS cacheRead, SUM(output) AS output, SUM(requests) AS requests
           FROM step_runs WHERE agent = 1 ${workflow === undefined ? '' : 'AND workflow = ?1'} GROUP BY workflow, run`,
      ).all(...(workflow === undefined ? [] : [workflow])) as ReadonlyArray<{ workflow: string; run: string; started: number; fresh: number; cacheWrite: number; cacheRead: number; output: number; requests: number }>, []),
    runOutcomesSince: (since, workflow) =>
      read((db) => db.query(`SELECT workflow, run, subject, outcome, finished, at FROM run_outcomes WHERE at >= ?1 ${workflow === undefined ? '' : 'AND workflow = ?2'}`).all(...windowOf(since, workflow)) as ReadonlyArray<RunOutcomeRow>, []),
    undeclaredWritesSince: (since) =>
      read((db) => db.query('SELECT hour, folder, files FROM undeclared_writes WHERE hour >= ? ORDER BY hour').all(since) as ReadonlyArray<UndeclaredWrites>, []),
    itemCosts: ({ workflow, step, since, rank = 'tokens' }) =>
      read((db) => (db.query(
        `SELECT s.subject AS subject, SUM(s.tokens) AS tokens, SUM(s.output) AS output,
                SUM(s.seconds) AS seconds, SUM(s.compiles) AS compiles, SUM(s.cpu_seconds) AS cpuSeconds, MAX(s.peak_memory_mb) AS peakMemoryMb, COUNT(DISTINCT s.run) AS tries,
                (SELECT o.outcome FROM run_outcomes o WHERE o.workflow = s.workflow AND o.subject = s.subject ORDER BY o.at DESC LIMIT 1) AS outcome,
                COALESCE((SELECT MAX(o.finished) FROM run_outcomes o WHERE o.workflow = s.workflow AND o.subject = s.subject), 0) AS finished
           FROM function_costs s
          WHERE s.workflow = ?1 AND s.started >= ?2 AND (?3 IS NULL OR s.step = ?3)
          GROUP BY s.subject ORDER BY CASE ?4 WHEN 'cpu' THEN cpuSeconds WHEN 'seconds' THEN seconds ELSE tokens END DESC, cpuSeconds DESC, seconds DESC LIMIT 500`,
      ).all(workflow, since, step, rank) as Array<Omit<ItemCost, 'finished'> & { finished: number }>).map((r) => ({ ...r, finished: Boolean(r.finished) })), []),
    sharedCosts: ({ workflow, since }) =>
      read((db) => db.query(
        `SELECT COALESCE(SUM(cpu_seconds), 0) AS cpuSeconds, COALESCE(SUM(ended - started), 0) AS seconds, COALESCE(SUM(compiles), 0) AS compiles
           FROM step_runs WHERE workflow = ?1 AND started >= ?2 AND scope = 'shared'`,
      ).get(workflow, since) as { cpuSeconds: number; seconds: number; compiles: number }, { cpuSeconds: 0, seconds: 0, compiles: 0 }),
    stepFileCountsSince: (since) =>
      read((db) => db.query('SELECT workflow, step, started, files_written FROM step_runs WHERE started >= ? AND files_written IS NOT NULL').all(since) as ReadonlyArray<StepFileCount>, []),
    itemHistory: (subject) =>
      read((db) => db.query(
        `SELECT s.workflow AS workflow, s.run AS run, s.step AS step, MIN(s.started) AS started, COUNT(*) AS calls,
                SUM(s.tokens) AS tokens, SUM(s.output) AS output,
                SUM(s.seconds) AS seconds, SUM(s.compiles) AS compiles, SUM(s.cpu_seconds) AS cpuSeconds, MAX(s.peak_memory_mb) AS peakMemoryMb,
                (SELECT o.outcome FROM run_outcomes o WHERE o.workflow = s.workflow AND o.run = s.run AND o.subject = s.subject) AS outcome
           FROM function_costs s WHERE s.subject = ?1 GROUP BY s.workflow, s.run, s.step ORDER BY started DESC LIMIT 500`,
      ).all(subject) as ReadonlyArray<ItemHistoryRow>, []),
    stepsOfWork: (work) =>
      read((db) => {
        const byId = db.query('SELECT workflow, run, step FROM step_runs WHERE id = ?');
        const covering = db.query(
          'SELECT DISTINCT workflow, run, step FROM function_costs WHERE subject = ?1 AND started <= ?2 AND started + seconds >= ?2 LIMIT 2',
        );
        return work.map((w): WorkStep | null => {
          if (w.stepRun !== null) {
            const r = byId.get(w.stepRun) as { workflow: string; run: string; step: string } | null;
            if (r !== null) return { ...r, how: 'recorded' };
          }
          const found = covering.all(w.subject, w.at) as Array<{ workflow: string; run: string; step: string }>;
          return found.length === 1 ? { ...found[0]!, how: 'matched afterwards' } : null;
        });
      }, work.map(() => null)),
    subjectsBegin: () =>
      read((db) => (db.query('SELECT MIN(started) AS at FROM step_runs WHERE subject IS NOT NULL').get() as { at: number | null }).at, null),
    newestStepRecords: (runs) =>
      runs.length === 0 ? [] : read((db) => db.query(
        `SELECT s.run AS run, s.step AS step, s.agent AS agent, s.started AS started, s.ended AS ended, s.waiting AS waiting, s.child_run AS childRun
           FROM step_runs s JOIN (SELECT value AS run FROM json_each(?1)) w ON w.run = s.run
          WHERE s.id = (SELECT MAX(id) FROM step_runs n WHERE n.run = s.run)`,
      ).all(JSON.stringify(runs)) as ReadonlyArray<NewestStepRecord>, []),
    funnelRecordsSince: (since, workflow) =>
      read((db) => {
        const inWindow = runsBegunSince(workflow);
        return {
          records: db.query(`SELECT workflow, run, step, agent, started, ended, outcome, reason, error, scope FROM step_runs WHERE run IN (${inWindow}) ORDER BY id`).all(...windowOf(since, workflow)) as ReadonlyArray<FunnelStepRecord>,
          outcomes: db.query(`SELECT workflow, run, subject, outcome, finished, at FROM run_outcomes WHERE run IN (${inWindow})`).all(...windowOf(since, workflow)) as ReadonlyArray<RunOutcomeRow>,
        };
      }, { records: [], outcomes: [] }),
    newestCallsByItem: (r) =>
      read((db) => db.query(
        `SELECT subject, run, CASE WHEN call IS NULL THEN step ELSE step || ' ' || call END AS activity, ended FROM step_runs s
          WHERE workflow = ?1 AND step IN (SELECT value FROM json_each(?2)) AND outcome = 'success' AND subject IS NOT NULL
            AND id = (SELECT MAX(t.id) FROM step_runs t WHERE t.workflow = ?1 AND lower(t.subject) = lower(s.subject) AND t.step IN (SELECT value FROM json_each(?2)) AND t.outcome = 'success')
          ORDER BY ended DESC`,
      ).all(r.workflow, JSON.stringify(r.steps)) as ReadonlyArray<{ subject: string; run: string; activity: string; ended: number }>, []),
    stepEdgesSince: (since, workflow) =>
      read((db) => {
        const moves = `WITH r AS (
            SELECT id, workflow, run, step, started, outcome FROM step_runs
             WHERE run IN (SELECT run FROM step_runs WHERE started >= ?1 ${workflow === undefined ? '' : 'AND workflow = ?2'}) AND COALESCE(outcome, '') != 'interrupted'),
          t AS (SELECT workflow, run, step, started, outcome,
                       LAG(step) OVER w AS prev, LAG(outcome) OVER w AS prev_outcome, LEAD(step) OVER w AS next
                  FROM r WINDOW w AS (PARTITION BY run ORDER BY id))`;
        const edges = (db.query(`${moves} SELECT workflow, prev AS "from", COALESCE(prev_outcome = 'failure', 0) AS fromFailed, step AS "to", COUNT(*) AS runs
            FROM t WHERE started >= ?1 GROUP BY 1, 2, 3, 4`).all(...windowOf(since, workflow)) as ReadonlyArray<Omit<StepEdgeTaken, 'fromFailed'> & { fromFailed: number }>)
          .map((e) => ({ ...e, fromFailed: e.fromFailed === 1 }));
        const lasts = (db.query(`${moves} SELECT workflow, run, step, COALESCE(outcome = 'failure', 0) AS failed FROM t WHERE next IS NULL`)
          .all(...windowOf(since, workflow)) as ReadonlyArray<Omit<LastStepNow, 'failed'> & { failed: number }>).map((l) => ({ ...l, failed: l.failed === 1 }));
        return { edges, lasts };
      }, { edges: [], lasts: [] }),
    versionRecords: ({ workflow, version }) =>
      read((db) => {
        // The newest id first, and the version's records up to it: a record written between the two is read from it on.
        const newestId = (db.query('SELECT COALESCE(MAX(id), 0) AS id FROM step_runs').get() as { id: number }).id;
        const records = db.query(`SELECT ${TIMED_COLUMNS} FROM step_runs WHERE workflow = ? AND version = ? AND id <= ? ORDER BY id`).all(workflow, version, newestId) as ReadonlyArray<TimedRecord>;
        return { records, parts: partsOf(db, records), newestId };
      }, { records: [], parts: [], newestId: 0 }),
    recordsSince: ({ after, again }) =>
      read((db) => {
        const fresh = db.query(`SELECT ${TIMED_COLUMNS} FROM step_runs WHERE id > ? ORDER BY id`).all(after) as ReadonlyArray<TimedRecord>;
        const reread = chunked(again).flatMap((ids) => db.query(`SELECT ${TIMED_COLUMNS} FROM step_runs WHERE id IN (${ids.map(() => '?').join(', ')})`).all(...ids) as ReadonlyArray<TimedRecord>);
        const records = [...reread, ...fresh];
        return { records, parts: partsOf(db, records) };
      }, { records: [], parts: [] }),
    previousVersion: ({ workflow, version }) =>
      read((db) => (db.query(`SELECT version, MAX(started) AS at FROM step_runs WHERE workflow = ? AND version IS NOT NULL AND version <> ? GROUP BY version ORDER BY at DESC LIMIT 1`)
        .get(workflow, version) as { version: string; at: number } | null), null),
  });

  /** A write in one transaction; it throws, for the caller to say what it could not record. */
  const inTransaction = <A>(write: (db: Database) => A): A => {
    const db = writer();
    if (db === null) throw new Error('no task store is open: a test names one');
    return db.transaction(() => write(db))();
  };

  const tasks: TaskStore = {
    append: (notes) => storeCall('tasks: append', () => inTransaction((db) => {
      const now = Date.now() / 1000;
      return notes.map((n) => appendIn(db, n, now));
    })),
    appendOutcome: (r) => storeCall('tasks: appendOutcome', () => inTransaction((db) => {
      const now = Date.now() / 1000;
      if (appendIn(db, { task: r.task, by: r.by, kind: 'outcome', why: r.why, finished: r.finished, ...(r.inputs === null ? {} : { inputs: r.inputs }) }, now) === null) return { appended: false, resumed: [] };
      if (r.blocked !== null) appendIn(db, { task: r.task, by: r.by, kind: 'blocked', why: r.blocked, ...(r.inputs === null ? {} : { inputs: r.inputs }) }, now);
      if (!r.finished) return { appended: true, resumed: [] };
      // Every task whose block, still in force, waits on this one goes back to its queue.
      const id = taskIdIn(db, r.task, now);
      const waiters = statesWhere(db, `t.id IN (SELECT n.task FROM task_notes n WHERE n.about = ?)`, [id])
        .filter((w) => w.status === 'blocked' && w.about !== null && w.about.workflow === r.task.workflow && keyOf(w.about.item) === keyOf(r.task.item))
        .map((w) => w.ref);
      for (const w of waiters) appendIn(db, { task: w, by: r.by, kind: 'queued', why: r.resumedWhy(w), about: r.task }, now);
      return { appended: true, resumed: waiters };
    })),
    recordListing: ({ workflow, listed, everyItem, readAt, by }) => storeCall('tasks: recordListing', () => inTransaction((db) => {
      const now = Date.now() / 1000;
      const before = new Map(statesWhere(db, 't.workflow = ?', [workflow]).map((s) => [keyOf(s.ref.item), s]));
      const setListed = db.query('UPDATE tasks SET listed = ?, listed_at = ? WHERE id = ?');
      const listedNow = new Set<string>();
      let fresh = false;
      for (const l of listed) {
        const key = keyOf(l.item);
        if (listedNow.has(key)) continue;
        listedNow.add(key);
        const was = before.get(key);
        const text = JSON.stringify(l.listed);
        if (was === undefined) {
          setListed.run(text, now, taskIdIn(db, { workflow, item: l.item }, now));
          fresh = true;
          continue;
        }
        const wasGone = !isItsWorkflowsNow(was);
        // A list read before the task finished still held it: only one read since says it is work again.
        const workAgain = !everyItem && was.status === 'done' && l.listed.kind === 'line' && was.since < readAt;
        if (wasGone || workAgain) {
          appendIn(db, { task: was.ref, by, kind: LISTED_AGAIN, why: wasGone ? 'its workflow lists it again' : 'its workflow lists it as work again' }, now);
          fresh = true;
        }
        if (was.listed === null || JSON.stringify(was.listed) !== text) setListed.run(text, now, was.id);
      }
      const clearListed = db.query('UPDATE tasks SET listed = NULL WHERE id = ?');
      for (const [key, was] of before) {
        if (listedNow.has(key)) continue;
        if (was.listed !== null) clearListed.run(was.id);
        if (everyItem && was.status === 'done') appendIn(db, { task: was.ref, by, kind: 'removed', why: 'its workflow no longer has this item' }, now);
      }
      return { fresh };
    })),
    statesOf: (workflow) => storeCall('tasks: statesOf', () =>
      read((db) => statesWhere(db, 't.workflow = ?', [workflow]).filter(isItsWorkflowsNow), [])),
    state: (task) => storeCall('tasks: state', () => read((db) => statesWhere(db, 't.workflow = ? AND t.item_key = ?', [task.workflow, keyOf(task.item)])[0] ?? null, null)),
    notes: (task) => storeCall('tasks: notes', () =>
      read((db) => (db.query(`${NOTE_SELECT} WHERE t.workflow = ? AND t.item_key = ? ORDER BY n.id`).all(task.workflow, keyOf(task.item)) as ReadonlyArray<NoteRow>).map(noteOf), [])),
    taskId: (task) => storeCall('tasks: taskId', () =>
      read((db) => (db.query('SELECT id FROM tasks WHERE workflow = ? AND item_key = ?').get(task.workflow, keyOf(task.item)) as { id: number } | null)?.id ?? null, null)),
    recordQueueCounts: ({ at, counts }) => storeCall('tasks: recordQueueCounts', () => {
      if (counts.length === 0) return;
      tryWrite((db) => db.transaction(() => {
        const last = db.query('SELECT tasks FROM queue_counts WHERE workflow = ? AND bucket = ? ORDER BY at DESC LIMIT 1');
        const insert = db.query('INSERT OR REPLACE INTO queue_counts (at, workflow, bucket, tasks) VALUES (?, ?, ?, ?)');
        for (const c of counts) {
          if ((last.get(c.workflow, c.bucket) as { tasks: number } | null)?.tasks !== c.tasks) insert.run(at, c.workflow, c.bucket, c.tasks);
        }
      }).immediate());
    }),
    queueCountsSince: (since) => storeCall('tasks: queueCountsSince', () =>
      read((db) => db.query(
        `SELECT at, workflow, bucket, tasks FROM queue_counts q
          WHERE at >= ?1 OR at = (SELECT MAX(p.at) FROM queue_counts p WHERE p.workflow = q.workflow AND p.bucket = q.bucket AND p.at < ?1)
          ORDER BY at`,
      ).all(since) as ReadonlyArray<QueueCount>, [])),
    writable: () => options.file() !== null,
    deleteRunTasksEndedBefore: ({ workflow, before, keepItems, keepNewest }) => storeCall('tasks: deleteRunTasksEndedBefore', () => tryWrite((db) => {
      const candidates = db.query(`SELECT t.id FROM tasks t WHERE t.workflow = ?1 AND t.created_at < ?2 AND t.item NOT IN (SELECT value FROM json_each(?3))
          AND NOT EXISTS (SELECT 1 FROM task_notes n WHERE n.task = t.id AND n.at >= ?2)
          AND NOT EXISTS (SELECT 1 FROM task_notes a WHERE a.about = t.id AND a.task <> t.id)
          AND t.id NOT IN (SELECT n.id FROM tasks n WHERE n.workflow = ?1 ORDER BY n.created_at DESC, n.id DESC LIMIT ${Math.max(0, Math.floor(keepNewest))}) LIMIT ${RETENTION_CHUNK}`);
      const notes = db.query('SELECT COUNT(*) AS n FROM task_notes WHERE task IN (SELECT value FROM json_each(?))');
      // Its notes go with it (`tasks_take_their_notes`).
      const tasks = db.query('DELETE FROM tasks WHERE id IN (SELECT value FROM json_each(?))');
      return inChunks(db, {
        next: () => (candidates.all(workflow, before, JSON.stringify(keepItems)) as ReadonlyArray<{ id: number }>).map((x) => x.id),
        remove: (ids) => ({ notes: (notes.get(ids) as { n: number }).n, tasks: tasks.run(ids).changes }),
        none: { tasks: 0, notes: 0 },
      });
    }) ?? { tasks: 0, notes: 0 }),
  };

  const inputs: InputRecords = {
    recordStart: (r) => storeCall('input runs: recordStart', () => {
      const db = writer();
      if (db !== null) db.query(`INSERT OR REPLACE INTO input_runs (run, workflow, inputs, at, outcome, result) VALUES (?, ?, ?, ?, 'running', NULL)`).run(r.run, r.workflow, r.inputs, Date.now() / 1000);
    }),
    recordEnd: (r) => storeCall('input runs: recordEnd', () => {
      const db = writer();
      if (db !== null) db.query('UPDATE input_runs SET outcome = ?, result = ? WHERE run = ?').run(r.outcome, r.result, r.run);
    }),
    lastSuccess: (workflow) => storeCall('input runs: lastSuccess', () =>
      read((db) => db.query(`SELECT workflow, inputs, run, at, outcome, result FROM input_runs WHERE workflow = ? AND outcome = 'success' ORDER BY at DESC LIMIT 1`).get(workflow) as InputRun | null, null)),
    runsSince: (since) => storeCall('input runs: runsSince', () =>
      read((db) => db.query('SELECT workflow, inputs, run, at, outcome, result FROM input_runs WHERE at >= ? ORDER BY at').all(since) as ReadonlyArray<InputRun>, [])),
  };

  const claims: AgentClaims = storeCalls<AgentClaims>('agent claims', {
    // One statement, so the count and the insert see the same claims: two processes taking at once cannot both fit.
    takeAgentClaim: (r) => tryWrite((db) => (db.query(
      `INSERT INTO agent_claims (run, workflow, top_run, top_workflow, agents, started)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
        WHERE ?7 IS NULL OR ?5 + COALESCE((SELECT SUM(c.agents) FROM agent_claims c
          WHERE c.ended IS NULL AND c.top_workflow = ?4 AND c.run <> ?1 AND c.top_run IN (SELECT value FROM json_each(?8))), 0) <= ?7`,
    ).run(r.run, r.workflow, r.top.run, r.top.workflow, r.agents, Date.now() / 1000, r.limit, JSON.stringify(r.liveTopRuns)).changes === 1 ? 'taken' : 'no room')) ?? 'not recorded',
    claimHeldAtOrAbove: (run) =>
      read((db) => (db.query(
        `WITH RECURSIVE up(run, depth) AS (
           SELECT ?1, 0
           UNION SELECT p.run, u.depth + 1 FROM up u JOIN step_runs p ON p.child_run = u.run WHERE u.depth < 32)
         SELECT EXISTS (SELECT 1 FROM up u JOIN agent_claims c ON c.run = u.run WHERE c.ended IS NULL) AS held`,
      ).get(run) as { held: number }).held === 1, false),
    endAgentClaims: (r) => tryWrite((db) => (db.query(`UPDATE agent_claims SET ended = ?, outcome = ? WHERE run = ? AND ended IS NULL RETURNING ${CLAIM_COLUMNS}`)
      .all(Date.now() / 1000, r.outcome, r.run) as ReadonlyArray<ClaimRow>).map(claimOf)) ?? [],
    openAgentClaims: () => read((db) => (db.query(`SELECT ${CLAIM_COLUMNS} FROM agent_claims WHERE ended IS NULL ORDER BY id`).all() as ReadonlyArray<ClaimRow>).map(claimOf), []),
    agentClaimsSince: (since) => read((db) => (db.query(`SELECT ${CLAIM_COLUMNS} FROM agent_claims WHERE started >= ? OR ended IS NULL ORDER BY id`).all(since) as ReadonlyArray<ClaimRow>).map(claimOf), []),
  });

  return { stepRecords, tasks, inputs, claims };
};
