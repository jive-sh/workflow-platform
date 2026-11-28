/**
 * ONE CPU LIMIT FOR A WHOLE PROJECT, AND THE ONE WAY TO START A PROCESS UNDER IT.
 *
 * A pool of slots in one SQLite file every process of the project shares, whose size is the limit. Every CPU-heavy process
 * holds a slot from before it starts until it exits; more work waits in one line, first come first served, across every
 * process. What project work uses is read from the system, so work started with no slot counts against the limit too, and
 * running work is paused while project work is over it (`holdToTheLimit`). A slot belongs to its process: one that dies
 * gives its slots back, to the next process to look. Lowering the limit stops nothing at once: running work finishes, or is
 * paused, and the line waits.
 *
 * The project says what only it knows (`CpuLimiterFacts`): where its pool lives, which commands are light enough to take no
 * slot, which processes are its own, the names of the variables its processes pass on, and whether it is stopped. Its first
 * project wrote this as `aoe2-in-browser/install/cpu-slots.ts`, where every incident below happened.
 *
 * No dependencies beyond Bun and Node: a project runs it on a fresh machine before anything is installed.
 */
import { Database } from 'bun:sqlite';
import { type ChildProcessByStdio, spawn as spawnNode } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CpuLimit, ProcessUsage, RunLightNow, UsageSink } from '../project';
import { cpuSeconds, cpuTimeSeconds, HOLD_EVERY_MS, pauseOrResume, processTree, readUse, roomInThreads, stuckSlots, usedSince, type PausableSlot, type ProcessKinds, type ProjectUse } from './use';

/**
 * BUN'S OWN THREADS, FEW. Left alone, one bun process starts compiler threads for its JavaScript and WebAssembly and a
 * collector marker per core: 24 threads for a script that compiles one module, against 3 with these. Compiling and
 * collecting in the thread that runs the code makes a process one thread, as a slot counts it: a typecheck used 23.6 s in
 * 23.2 s against 26.4 s in 12.3 s, twice the time and a tenth less CPU (2026-11-07). JavaScriptCore's own options, which
 * Bun reads from `BUN_JSC_*`; Node ignores them.
 */
export const FEW_THREADS_ENV: Readonly<Record<string, string>> = {
  BUN_JSC_numberOfGCMarkers: '1',
  BUN_JSC_numberOfBaselineCompilerThreads: '1',
  BUN_JSC_numberOfDFGCompilerThreads: '1',
  BUN_JSC_numberOfFTLCompilerThreads: '1',
  BUN_JSC_numberOfWasmCompilerThreads: '1',
  BUN_JSC_useConcurrentJIT: '0',
  BUN_JSC_useConcurrentGC: '0',
};

/** How much lower than what started it a child runs. */
export const LOW_PRIORITY = 10;

/** What a project tells its CPU limit. */
export interface CpuLimiterFacts {
  /** Names its process-wide state, so every copy of this module a hot reload evaluates in one process shares it. */
  readonly name: string;
  /** The pool every process of the project shares on this machine. */
  readonly livePool: string;
  /** The pool in force at each call: the live one, or a test's own. Only the live pool reads the system and pauses work. */
  readonly poolFile: () => string;
  /**
   * The file the pool had of its own before it moved into the project's database: its settings are taken on the first
   * open, its live slots count toward the limit, and once none is left it is renamed `.moved`. None once moved, or in a test.
   */
  readonly movedFrom?: () => string | null;
  /** The limit while none is set. */
  readonly defaultLimit: number;
  /** The variables its processes pass on: one holding a slot already, batch work, and the step a process works for. */
  readonly env: { readonly slotHeld: string; readonly batch: string; readonly stepRecord: string };
  /** Whether a command takes no slot: it reads a figure, asks the system one thing, or only starts work that takes its own. */
  readonly isLight: (command: ReadonlyArray<string>) => boolean;
  /** The folder whose processes are project work. */
  readonly projectRoot: string;
  readonly kinds: ProcessKinds;
  /** Where a process was started from, as the dashboard names it, from the absolute file that started it. */
  readonly sourceOf: (file: string) => string;
  /** The files of the project's own wrapper of this limiter, passed over when finding what started a process. */
  readonly wrapperFiles: ReadonlyArray<string>;
  /** Whether new heavy work is refused (the project stopped everything), and the refusal it gets. */
  readonly stopped: () => boolean;
  readonly refusal: (label: string) => Error;
}

/** A slot held: by the process it started, once started, and given back when that process ends. */
export interface Slot {
  /** The process holding it, once started: the slot lasts as long as that process, whatever happens to its starter. */
  readonly heldBy: (child: number) => void;
  readonly release: () => void;
}

/** What the pool holds now, for a page. */
export interface PoolNow {
  readonly limit: number;
  readonly threads: number;
  readonly held: ReadonlyArray<{ readonly label: string; readonly since: number; readonly pid: number }>;
  readonly waiting: ReadonlyArray<{ readonly label: string; readonly since: number }>;
  /** Slots held longer than `STUCK_AFTER_SECONDS`, oldest first. */
  readonly stuck: ReadonlyArray<{ readonly label: string; readonly since: number; readonly pid: number }>;
}

/** One reading of what the machine is using, in whole threads. */
export interface UseSample {
  readonly at: number;
  readonly machine_cores: number;
  readonly service_cores: number;
  /** The service and every command run in the project's folders. */
  readonly project_cores: number;
  readonly cpu_limit: number;
  /** The busiest of project work's processes, as readers want them named. */
  readonly top: string;
  /** Slots held and runs waiting in line at the reading; none on readings older than the count. */
  readonly held: number | null;
  readonly waiting: number | null;
}

/** Work no workflow step started, by its label and the file that started it, an hour to a row. */
export interface OutsideStep {
  readonly label: string;
  /** The file that started it, as the project names it. */
  readonly source: string;
  readonly starts: number;
  readonly last: number;
}

type SpawnOptions<In extends Bun.SpawnOptions.Writable, Out extends Bun.SpawnOptions.Readable, Err extends Bun.SpawnOptions.Readable> = Bun.SpawnOptions.OptionsObject<In, Out, Err> & {
  /** Where its usage goes; none outside a step. */
  readonly usage?: UsageSink | null;
  /** Stops waiting in line when aborted. */
  readonly signal?: AbortSignal;
  /** Work that has to run for a stopped project to answer at all. */
  readonly evenWhenStopped?: boolean;
  /** Told `true` when it starts waiting in line and `false` when it stops: a deadline leaves that time out. */
  readonly inLine?: (waiting: boolean) => void;
  /** Starts at once and is never paused (`takeSlot`). */
  readonly urgent?: boolean;
  /** Batch work for this one start, as `env.batch` makes a whole process: it waits while anything else waits. */
  readonly batch?: boolean;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, holder INTEGER NOT NULL, holder_started TEXT, child INTEGER, label TEXT NOT NULL, taken REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS slot_line (
  id INTEGER PRIMARY KEY AUTOINCREMENT, holder INTEGER NOT NULL, label TEXT NOT NULL, since REAL NOT NULL, even_when_stopped INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS use_samples (
  at REAL PRIMARY KEY, machine_cores REAL NOT NULL, service_cores REAL NOT NULL, cpu_limit INTEGER NOT NULL, top TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outside_steps (
  hour REAL NOT NULL, label TEXT NOT NULL, source TEXT NOT NULL, starts INTEGER NOT NULL, last REAL NOT NULL,
  PRIMARY KEY (hour, label, source)
);`;

/**
 * THE POOL'S TABLES, as every process opens them and as a database rebuilt from a project's records gets them, with the
 * columns added since. Needs nothing but Bun: a project's setup opens the pool before anything is installed.
 */
export const applyPoolSchema = (db: Database): void => {
  db.exec(SCHEMA);
  // Project work, which the limit is for: the service and every command run in the project's folders.
  const columns = (db.query('PRAGMA table_info(use_samples)').all() as ReadonlyArray<{ name: string }>).map((c) => c.name);
  if (!columns.includes('project_cores')) db.exec('ALTER TABLE use_samples ADD COLUMN project_cores REAL');
  // What the line held and kept waiting at each reading, so a reading over the limit shows whether work was let through.
  if (!columns.includes('held')) db.exec('ALTER TABLE use_samples ADD COLUMN held INTEGER');
  if (!columns.includes('waiting')) db.exec('ALTER TABLE use_samples ADD COLUMN waiting INTEGER');
  // A slot paused while project work is over the limit (`holdToTheLimit`): since when, the pids stopped, and what it used.
  const slotColumns = (db.query('PRAGMA table_info(slots)').all() as ReadonlyArray<{ name: string }>).map((c) => c.name);
  if (!slotColumns.includes('paused')) db.exec('ALTER TABLE slots ADD COLUMN paused REAL; ALTER TABLE slots ADD COLUMN paused_pids TEXT; ALTER TABLE slots ADD COLUMN paused_use REAL');
  // Batch work waits while anything else waits (`env.batch`).
  const lineColumns = (db.query('PRAGMA table_info(slot_line)').all() as ReadonlyArray<{ name: string }>).map((c) => c.name);
  if (!lineColumns.includes('batch')) db.exec('ALTER TABLE slot_line ADD COLUMN batch INTEGER NOT NULL DEFAULT 0');
  // Urgent work starts at once and is never paused.
  if (!lineColumns.includes('urgent')) db.exec('ALTER TABLE slot_line ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0');
  if (!slotColumns.includes('urgent')) db.exec('ALTER TABLE slots ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0');
};

const RECLAIM_EVERY_MS = 5_000;
/** A slot taken this recently may not show in the reading yet, so it counts as a whole thread on top of it. */
const JUST_TAKEN_SECONDS = 15;
const KEEP_SAMPLES_SECONDS = 24 * 3600;
const KEEP_OUTSIDE_SECONDS = 7 * 24 * 3600;
/** How often an agent's process is read: it is reaped by its SDK, so its figures stop at the last reading. */
const AGENT_READ_EVERY_MS = 10_000;
/** Below this a process is not worth asking the system where it runs. */
const WORTH_ASKING_PERCENT = 1;
/** Readings closer than this are measured from the one before, since `ps`'s times are in hundredths. */
const SHORTEST_WINDOW_SECONDS = 2;
/** Older than this, a reading is too old to say what is happening now: `%cpu` is used instead. */
const LONGEST_WINDOW_SECONDS = 120;
/** How old a reading of project work may be for the line to go by it. */
const READ_USE_EVERY_SECONDS = 5;
/** How long one reading may take (`readLight`'s cap): a process waits this long before it starts one beside another's. */
const READING_TAKES_AT_MOST_SECONDS = 30;
const PS_USE = ['ps', '-Ao', 'pid=,pgid=,%cpu=,time=,command='];

/** Whether `folder` is `root` or below it. Pure. */
const runsUnder = (folder: string, root: string): boolean => folder === root || folder.startsWith(`${root}/`);

/**
 * Which of `pids` have their working directory in `root` or below it, from the link Linux serves for each (`<proc>/<pid>/cwd`).
 * A process that ended since it was listed, or another user's, has no link this process can read, and is not counted.
 */
export const pidsRunningUnder = (pids: ReadonlyArray<number>, root: string, proc = '/proc'): ReadonlySet<number> =>
  new Set(pids.filter((pid) => {
    try {
      return runsUnder(fs.readlinkSync(path.join(proc, String(pid), 'cwd')), root);
    } catch {
      return false;
    }
  }));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM';
  }
};

const processStarted = (pid: number): string | null => {
  const r = Bun.spawnSync(['ps', '-o', 'lstart=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' });
  const started = r.stdout.toString().trim();
  return started === '' ? null : started;
};

const signal = (pids: ReadonlyArray<number>, sig: 'SIGSTOP' | 'SIGCONT'): void => {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch { /* Gone. */ }
  }
};

/** A held lock: what a connection that never waits inside SQLite throws when another holds it. */
const isHeldLock = (e: unknown): boolean => /database is locked|SQLITE_BUSY/i.test(e instanceof Error ? e.message : String(e));

/** A project's CPU limit on its facts. Make one per project and process: its state is the pool's and its process's. */
export const makeCpuLimiter = (facts: CpuLimiterFacts) => {
  const connections = new Map<string, Database>();

  const pool = (): Database => {
    const file = facts.poolFile();
    const open = connections.get(file);
    if (open !== undefined) return open;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file, { create: true });
    // The wait first: six processes opening the file at once had the journal setting fail as busy, and a holder that fails
    // lets its command run with no slot (2026-11-06).
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      applyPoolSchema(db);
      takeOldSettings(db);
    } catch (e) {
      db.close();
      throw e;
    }
    // NO WAIT INSIDE SQLITE after the open: the pool shares the project's one database, and a wait there holds this thread,
    // which may hold a transaction on another connection of the file (2026-11-01, `STORAGE.md`). A write that meets the
    // lock is tried again from a timer (`soon`), a look in the line skips a tick, and taking a slot tries again.
    db.exec('PRAGMA busy_timeout = 0;');
    connections.set(file, db);
    return db;
  };

  /** The old pool's settings (the limit, what a stop set aside), taken where this pool has none yet. */
  const takeOldSettings = (db: Database): void => {
    const from = facts.movedFrom?.() ?? null;
    if (from === null || !fs.existsSync(from)) return;
    const old = new Database(from, { readonly: true });
    try {
      if (old.query(`SELECT 1 FROM sqlite_master WHERE name = 'settings'`).get() === null) return;
      const insert = db.query('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const s of old.query('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>) insert.run(s.key, s.value);
    } finally {
      old.close();
    }
  };

  /** The old pool's slots whose holders are alive, read at most once a second: they count toward the limit until gone. */
  let oldHeld = { at: 0, n: 0, waiting: 0 };
  const heldInOldPool = (): { readonly n: number; readonly waiting: number } => {
    const from = facts.movedFrom?.() ?? null;
    if (from === null || !fs.existsSync(from)) return { n: 0, waiting: 0 };
    if (Date.now() - oldHeld.at < 1_000) return oldHeld;
    const old = new Database(from, { readonly: true });
    try {
      const slots = old.query(`SELECT 1 FROM sqlite_master WHERE name = 'slots'`).get() === null ? [] : old.query('SELECT holder, child FROM slots').all() as Array<{ holder: number; child: number | null }>;
      const line = old.query(`SELECT 1 FROM sqlite_master WHERE name = 'slot_line'`).get() === null ? [] : old.query('SELECT holder FROM slot_line').all() as Array<{ holder: number }>;
      oldHeld = { at: Date.now(), n: slots.filter((s) => alive(s.child ?? s.holder)).length, waiting: line.filter((w) => alive(w.holder)).length };
      return oldHeld;
    } finally {
      old.close();
    }
  };

  /**
   * THE OLD POOL RETIRES once no live process holds a slot or waits there: its history copied (`INSERT OR IGNORE`), then
   * the file renamed `.moved`, never deleted. Run from the reclaim; a held lock leaves it for the next.
   */
  const retireOldPool = (db: Database): void => {
    const from = facts.movedFrom?.() ?? null;
    if (from === null || !fs.existsSync(from)) return;
    const held = heldInOldPool();
    if (held.n > 0 || held.waiting > 0) return;
    const old = new Database(from, { readonly: true });
    try {
      const samples = old.query(`SELECT 1 FROM sqlite_master WHERE name = 'use_samples'`).get() === null ? [] : old.query('SELECT at, machine_cores, service_cores, project_cores, cpu_limit, top, held, waiting FROM use_samples').all() as Array<Record<string, number | string | null>>;
      const outside = old.query(`SELECT 1 FROM sqlite_master WHERE name = 'outside_steps'`).get() === null ? [] : old.query('SELECT hour, label, source, starts, last FROM outside_steps').all() as Array<Record<string, number | string | null>>;
      db.transaction(() => {
        const s = db.query('INSERT OR IGNORE INTO use_samples (at, machine_cores, service_cores, project_cores, cpu_limit, top, held, waiting) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const r of samples) s.run(r["at"]!, r["machine_cores"]!, r["service_cores"]!, r["project_cores"] ?? null, r["cpu_limit"]!, r["top"] ?? '', r["held"] ?? null, r["waiting"] ?? null);
        const o = db.query('INSERT OR IGNORE INTO outside_steps (hour, label, source, starts, last) VALUES (?, ?, ?, ?, ?)');
        for (const r of outside) o.run(r["hour"]!, r["label"]!, r["source"]!, r["starts"]!, r["last"]!);
      }).immediate();
    } finally {
      old.close();
    }
    for (const f of [from, `${from}-wal`, `${from}-shm`]) if (fs.existsSync(f)) fs.renameSync(f, `${f}.moved`);
    console.log(`[cpu slots] the pool moved into ${facts.poolFile()}; ${from} renamed .moved`);
  };

  /** A write nothing waits on: now, or on a held lock again from a timer every 20 ms, never waiting inside SQLite. */
  const soon = (what: string, write: () => void, triesLeft = 500): void => {
    try {
      write();
    } catch (e) {
      if (!isHeldLock(e)) throw e;
      if (triesLeft <= 0) {
        console.error(`[cpu slots] ${what}: the pool stayed locked for 10 s; not written`);
        return;
      }
      setTimeout(() => soon(what, write, triesLeft - 1), 20).unref?.();
    }
  };


  /** A setting stored in the pool, the project's own included (what its stop set aside). */
  const setting = (key: string): string | null => (pool().query('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
  const setSetting = (key: string, value: string | null): void => soon(`the setting ${key}`, () => {
    if (value === null) pool().query('DELETE FROM settings WHERE key = ?').run(key);
    else pool().query('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  });

  /** The processor threads this machine has. */
  const machineThreads = (): number => os.cpus().length;

  /** How many slots there are now. */
  const cpuLimit = (): number => {
    const stored = Number(setting('cpu_limit'));
    return Number.isInteger(stored) && stored >= 1 ? stored : facts.defaultLimit;
  };

  /** Changes the limit, for new work at once. Between 1 and the machine's threads. */
  const setCpuLimit = (limit: number): number => {
    const kept = Math.max(1, Math.min(machineThreads(), Math.trunc(limit)));
    setSetting('cpu_limit', String(kept));
    return kept;
  };

  let thisProcessStarted: string | null | undefined;
  let reclaimedAt = 0;

  /** Gives back slots whose process is gone, and takes dead processes out of the line. A reused pid is told by its start time. */
  const reclaimSlots = (now: number = Date.now()): number => {
    if (now - reclaimedAt < RECLAIM_EVERY_MS) return 0;
    reclaimedAt = now;
    const db = pool();
    let freed = 0;
    try {
      for (const s of db.query('SELECT id, holder, holder_started, child FROM slots').all() as ReadonlyArray<{ id: number; holder: number; holder_started: string | null; child: number | null }>) {
        const running = s.child !== null ? alive(s.child) : alive(s.holder) && (s.holder === process.pid || processStarted(s.holder) === s.holder_started);
        if (running) continue;
        db.query('DELETE FROM slots WHERE id = ?').run(s.id);
        freed += 1;
      }
      for (const w of db.query('SELECT id, holder FROM slot_line').all() as ReadonlyArray<{ id: number; holder: number }>) {
        if (!alive(w.holder)) db.query('DELETE FROM slot_line WHERE id = ?').run(w.id);
      }
      retireOldPool(db);
    } catch (e) {
      // A held lock leaves the rest for the next reclaim, a second away.
      if (!isHeldLock(e)) throw e;
    }
    return freed;
  };

  const NO_SLOT: Slot = { heldBy: () => undefined, release: () => undefined };

  /**
   * A thread is started under its caller's slot, and a heavy child under the one it was started with (`env.slotHeld`). What
   * they start shares it: waiting for another slot while holding one is how a limit of 1 would never finish.
   */
  const alreadyUnderASlot = (): boolean => !Bun.isMainThread || process.env[facts.env.slotHeld] === '1';

  /**
   * BATCH WORK GOES TO THE BACK OF THE LINE: a process started with `env.batch` set to `1` (and what it starts) waits while
   * anything else waits, and so does one start a caller marks `batch` (a re-check's compiles, started by a process whose
   * other work is not batch). The first project's full byte check recompiles every function, thousands of compiles over hours; in
   * the same first-come line its other compiles waited behind them.
   */
  const isBatchWork = (): boolean => process.env[facts.env.batch] === '1';

  interface Waiter {
    readonly label: string;
    readonly grant: (slot: Slot) => void;
    readonly refuse: (e: Error) => void;
  }

  /**
   * ONE LINE OF WAITERS PER PROCESS, whatever copies of this module it has evaluated. `bun --hot` evaluates a module again on
   * every reload, in the same process. With a map of its own, each copy took the line rows of this process it could not see
   * as waiters a reload had lost and deleted them: on 2026-11-11 at 06:02 UTC a version of the first project's service waited
   * for the slot to prepare it, its row was deleted by an older copy, and no version went live for 9 hours.
   */
  const shared = ((globalThis as { [k: symbol]: unknown })[Symbol.for(`${facts.name}.cpu-slots.line`)] ??= {
    waiting: new Map<number, Waiter>(),
    ticker: null,
    look: () => undefined,
  }) as { readonly waiting: Map<number, Waiter>; ticker: ReturnType<typeof setInterval> | null; look: () => void };
  const waiting = shared.waiting;

  /** Bound to the pool it came from: a test run's slot is in the live pool while its tests use their own. */
  const slotOf = (id: number, db: Database = pool()): Slot => ({
    heldBy: (child) => soon('a slot\'s process', () => {
      db.query('UPDATE slots SET child = ? WHERE id = ?').run(child, id);
    }),
    release: () => soon('a slot given back', () => {
      db.query('DELETE FROM slots WHERE id = ?').run(id);
    }),
  });

  /** Asks `lsof` for the working directories of `pids`. */
  const cwdOf = (pids: ReadonlyArray<number>): ReadonlyArray<string> => ['lsof', '-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'];

  /** Which pids of `lsof`'s answer (`cwdOf`) run in the project's folders. Pure. */
  const inProjectFrom = (lsof: string): ReadonlySet<number> => {
    const found = new Set<number>();
    let pid = 0;
    for (const line of lsof.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      if (line.startsWith('n') && runsUnder(line.slice(1), facts.projectRoot)) found.add(pid);
    }
    return found;
  };

  /** A light command run to its end, for the few callers that have to have the answer now. Refuses anything else. */
  const runLightNow: RunLightNow = (cmd, options) => {
    if (!facts.isLight(cmd)) throw new Error(`${cmd[0]} is not light, so it takes a slot: use startProcess`);
    const r = Bun.spawnSync([...cmd], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000, ...(options?.env === undefined ? {} : { env: options.env }) });
    return { code: r.exitCode, stdout: r.stdout.toString(), stdoutBytes: new Uint8Array(r.stdout), stderr: r.stderr.toString() };
  };

  /**
   * A light command's output, read without holding this thread: for the readings taken on a timer, in the process that
   * answers requests. Run with `runLightNow` every 2 s, `ps` and `lsof` held its event loop 1.0 to 1.5 s at a time on a busy
   * machine (2026-11-11). Refuses anything not light.
   */
  const readLight = async (cmd: ReadonlyArray<string>): Promise<string> => {
    if (!facts.isLight(cmd)) throw new Error(`${cmd[0]} is not light, so it takes a slot: use startProcess`);
    const proc = Bun.spawn([...cmd], { stdout: 'pipe', stderr: 'ignore' });
    const cap = setTimeout(() => proc.kill(), 30_000);
    try {
      return await new Response(proc.stdout).text();
    } finally {
      clearTimeout(cap);
    }
  };

  /** This process's group: the service's, for a process of the service. */
  const thisProcessGroup = (): number => Number(runLightNow(['ps', '-o', 'pgid=', '-p', String(process.pid)]).stdout.trim());

  /** This process's last reading's CPU times, for the next to measure from. */
  let lastReading: { readonly at: number; readonly times: ReadonlyMap<number, number> } | null = null;

  /** `ps`'s answer (`PS_USE`) measured from this process's reading before it, and the pids worth asking where they run. */
  const measure = (psText: string): { readonly ps: string; readonly busy: ReadonlyArray<number> } => {
    const now = Date.now() / 1000;
    const window = lastReading === null ? null : now - lastReading.at;
    const measured = usedSince(
      psText,
      window !== null && window >= SHORTEST_WINDOW_SECONDS && window <= LONGEST_WINDOW_SECONDS ? lastReading!.times : null,
      window ?? 1,
    );
    if (window === null || window >= SHORTEST_WINDOW_SECONDS) lastReading = { at: now, times: measured.times };
    const busy = measured.lines.split('\n').flatMap((line) => {
      const m = /^\s*(\d+)\s+\d+\s+([\d.]+)\s/.exec(line);
      return m !== null && Number(m[2]) >= WORTH_ASKING_PERCENT ? [Number(m[1])] : [];
    });
    return { ps: measured.lines, busy };
  };

  /**
   * WHICH OF THE BUSY PIDS RUN IN THE PROJECT'S FOLDERS, by how this system tells where a process runs. Linux serves each
   * process's working directory as a link, read in this process with nothing started (`pidsRunningUnder`). macOS has no such
   * link, so `lsof` is asked there. Asking `lsof` on Linux was the machine's whole load at 16:24-16:27 UTC on 2026-11-17:
   * 0.35 s for one pid on a quiet machine and 10 to 20 s on a busy one, 14 going at once (one per process waiting for a
   * slot), each a busy pid the next reading asked about; load 12.4 on 4 threads, 65-72% of it in the kernel.
   */
  const projectPids: {
    readonly now: (busy: ReadonlyArray<number>) => ReadonlySet<number>;
    readonly later: (busy: ReadonlyArray<number>) => Promise<ReadonlySet<number>>;
  } = process.platform === 'linux'
    ? { now: (busy) => pidsRunningUnder(busy, facts.projectRoot), later: async (busy) => pidsRunningUnder(busy, facts.projectRoot) }
    : {
        now: (busy) => (busy.length === 0 ? new Set<number>() : inProjectFrom(runLightNow(cwdOf(busy)).stdout)),
        later: async (busy) => (busy.length === 0 ? new Set<number>() : inProjectFrom(await readLight(cwdOf(busy)))),
      };

  /** What the machine, the service's group and project work are using now: over the time since this process last read it. */
  const useNow = (serviceGroup: number): ProjectUse => {
    const { ps, busy } = measure(runLightNow(PS_USE).stdout);
    const inProject = projectPids.now(busy);
    return readUse(ps, serviceGroup, (pid) => inProject.has(pid), facts.kinds);
  };

  /** `useNow`, read without holding this thread (`readLight`). */
  const useLater = async (serviceGroup: number): Promise<ProjectUse> => {
    const { ps, busy } = measure(await readLight(PS_USE));
    const inProject = await projectPids.later(busy);
    return readUse(ps, serviceGroup, (pid) => inProject.has(pid), facts.kinds);
  };

  /**
   * Reads what project work uses and stores it for the line, without holding this thread (`useLater`): one reading at a
   * time across every process of the pool, claimed in the pool before it starts.
   */
  const storeProjectUse = async (serviceGroup: number): Promise<ProjectUse> => {
    setSetting('project_use_reading', String(Date.now() / 1000));
    const use = await useLater(serviceGroup);
    setSetting('project_use', JSON.stringify({ at: Date.now() / 1000, cores: use.project }));
    return use;
  };

  /**
   * What project work uses, in threads, for the line: THE STORED READING, NEVER A READ OF THE SYSTEM HERE. The line's look
   * runs on the thread of whichever process waits, the one answering requests included, and `ps` plus `lsof` on a busy
   * machine take 10 s and more: read here, they held the API worker 10 to 14 s at a time whenever anything waited
   * (2026-11-17). The service stores a reading every tick (`holdToTheLimit`); with that one older than 5 seconds a waiting
   * process starts one of its own off the thread, unless another process started one in the last 30 seconds, and goes by
   * the last reading meanwhile. Only the live pool reads the system: a test's pool goes by what its test stored, or by the
   * count alone. None when there is none yet.
   */
  const projectUseNow = (): { readonly at: number; readonly cores: number } | null => {
    try {
      const stored = setting('project_use');
      const last = stored === null ? null : (JSON.parse(stored) as { at: number; cores: number });
      const now = Date.now() / 1000;
      if (facts.poolFile() !== facts.livePool || (last !== null && now - last.at < READ_USE_EVERY_SECONDS)) return last;
      if (now - Number(setting('project_use_reading') ?? 0) >= READING_TAKES_AT_MOST_SECONDS) {
        void storeProjectUse(Number(setting('service_group') ?? -1)).catch((e) => console.error(`[cpu slots] could not read project work's use: ${e instanceof Error ? e.message : String(e)}`));
      }
      return last;
    } catch (e) {
      console.error(`[cpu slots] could not read project work's use: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };

  /** Grants this process's waiters whose turn has come. */
  const lookInLine = (): void => {
    const db = pool();
    reclaimSlots();
    const stopped = facts.stopped();
    const using = waiting.size > 0 ? projectUseNow() : null;
    const granted = db.transaction(() => {
      // The old pool's live slots count too, until it retires (`retireOldPool`).
      const held = (db.query('SELECT COUNT(*) AS n FROM slots').get() as { n: number }).n + heldInOldPool().n;
      const justTaken = using === null ? 0 : (db.query('SELECT COUNT(*) AS n FROM slots WHERE taken > ?').get(Math.min(using.at, Date.now() / 1000 - JUST_TAKEN_SECONDS)) as { n: number }).n;
      // Nothing starts while a slot is paused for the limit: it resumes first, or it would wait behind newer work for good.
      const paused = (db.query('SELECT COUNT(*) AS n FROM slots WHERE paused IS NOT NULL').get() as { n: number }).n;
      const free = paused > 0 ? 0 : roomInThreads(cpuLimit(), held, justTaken, using?.cores ?? 0);
      const stoppedOnly = stopped ? 'AND even_when_stopped = 1' : '';
      type Row = { id: number; holder: number; label: string; urgent: number };
      const atOnce = db.query(`SELECT id, holder, label, urgent FROM slot_line WHERE urgent = 1 AND holder = ? ${stoppedOnly} ORDER BY id`).all(process.pid) as ReadonlyArray<Row>;
      const inTurn = db.query(`SELECT id, holder, label, urgent FROM slot_line WHERE urgent = 0 ${stoppedOnly} ORDER BY batch, id LIMIT ?`).all(free) as ReadonlyArray<Row>;
      const line = [...atOnce, ...inTurn];
      const out: Array<{ readonly line: number; readonly slot: number }> = [];
      for (const row of line) {
        if (row.holder !== process.pid) continue;
        // Ours and nobody waiting on it: a reload of this module lost the waiter, and it must not hold up the line.
        if (!waiting.has(row.id)) {
          db.query('DELETE FROM slot_line WHERE id = ?').run(row.id);
          continue;
        }
        db.query('DELETE FROM slot_line WHERE id = ?').run(row.id);
        const slot = Number(db.query('INSERT INTO slots (holder, holder_started, label, taken, urgent) VALUES (?, ?, ?, ?, ?)')
          .run(process.pid, thisProcessStarted ?? null, row.label, Date.now() / 1000, row.urgent).lastInsertRowid);
        out.push({ line: row.id, slot });
      }
      return out;
    }).immediate();
    for (const g of granted) {
      const w = waiting.get(g.line);
      waiting.delete(g.line);
      w?.grant(slotOf(g.slot));
    }
    if (stopped) {
      for (const [line, w] of [...waiting]) {
        if ((db.query('SELECT even_when_stopped AS e FROM slot_line WHERE id = ?').get(line) as { e: number } | null)?.e === 1) continue;
        db.query('DELETE FROM slot_line WHERE id = ?').run(line);
        waiting.delete(line);
        w.refuse(facts.refusal(w.label));
      }
    }
    if (waiting.size === 0 && shared.ticker !== null) {
      clearInterval(shared.ticker);
      shared.ticker = null;
    }
  };

  const look = (): void => {
    try {
      lookInLine();
    } catch (e) {
      // A held lock: the next look, 250 ms on, tries again. A slot must never fail the work waiting for it.
      if (!isHeldLock(e)) console.error(`[cpu slots] ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  shared.look = look;

  /**
   * A slot: at once if one is free and nobody is ahead, else when its turn comes. URGENT WORK starts at once, over the limit,
   * and is never paused for it: what a project runs to go live and to say whether it is healthy. At 22:12 UTC on 2026-11-11
   * the typecheck that gates a version waited in the same line as two slow steps, and no fix could go live. A caller says so
   * with `urgent`, and nothing inherits it.
   */
  const takeSlot = (label: string, options?: { readonly signal?: AbortSignal; readonly evenWhenStopped?: boolean; readonly urgent?: boolean; readonly batch?: boolean }): Promise<Slot> => {
    if (alreadyUnderASlot()) return Promise.resolve(NO_SLOT);
    // A pool that cannot be read is a refusal the caller can handle, never a throw past it.
    try {
      if (facts.stopped() && options?.evenWhenStopped !== true) return Promise.reject(facts.refusal(label));
    } catch (e) {
      return Promise.reject(e);
    }
    thisProcessStarted ??= processStarted(process.pid);
    return new Promise((resolve, reject) => {
      // Into the line; a held lock tries again from a timer, never waiting inside SQLite.
      const enter = (triesLeft: number): void => {
        let line: number;
        try {
          line = Number(pool().query('INSERT INTO slot_line (holder, label, since, even_when_stopped, batch, urgent) VALUES (?, ?, ?, ?, ?, ?)')
            .run(process.pid, label, Date.now() / 1000, options?.evenWhenStopped === true ? 1 : 0, isBatchWork() || options?.batch === true ? 1 : 0, options?.urgent === true ? 1 : 0).lastInsertRowid);
        } catch (e) {
          if (!isHeldLock(e) || triesLeft <= 0) return reject(e);
          setTimeout(() => enter(triesLeft - 1), 20);
          return;
        }
        waitInLine(line);
      };
      const waitInLine = (line: number): void => {
      const giveUp = () => {
        if (!waiting.delete(line)) return;
        soon('a waiter leaving the line', () => pool().query('DELETE FROM slot_line WHERE id = ?').run(line));
        reject(options?.signal?.reason instanceof Error ? options.signal.reason : new Error(`${label}: stopped while waiting for a CPU slot`));
      };
      waiting.set(line, {
        label,
        grant: (slot) => {
          options?.signal?.removeEventListener('abort', giveUp);
          resolve(slot);
        },
        refuse: reject,
      });
      options?.signal?.addEventListener('abort', giveUp, { once: true });
      look();
      // The ticker looks with the newest copy of this module.
      if (waiting.size > 0 && shared.ticker === null) shared.ticker = setInterval(() => shared.look(), 250);
      };
      enter(500);
    });
  };

  /** `work` under a slot, for work in a thread or in this process rather than a process of its own. */
  const withSlot = async <A>(label: string, work: () => Promise<A>): Promise<A> => {
    const slot = await takeSlot(label);
    try {
      return await work();
    } finally {
      slot.release();
    }
  };

  const poolNow = (): PoolNow => {
    const db = pool();
    reclaimSlots();
    const held = db.query('SELECT label, taken AS since, COALESCE(child, holder) AS pid FROM slots ORDER BY id').all() as PoolNow['held'];
    return {
      limit: cpuLimit(),
      threads: machineThreads(),
      held,
      stuck: stuckSlots(held, Date.now() / 1000),
      waiting: (db.query('SELECT label, since FROM slot_line ORDER BY urgent DESC, batch, id').all() as PoolNow['waiting']),
    };
  };

  /** Stores the project's reading, which is also the line's newest one, and the service's group, which the line reads by. */
  const recordUseSample = (s: Omit<UseSample, 'cpu_limit' | 'held' | 'waiting'>, serviceGroup: number): void => soon('a use sample', () => {
    const db = pool();
    const held = (db.query('SELECT COUNT(*) AS n FROM slots').get() as { n: number }).n;
    const waitingNow = (db.query('SELECT COUNT(*) AS n FROM slot_line').get() as { n: number }).n;
    db.query('INSERT OR REPLACE INTO use_samples (at, machine_cores, service_cores, project_cores, cpu_limit, top, held, waiting) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.at, s.machine_cores, s.service_cores, s.project_cores, cpuLimit(), s.top, held, waitingNow);
    db.query('DELETE FROM use_samples WHERE at < ?').run(s.at - KEEP_SAMPLES_SECONDS);
    setSetting('service_group', String(serviceGroup));
    setSetting('project_use', JSON.stringify({ at: s.at, cores: s.project_cores }));
  });

  const useSamplesSince = (since: number): ReadonlyArray<UseSample> =>
    pool().query('SELECT at, machine_cores, service_cores, COALESCE(project_cores, service_cores) AS project_cores, cpu_limit, top, held, waiting FROM use_samples WHERE at >= ? ORDER BY at').all(since) as ReadonlyArray<UseSample>;

  /** The platform's view of this limit (`project.ts` `CpuLimit`): the limit, and the newest reading in the last 10 minutes. */
  const asCpuLimit: CpuLimit = {
    limit: cpuLimit,
    newestUse: () => {
      const newest = useSamplesSince(Date.now() / 1000 - 600).at(-1);
      return newest === undefined ? null : { at: newest.at, cores: newest.project_cores, held: newest.held ?? 0, waiting: newest.waiting ?? 0 };
    },
  };

  // ---------------------------------------------------------------------- work outside a workflow step

  /** The file that started a process, from the first frame outside this module and the project's wrapper. Pure on its stack. */
  const startedFrom = (stack: string): string => {
    const own = new Set([path.basename(import.meta.path), ...facts.wrapperFiles.map((f) => path.basename(f))]);
    for (const line of stack.split('\n').slice(1)) {
      const file = /\(?((?:\/|[A-Za-z]:\\)[^():]+\.tsx?)(?::\d+)+\)?\s*$/.exec(line.trim())?.[1];
      if (file === undefined || own.has(path.basename(file))) continue;
      return facts.sourceOf(file.replaceAll('\\', '/'));
    }
    return 'unknown';
  };

  /** A process a step started, told its step by `env.stepRecord`: what it starts is that step's work. */
  const startedByAStep = (): boolean => Number(process.env[facts.env.stepRecord]) > 0;

  /**
   * WORK NO WORKFLOW STEP STARTED, recorded where it starts: a process is a step's when its caller passes the step's `usage`;
   * one started with none is stored here, by its label and the file that started it, and a page names each as a defect.
   */
  const recordOutsideStep = (label: string, source: string, at: number = Date.now() / 1000): void => {
    try {
      soon(`${label} outside a step`, () => {
        const db = pool();
        db.query(`INSERT INTO outside_steps (hour, label, source, starts, last) VALUES (?, ?, ?, 1, ?)
                  ON CONFLICT(hour, label, source) DO UPDATE SET starts = starts + 1, last = excluded.last`)
          .run(Math.floor(at / 3600) * 3600, label, source, at);
        db.query('DELETE FROM outside_steps WHERE hour < ?').run(at - KEEP_OUTSIDE_SECONDS);
      });
    } catch (e) {
      // The record never stops the work it records.
      console.error(`[cpu slots] could not record ${label} outside a step: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Each kind of work started outside a step since `since` (unix seconds), most started first. */
  const outsideStepsSince = (since: number): ReadonlyArray<OutsideStep> =>
    pool().query(`SELECT label, source, SUM(starts) AS starts, MAX(last) AS last FROM outside_steps WHERE hour >= ?
                   GROUP BY label, source ORDER BY starts DESC, label`).all(Math.floor(since / 3600) * 3600) as ReadonlyArray<OutsideStep>;

  // ---------------------------------------------------------------------- starting a process

  /**
   * THE ONE WAY TO START A PROCESS: `label` says what it is in a page's list. Waits for a slot unless the command is light,
   * runs it at low priority, and gives the slot back and reports what it used when it exits. The process is an ordinary
   * subprocess; killing it frees its slot.
   */
  const startProcess = async <In extends Bun.SpawnOptions.Writable = 'ignore', Out extends Bun.SpawnOptions.Readable = 'pipe', Err extends Bun.SpawnOptions.Readable = 'inherit'>(
    label: string,
    cmd: ReadonlyArray<string>,
    options: SpawnOptions<In, Out, Err>,
  ): Promise<Bun.Subprocess<In, Out, Err>> => {
    const { usage, signal: abort, evenWhenStopped, inLine, urgent, batch, ...spawn } = options;
    if ((usage === null || usage === undefined) && !startedByAStep()) recordOutsideStep(label, startedFrom(new Error().stack ?? ''));
    const light = facts.isLight(cmd);
    const waitForSlot = async () => {
      inLine?.(true);
      try {
        return await takeSlot(label, { ...(abort === undefined ? {} : { signal: abort }), ...(evenWhenStopped === undefined ? {} : { evenWhenStopped }), ...(urgent === undefined ? {} : { urgent }), ...(batch === undefined ? {} : { batch }) });
      } finally {
        inLine?.(false);
      }
    };
    const slot = light ? NO_SLOT : await waitForSlot();
    const env = {
      ...(spawn.env ?? process.env),
      ...FEW_THREADS_ENV,
      ...(light ? {} : { [facts.env.slotHeld]: '1' }),
      ...(usage?.record === null || usage?.record === undefined ? {} : { [facts.env.stepRecord]: String(usage.record) }),
    };
    let proc: Bun.Subprocess<In, Out, Err>;
    try {
      proc = Bun.spawn(['/usr/bin/nice', '-n', String(LOW_PRIORITY), ...cmd], { ...spawn, env } as Bun.SpawnOptions.OptionsObject<In, Out, Err>);
    } catch (e) {
      slot.release();
      throw e;
    }
    slot.heldBy(proc.pid);
    void proc.exited.then(() => {
      slot.release();
      const used = proc.resourceUsage();
      if (used !== undefined) usage?.add({ label, cpuSeconds: Number(used.cpuTime.total) / 1e6, peakBytes: used.maxRSS });
    });
    return proc;
  };

  /**
   * AN AGENT'S PROCESS: takes no slot, it spends its life waiting on the network, runs at low priority with what it starts,
   * and reports its CPU and peak size to its step. Node's own spawn, as an agent SDK expects of a process.
   */
  const startAgentProcess = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd?: string | undefined; readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal }, usage: UsageSink | null): ChildProcessByStdio<Writable, Readable, null> => {
    if (usage === null && !startedByAStep()) recordOutsideStep('agent', startedFrom(new Error().stack ?? ''));
    const child = spawnNode('/usr/bin/nice', ['-n', String(LOW_PRIORITY), options.command, ...options.args], {
      stdio: ['pipe', 'pipe', 'ignore'], env: { ...options.env, ...FEW_THREADS_ENV }, signal: options.signal,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    let cpu = 0;
    let peakBytes = 0;
    const read = () => {
      if (child.pid === undefined) return;
      const [time, rss] = runLightNow(['ps', '-o', 'time=,rss=', '-p', String(child.pid)]).stdout.trim().split(/\s+/);
      if (time === undefined || rss === undefined || time === '') return;
      cpu = cpuTimeSeconds(time);
      peakBytes = Math.max(peakBytes, Number(rss) * 1024);
    };
    const reading = setInterval(read, AGENT_READ_EVERY_MS);
    reading.unref();
    child.once('exit', () => {
      clearInterval(reading);
      const used: ProcessUsage = { label: 'agent', cpuSeconds: cpu, peakBytes };
      usage?.add(used);
    });
    return child;
  };

  // ---------------------------------------------------------------------- holding work already running to the limit

  /** Resumes every paused slot: at start, when everything is stopped (a stopped process cannot end), and on exit. */
  const resumeAll = (): void => {
    const db = pool();
    for (const s of db.query('SELECT id, paused_pids AS pids FROM slots WHERE paused IS NOT NULL').all() as ReadonlyArray<{ id: number; pids: string | null }>) {
      signal([...(JSON.parse(s.pids ?? '[]') as number[])].reverse(), 'SIGCONT');
      soon('a slot resumed', () => db.query('UPDATE slots SET paused = NULL, paused_pids = NULL, paused_use = NULL WHERE id = ?').run(s.id));
    }
  };

  const HOLDING = Symbol.for(`${facts.name}.cpu-slots.holdToTheLimit`);

  /**
   * HOLDS PROJECT WORK TO THE LIMIT WHILE IT RUNS, not only when it starts: every 2 seconds, from the CPU time used since the
   * reading before, a slot run in a process of its own is paused (SIGSTOP, its whole tree) while project work is over the
   * limit, newest first, and resumed (SIGCONT), oldest first, once what it used fits again (`pauseOrResume`). Nothing new
   * starts while one is paused (`lookInLine`). Run by one process of the project, on the live pool only; it replaces a copy an
   * earlier load of this module started.
   *
   * WHY: on 2026-11-07 at 03:20 UTC the limit was lowered to 2 and five readings in eighteen were over it, up to 4.7:
   * lowering the limit stopped nothing already running, and a slot is one thread while `bun test` used 2.1 and `tsc` 2.2.
   */
  const holdToTheLimit = (serviceGroup: number): void => {
    const holder = globalThis as { [HOLDING]?: ReturnType<typeof setInterval> };
    if (holder[HOLDING] !== undefined) clearInterval(holder[HOLDING]);
    if (facts.poolFile() !== facts.livePool) return;
    resumeAll();
    if (!(holder as { resumesOnExit?: boolean }).resumesOnExit) {
      (holder as { resumesOnExit?: boolean }).resumesOnExit = true;
      process.once('exit', () => { try { resumeAll(); } catch { /* The pool is gone with the process. */ } });
    }
    let before: { readonly at: number; readonly times: ReadonlyMap<number, number> } | null = null;
    // A tick still reading when the next is due is not overlapped: the next one skips.
    let reading = false;
    holder[HOLDING] = setInterval(() => {
      if (reading) return;
      reading = true;
      void tick().finally(() => {
        reading = false;
      });
    }, HOLD_EVERY_MS);
    // Reads the system without holding this thread (`readLight`), and stores what project work uses for the line, so the
    // line in this process never reads it itself (`projectUseNow`).
    async function tick(): Promise<void> {
      try {
        if (facts.stopped()) return resumeAll();
        const using = (await storeProjectUse(serviceGroup)).project;
        // Each slot's own use, from the CPU time its processes used since the tick before.
        const ps = await readLight(['ps', '-Ao', 'pid=,ppid=,time=']);
        const db = pool();
        const now = Date.now() / 1000;
        const times = new Map<number, number>();
        for (const line of ps.split('\n')) {
          const m = /^\s*(\d+)\s+\d+\s+(\S+)/.exec(line);
          if (m !== null) times.set(Number(m[1]), cpuSeconds(m[2]!));
        }
        const window = before === null ? null : now - before.at;
        const used = (pid: number): number => {
          const was = before?.times.get(pid);
          const t = times.get(pid) ?? 0;
          return window === null || window <= 0 ? 0 : (was === undefined || was > t ? t : t - was) / window;
        };
        before = { at: now, times };
        const slots = (db.query('SELECT id, holder, child, label, taken, paused, paused_use AS pausedUse FROM slots WHERE child IS NOT NULL AND child != holder AND urgent = 0').all() as ReadonlyArray<Omit<PausableSlot, 'use'> & { readonly holder: number; readonly child: number; readonly label: string }>)
          .filter((s) => alive(s.child))
          .map((s) => {
            const pids = processTree(ps, s.child).filter((pid) => pid !== s.holder && pid !== process.pid);
            return { ...s, pids, use: pids.reduce((sum, pid) => sum + used(pid), 0) };
          });
        if (window === null) return;
        const limit = cpuLimit();
        const { pause, resume } = pauseOrResume(limit, using, slots, now);
        for (const slot of slots.filter((s) => pause.includes(s.id))) {
          // Recorded before it is stopped: a held lock leaves it running for the next tick, never stopped with no record.
          try {
            db.query('UPDATE slots SET paused = ?, paused_pids = ?, paused_use = ? WHERE id = ?').run(now, JSON.stringify(slot.pids), slot.use, slot.id);
          } catch (e) {
            if (isHeldLock(e)) continue;
            throw e;
          }
          signal(slot.pids, 'SIGSTOP');
          console.error(`[cpu limit] paused ${slot.label} (${slot.pids.length} processes, ${slot.use.toFixed(1)} threads): project work ${using.toFixed(1)} of a limit of ${limit}`);
        }
        const slot = slots.find((s) => s.id === resume);
        if (slot === undefined) return;
        const row = db.query('SELECT paused_pids AS pids FROM slots WHERE id = ?').get(slot.id) as { pids: string | null };
        signal([...(JSON.parse(row.pids ?? '[]') as number[])].reverse(), 'SIGCONT');
        soon('a slot resumed', () => db.query('UPDATE slots SET paused = NULL, paused_pids = NULL, paused_use = NULL WHERE id = ?').run(slot.id));
        console.error(`[cpu limit] resumed ${slot.label} (used ${(slot.pausedUse ?? 0).toFixed(1)} threads): project work ${using.toFixed(1)} of a limit of ${limit}`);
      } catch (e) {
        console.error(`[cpu limit] could not hold work to the limit: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };

  return {
    setting, setSetting, machineThreads, cpuLimit, setCpuLimit, reclaimSlots, takeSlot, withSlot, poolNow,
    recordUseSample, useSamplesSince, asCpuLimit, startedFrom, outsideStepsSince, startProcess, startAgentProcess,
    runLightNow, thisProcessGroup, useNow, useLater, holdToTheLimit,
  };
};

export type CpuLimiter = ReturnType<typeof makeCpuLimiter>;
