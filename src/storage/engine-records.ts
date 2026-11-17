/**
 * WHAT THE WORKFLOW ENGINE ITSELF RECORDS: which runs are not finished. effect/cluster stores each workflow run and each
 * step (an activity) as a `cluster_messages` row and its result as a `cluster_replies` row; a reply sets its request's
 * `processed` in the statement that stores it (`SqlMessageStorage` `saveReply`). Their ids are snowflakes, which carry the
 * millisecond they were made in.
 *
 * `EngineRecords` is what the platform asks of them; `sqliteEngineRecords` reads them from the engine's SQLite file.
 */
import { Database } from 'bun:sqlite';
import type { Effect } from 'effect';
import fs from 'node:fs';
import { storeCall, type StorageError } from './storage-error';

/** A run the engine has not finished: asked for, with no reply yet. */
export interface UnfinishedRun {
  readonly workflow: string;
  readonly run: string;
}

export interface EngineRecords {
  /** Every unfinished run of every workflow, oldest first: what "going now" means. */
  readonly unfinishedRuns: () => Effect.Effect<ReadonlyArray<UnfinishedRun>, StorageError>;
  /** The unfinished runs of these workflows, oldest first. */
  readonly runsOldestFirst: (workflows: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, StorageError>;
  /** How many runs of a workflow are not finished now. */
  readonly runningRuns: (workflow: string) => Effect.Effect<number, StorageError>;
}

/** The engine's entity type for a workflow, as it names its messages. */
export const entityTypeOf = (workflowName: string) => `Workflow/${workflowName}`;

/** effect/cluster's snowflake epoch (`Snowflake.constEpochMillis`), 2025-01-01. */
const SNOWFLAKE_EPOCH_MS = Date.UTC(2025, 0, 1);

/** The SQL for a snowflake id's millisecond, for a column `col`. */
export const millis = (col: string) => `((${col} >> 22) + ${SNOWFLAKE_EPOCH_MS})`;

/** The SQL's millisecond bound for a window starting at unix second `since`. */
export const sinceMillis = (since: number) => Math.floor(since * 1000);

/** Reads the engine's records, read-only, from its own file. None before the engine has created the file and its tables. */
export const readEngineFile = <A>(file: string, read: (db: Database) => A): A | null => {
  if (!fs.existsSync(file)) return null;
  const db = new Database(file, { readonly: true });
  try {
    const ready = db.query(`SELECT 1 AS present FROM sqlite_master WHERE name = 'cluster_replies'`).get() !== null;
    return ready ? read(db) : null;
  } finally {
    db.close();
  }
};

/**
 * THE INDEXES THE ENGINE'S QUERIES NEED, which its file does not have. Every poll, mailbox read and run count scanned all
 * 62,000 messages, 16 to 38 ms each, about 30 times a minute (2026-11-04). Partial, so each stays the size of the few it is for.
 */
const ENGINE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS cluster_messages_undelivered ON cluster_messages (shard_id, entity_type, entity_id) WHERE processed = 0',
  'CREATE INDEX IF NOT EXISTS cluster_messages_by_workflow ON cluster_messages (entity_type, tag, request_id)',
  // A reply marks its request processed by this column: up to 213 ms a reply, unindexed, on 2026-11-04.
  'CREATE INDEX IF NOT EXISTS cluster_messages_by_request ON cluster_messages (request_id)',
  // The runs not finished, which every Pick, start and count reads. Without it each read walked all 82,738 run messages,
  // 250 ms, and a waiting Pick read it on every wake (2026-11-12).
  "CREATE INDEX IF NOT EXISTS cluster_messages_unfinished_runs ON cluster_messages (entity_type, request_id) WHERE tag = 'run' AND processed = 0",
];

/** Makes them once the engine has made its tables; with them there, this writes nothing. */
export const ensureEngineIndexes = (file: string): void => {
  if (!fs.existsSync(file)) return;
  const db = new Database(file);
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    if (db.query(`SELECT 1 FROM sqlite_master WHERE name = 'cluster_messages'`).get() === null) return;
    for (const statement of ENGINE_INDEXES) db.exec(statement);
  } finally {
    db.close();
  }
};

/** The SQL condition for a run message with no reply: the partial index's terms, so the read uses it. */
const UNFINISHED = `m.tag = 'run' AND m.processed = 0
        AND NOT EXISTS (SELECT 1 FROM cluster_replies p WHERE p.request_id = m.request_id)`;

/** The engine's records in its SQLite file, at the file `file` names when each call is made. */
export const sqliteEngineRecords = (options: { readonly file: () => string }): EngineRecords => ({
  unfinishedRuns: () => storeCall('engine records: unfinishedRuns', () =>
    readEngineFile(options.file(), (db) => db.query(
      `SELECT substr(m.entity_type, ${entityTypeOf('').length + 1}) AS workflow, m.entity_id AS run FROM cluster_messages m
        WHERE m.entity_type GLOB '${entityTypeOf('')}*' AND ${UNFINISHED}
        ORDER BY m.request_id`,
    ).all() as Array<UnfinishedRun>) ?? []),
  runsOldestFirst: (workflows) => storeCall('engine records: runsOldestFirst', () =>
    readEngineFile(options.file(), (db) => (db.query(
      `SELECT m.entity_id AS id FROM cluster_messages m
        WHERE m.entity_type IN (SELECT value FROM json_each(?)) AND ${UNFINISHED}
        ORDER BY m.request_id`,
    ).all(JSON.stringify(workflows.map(entityTypeOf))) as Array<{ id: string }>).map((r) => r.id)) ?? []),
  runningRuns: (workflow) => storeCall('engine records: runningRuns', () =>
    readEngineFile(options.file(), (db) => Number((db.query(
      `SELECT COUNT(*) AS n FROM cluster_messages m WHERE m.entity_type = ? AND ${UNFINISHED}`,
    ).get(entityTypeOf(workflow)) as { n: number }).n)) ?? 0),
});
