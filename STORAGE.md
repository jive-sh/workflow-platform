# One database, behind one storage interface

Two requirements, both Alex's:

- **Storage behind an interface Convex can implement** (2026-11-13, through the Command Thread): every read and write the
  platform makes is an effect, so a remote store can answer it.
- **"the workflow platform should only have 1 [database]"** (2026-11-14): everything the platform keeps lives in one
  database.
- **"we need a platform that allows the definition of a generic workflow and then when defining the storage for a decomp
  workflow you're defining the schema for a decomp workflow"** (2026-11-16, through the Command Thread): a workflow's own
  data is declared with the workflow, through the platform. This replaces "the project keeps its own `decomp.db`", and
  with it the parts below that keep `decomp.db` apart; the design that follows from it is with Alex, and no file moves
  until he has answered.

Status, 2026-11-17: built, as approved, but for the parts named here. The interface is built (every store call an
effect). The platform's tables are in the project's one database (`decomp.db` in the first project): the step records,
tasks and input runs moved there live on 2026-11-17 at 01:12 UTC (`src/storage/move-store.ts`), Disk use's readings on
its first measuring after (`decomp-service/src/workflows/disk-use.ts`), the CPU limit's pool at 03:38 UTC (`cpu-limit/limiter.ts`),
and the engine's records at 04:01 UTC, 602,165 rows in 28 s (`decomp-service/src/workflows/move-engine-records.ts`,
`src/storage/move-store.ts` `moveEngineInto`); the project's schema is applied beside them. Each old file is kept, renamed
`.moved`. Two failures on the way, each now covered:

- Renaming the old pool made every read of it fail with "disk I/O error" from 03:38 to 03:56 UTC in the one process that
  had opened it with code a hot reload never replaces (threads, a timer set once per process): the records export, the
  status figures, and the line every reload's typecheck waits in, so no version went live. A restart of that process
  ended it. A file is renamed only where no process can still hold it from older code; the engine's move waits for the
  old runner, the only process that writes it.
- The engine's first copy stepped rowids from 0 by 20,000, and its ids are snowflakes near 2.5e17: it would never have
  ended. The copy now takes each chunk after the last rowid copied, inside SQLite, and its test uses snowflake ids. The git export, its files for large text and its day files are built
(`decomp-service/src/modules/db/records.ts`), and so are the prune of the logs and the listings
(`decomp-service/src/workflows/prune-logs.ts`) and the Fresh clone check's `Restored` step. Not built:

- **Two large values are still columns of the working database**, written as files only in the export:
  `rejected_entries.evidence` and `design_review_runs.figures`. Trial sources (by hash, `source_text_sha`) and park
  text (by address, `park-files.ts`) are files in the working database too since 2026-11-17 02:14 UTC, the rows keeping
  their hashes.
- **A park's class stays a column**: the metrics group and count parks by it in SQL.
- **An item's step outputs and check state are not yet generic platform tables**: decomp's `attempts`, `verdicts`,
  `proof_checks` and `near_misses` hold them, as the list below marks them split.

Each part below is marked **decided**, **proposed** or **replaced**.

## What the platform keeps today

| Data | Where (first project) | Written by |
|---|---|---|
| The engine's runs, activities and replies (`cluster_*`) | `local/db/decomp.db` (`workflows.db` until 2026-11-17), 325 MB | effect/cluster's `SqlMessageStorage`, in the job runner |
| Step records, per-item parts, undeclared writes, step files | `local/db/step-runs.db`, 64 MB | every process that runs a step, and the processes those start (`DECOMP_STEP_RECORD`) |
| Tasks and their notes | `local/db/step-runs.db` | the job runner and the API worker's routes |
| Agent claims (`agent_claims`), added 2026-11-22: one row per run that claims agents, its run and the run at its top, how many, when it started and ended, how it ended | `local/db/decomp.db`, beside the step records | every process that runs a workflow, as a run starts and as it ends (`steps.ts` `claimAgentsOrEnd`, `endClaims`) |
| Input runs (feature 3) | `local/db/step-runs.db` | the trigger |
| The CPU limit's pool: slots, line, use samples, settings, work outside a step | `local/db/decomp.db` (`cpu-slots.db` until 2026-11-17), 0.4 MB | every process of the project, tests and an agent's shell commands included, from before anything is installed |
| Each workflow's two limits (`workflow_budgets`) and its pause (`workflow_pauses`) | inside `decomp.db` | the API worker's routes, the stop button |
| The one spending limit (`spending_limit`, one row; none is 95%), added 2026-11-20 and not exported to `records/`, so a database rebuilt from them starts at 95% | inside `decomp.db` | the API worker's `POST /api/spending-limit` |
| The storage view's sizes | `local/db/disk-use.db`, 3 MB | the Disk use workflow |

## Why the files were split, and whether one file brings the problem back

From the code's comments and the commits that made each file:

- **`workflows.db`** (`decomp-service/src/modules/repo-paths.ts`): the engine runs explicit transactions every few seconds,
  and the Bun SQLite driver takes the write lock for each (`BEGIN IMMEDIATE`, even to read). In `decomp.db` they made the
  service's writes fail with "database is locked" about 167 times between 05:38 and 05:44 UTC on 2026-11-01. Two causes
  made that so: `decomp.db`'s connection fails at once on a held lock (`busy_timeout = 0`, `modules/db/impl.ts`, retried by
  `whenUnlocked`), and the engine's queries then scanned all 62,000 messages, 16 to 38 ms each, about 30 times a minute,
  until `engine-records.ts` added its indexes (2026-11-04).
- **`step-runs.db`** (commit 032666be, 2026-11-04, `storage/sqlite-store.ts`): "so a step's record never waits on a write
  lock of the project's database or the engine's".
- **`cpu-slots.db`** (commit c58fdeeb, 2026-11-06, `cpu-limit/limiter.ts`): so taking a slot never waits behind a write to
  `decomp.db`; and it must open on a fresh clone before anything is installed, from every process, a test naming a pool of
  its own (`DECOMP_CPU_SLOTS_DB`).

**Measured on 2026-11-14 at 23:59 UTC**, 60 s per file, taking each file's write lock for an instant every 50 ms (1,167 to
1,173 tries a file):

| File | Longest wait | Waits over 5 ms | 99th percentile |
|---|---|---|---|
| `workflows.db` | 4.4 ms | 0 | 0.2 ms |
| `step-runs.db` | 34.8 ms | 1 | 0.2 ms |
| `cpu-slots.db` | 27.4 ms | 2 | 0.2 ms |

So the lock contention that made the splits is not there today: it came from unindexed engine transactions and a
connection that fails on a held lock. One file brings it back only if either returns. **Decided**, to keep it away:

1. **Replaced (2026-11-17):** no connection to the one file waits inside SQLite (`busy_timeout = 0`), since a wait there
   holds the thread, and a transaction that thread holds on another connection then never finishes (2026-11-01). Each
   call that meets a held lock is tried again every 20 ms from a timer, yielding meanwhile: the stores (`storeCall`, 10 s),
   the pool (`soon` in `cpu-limit/limiter.ts`), and the engine, through a message and runner storage of the platform's own
   (`src/storage/engine-storage.ts`: effect/cluster's SQL ones, every call and their migrations retried, 30 s).
2. **Replaced (2026-11-16):** `decomp.db` is not merged, its fail-at-once connection staying on the project's own data.
   A workflow's data declared through the platform puts it in the platform's database; that connection's failing at
   once is then the thing to change.
3. A test of contention (`src/storage/contention.test.ts`, built): the engine, a step writer, the slot line and a project
   connection holding write transactions (5 ms every 100 ms, 500 ms every 10 s) on one file for a minute. On 2026-11-17:
   4,271 workflows, 3,055 step writes, 977 slots and 503 project transactions, none failed, the longest wait 530 ms (the
   500 ms hold). Its long hold was 800 ms until a GitHub runner waited 1,087 ms behind it, the hold and not the retrying;
   500 ms is still 14 times the live database's longest (35 ms). The 1 s bound holds each write and each of the engine's
   storage calls, its tries included (a span each, `engine-storage.ts`): 58,419 calls, the longest 519 ms. The engine's
   whole run of a workflow is its own round trip besides, through message delivery and 200 ms reply polls; it took 2,077 ms
   once on a GitHub runner, so only a stall, 5 s, is held against it. Its first draft had the project take the lock again the
   moment it let go, 95% of the time held, and starved every retrying writer; no project connection does that.
4. The engine's indexes stay (`ensureEngineIndexes`), and a test fails if an engine query scans its messages.
5. The pool still opens from Bun alone: the file and its tables need nothing installed.

## The interface (built)

One interface, `WorkflowStorage` (`src/index.ts`), with one part per concern, every method an effect that fails with
`StorageError` (`src/storage/storage-error.ts`):

```ts
interface WorkflowStorage {
  readonly stepRecords: StepRecords;   // each method: (...) => Effect.Effect<A, StorageError>
  readonly tasks: TaskStore;
  readonly inputs: InputRecords;
  readonly engine: EngineRecords;      // reads of the engine's own records
  readonly budgets: LimitStore;        // each workflow's two limits, read
}
```

- **A write that fails never fails what it records**: a step's record (`steps.ts` `recorded`) and a run's outcome
  (`tasks.ts` `engineWrite`) are said in the log and the step goes on; a read that fails holds a run where it is (limits
  unread: no stand-down, the Pick and the agent step wait) or answers 503 on a page.
- **Callers outside an effect** (a heartbeat, an agent's usage as it arrives, a compile a step's process reports) run the
  store's effect at once and do not wait for it (`Effect.runFork`); a test, the one runtime boundary that does, runs it
  with `Effect.runSync`.
- The engine's own writes stay effect/cluster's (`MessageStorage`): a Convex store needs its own, which the engine is built
  to take. A project still writes the limits with its own statements, and keeps its pauses.
- **Not behind it (proposed):** the CPU limit's pool. It is this machine's state, read every 250 ms, and a project's setup
  opens it before `effect` is installed; a remote store can neither be reached then nor answer at that rate. The disk sizes
  wait for the 2026-11-16 design: they are the Disk use workflow's own data.
- The pure parts (queue order, buckets, views' arithmetic) stay pure and take the rows the effects read.

## Every table: whose it is, and how a new environment gets it back (step 1, proposed)

Alex approved on 2026-11-16 (through the Command Thread): the platform owns the item lifecycle in its one database (items
and their state, each step's output per item, each check's outcome, reason, input fingerprint, retries and state
changes); the implementer defines its item schema, its steps' and checks' logic and their payload fields, stored in the
same database. And: "cloning the project then initializing from the cloudflare archive is enough to restore the project
in a new environment."

Alex approved on 2026-11-17 (through the Command Thread) how: the platform's SQLite database stays in `local/` as the
working copy while the service runs locally; its durable tables are exported as text files into git, as decomp's
`records/` export is, committed by the hourly Records commit; a fresh clone rebuilds the database from them. The engine's
in-flight messages and locks are not committed, and a fresh clone starts them clean.

Each table below is one of:

- **generic**: the platform holds it the same way for every workflow;
- **implementer**: the decomp project's item schema, or a step's or check's payload;
- **split**: a generic row (an item's step output or check state) with an implementer payload;
- **regenerable**: derived from what a new environment has (the R2 inputs, the code, the tables restored first), a cache,
  or state that only means something while a process runs.

Every durable table is restored from git and every other is regenerated, so none is left lost. The R2 archive restores
no table: it holds `local/inputs/` (the game's files and the guest memory dumps), which the regenerated tables are made
from.

And restored by one of:

- **git**: the text export, committed hourly (today `decomp-service/records/`). *Today* marks the 14 tables exported now;
  *proposed* marks one that is lost on a clone today and joins the export.
- **regenerated**, by the job or workflow named, on the first start or its first run, or started clean.

Read on 2026-11-17 at 00:40 UTC from `local/db/`: `decomp.db` has 130 tables (and SQLite's own `sqlite_sequence`); the
platform's files have 19. Row counts are from then.

### Restored from git: items, checks, limits and requests

| Table | Rows | What it holds | Whose | Today |
|---|---|---|---|---|
| `subjects` | 1 | the binary under reconstruction, by hash | implementer | today |
| `toolchains` | 5 | the compiler that decides exactness, by the hash of `cl.exe` and the flags | implementer | today |
| `current_config` | 1 | the subject and compiler in force | implementer | today |
| `gate_runs` | 5 | each run of the gate: the prover | implementer | today |
| `functions` | 7,452 | the decomp item schema: one row per function, its extent (names regenerated by the names job) | implementer | today |
| `function_pieces` | 2,121 | each function's exception-code pieces, part of its item | implementer | today |
| `jump_places` | new 2026-11-24 | each place inside a function another function's code jumps to, which the address book names; Discovery derives it again, but a rebuilt book must hold it before Discovery's first turn | implementer | today |
| `rejected_entries` | 258 | addresses shown not to be functions, with the decode as evidence | split | today |
| `attempts` | 7,424 | a step's output per item: `va` the item, `source_sha` the payload (text in `records/sources/`) | split | today |
| `verdicts` | 7,365 | the gate's check of each attempt: `exact` and `detail` are the generic outcome and reason | split | today |
| `proof_checks` | 6,832 | each proof's check: outcome, reason, `inputs_sha` (the platform's input fingerprint), `decided_at`, `sent_at` generic; `checks`, `symbols` payload | split | today |
| `piece_checks` | 1,644 | each piece's check: outcome generic, bytes and fault payload | split | today |
| `near_misses` | 714 | a parked item: state and who parked it generic; source, eliminations and note payload | split | today |
| `declaration_conflicts` | 64 | a note one item's agent filed about another's declaration, with evidence | split | today |
| `probe_costs` | 10,874 | compiles each probe cost: a step's output per item | split | today |
| `tasks` | 17,632 | every task: a workflow and its item; where its list puts it (`listed`, `listed_at`) is left out, since every reading of the list rewrites it, the first after a start included | generic | proposed |
| `task_notes` | 33,345 | every task's append-only notes: outcomes, reopens, new input, holds, releases | generic | proposed |
| `workflow_budgets` | 8 | each workflow's agents' limit and run limit, as Alex set them | generic | proposed |
| `workflow_settings` | 0 | the retention settings set on the page, on the app, a workflow or a step, with when | generic | proposed |
| `workflow_pauses` | 0 | each workflow's pause and why | generic | proposed |
| `settings` (cpu-slots) | 4 | `cpu_limit`, and Stop everything's `stopped` and `last_stop`; `service_group` and `project_use` are regenerated | generic | proposed |
| `requests` | 8 | what Alex has asked of the system, with each one's check | generic | proposed |
| `workflow_requests` | 42 | runs asked for over HTTP, and when each started | generic | proposed |
| `browser_replacements` | 88 | an item of Browser replacements: its kind, an agent's spec for its check, its tries | split | proposed |
| `replacement_claim_reviews` | 15 | an agent's review of a replacement's declared difference | split | proposed |
| `check_verdicts` | 234 | an agent's verdict on each subject of a check suite (Judge differences) | split | proposed |
| `windows_call_verdicts` | 185 | an agent's verdict on a Windows call's differences | split | proposed |
| `windows_call_work` | 1,690 | each Provide Windows call run's outcome on its call | split | proposed |
| `browser_stop_work` | 2 | each Fix browser stop run's outcome on its stop | split | proposed |
| `build_fix_work` | 5 | each Fix build run's outcome on its item | split | proposed |
| `design_findings` | 111 | each design-review finding, its owner and whether it is closed | split | proposed |

### Restored from git: history (all proposed)

Rows that record what happened, which nothing can re-derive. Each file is ordered by its key, as `records/` is, so an
hour's commit adds the new rows and changes no old line. Built (2026-11-17): the largest are one file per UTC day of
their time column (`records/<table>/<day>.jsonl`): `step_runs` alone was 82 MB as one file, near GitHub's 100 MB a file,
and its busiest day (2026-11-11, the Decompile loop) is 30 MB. The logs among them keep 30 days ("Rows: needed, log or
cache", below); the rest keep every row. Sizes are as stored now; the export is text, and larger.

| Table | Rows | What it holds | Whose |
|---|---|---|---|
| `step_runs` (step-runs) | 154,057 | every step run: time, outcome, reason, spend, CPU | generic |
| `step_functions` (step-runs) | 53,419 | each item's part of a batch step | generic |
| `undeclared_writes` (step-runs) | 1,480 | files written that no step declared, by hour | generic |
| `cleared_but_listed` (step-runs) | 0 | a test that passed an item its list still held | generic |
| `job_runs` | 263,055 | the scheduler's ledger: every turn of every job, and how it ended | generic |
| `agents` | 23,216 | every agent that registered: its workflow, step and when | generic |
| `agent_requests`, `agent_transcripts`, `round_token_splits` | 138,478, 1,522, 63 | every agent request's tokens, read from transcripts this machine alone holds | generic |
| `usage_readings` | 1,539 | the account's weekly and five-hour use, as read | generic |
| `use_samples`, `outside_steps` (cpu-slots) | 358, 180 | the CPU limit's readings, and heavy work started outside a step | generic |
| `queue_counts` | 60 on 2026-11-17 | each workflow's tasks per bucket over time, a row where a count moved, written when its queue may have changed (`queue-counts.ts`): the dashboard's queue bars and chart | generic |
| `disk_sizes`, `disk_owned` (disk-use) | 8,530, 20,833 | each measuring of the disk, by path and by owner (the newest is regenerated by Disk use) | generic |
| `funnel_history` | 793 | the funnel's counts over time | generic |
| `request_checks` | 259 | each check of each request, and its output | generic |
| `fresh_clone_checks` | 12 | each Fresh clone check | generic |
| `design_review_runs`, `design_review_files` | 21, 12,601 | each design review and the files it read | generic |
| `trials` | 6,075 | every trial compile of an agent's source on an item: a step's output per item. 201 MB stored, 160 MB of it the subject's and the compile's listings, which a compile regenerates: exported without them (as `functions` is without its names), its 31 MB of source in `records/sources/` by hash as the attempts' is | split |
| `notes_shown` | 1,292 | which notes each agent brief showed, to measure their yield | split |
| `composition_runs` | 642 | each composition proof run and its figures | split |
| `conversion_gates` | 11 | each check of the converter | split |
| `wasm_builds`, `wasm_unit_compiles` | 483, 364 | each browser build and each unit compile | split |
| `browser_runs`, `browser_run_functions`, `browser_run_speeds` | 997, 227, 4,852 | each browser run: how far it got, where it stopped, what it called and how fast | split |
| `windows_call_inventories` | 2,509 | each build's Windows calls needed and provided | split |
| `byte_coverage_reports` | 48 | each byte-coverage check's figures | split |
| `stale_proof_counts` | 36 | how many proofs were stale, over time | split |
| `gate_batches` | 51,034 | each batch of the compile pool: units, waits, compile time | split |

### Regenerated

| Table | Rows | Regenerated by |
|---|---|---|
| `cluster_messages`, `cluster_replies` (workflows) | 296,959, 296,926 (36 messages unfinished) | started clean: a fresh clone has no run in flight. Two readers take past step results from them (a claim about another file, `other-file-claims.ts` `agentReplies`, and Discovery's corrections not yet handed on, `discovery.ts` `unhandedCorrections`); those results move to the platform's step output per item, which git restores |
| `input_runs` (step-runs) | 92 | each workflow's trigger: with no success recorded, each runs once on its inputs |
| `slots`, `slot_line` (cpu-slots) | 0, 0 | nothing: a slot means a running process, and a new environment has none |
| `cluster_locks`, `cluster_runners`, `cluster_migrations` (workflows) | 300, 1, 3 | started clean, by the engine as the job runner starts |
| `migrations` | 159 | the database's migrations (`modules/db/schema.ts`), as the service starts |
| `unreferenced_import_slots` | 14 | its migration, which writes the 14 rows |
| `claims` | 19,136 | nothing: a claim is a lease that expires, and no agent holds one in a new environment |
| `subject_comp_ids`, `guest_modules`, `guest_exports`, `import_slots`, `import_bindings`, `import_dumps`, `crt_identifications` | 10, 56, 11,591, 255, 736, 2, 376 | the subject module (`modules/subject`) and Name imports, from the subject's bytes and the guest dumps in the R2 inputs |
| `com_call_sites` | 9,844 | Find DirectX calls, from the subject and the inventory |
| `library_import_references` | 114 | Name imports (`modules/import-names`) |
| `gap_scans`, `residue_tables`, `inventory_audits`, `function_closability`, `string_references` | 1,476, 520, 2,151, 7,452, 864 | Discovery and Closability, from the subject and the inventory |
| `globals`, `global_references`, `global_reference_refusals`, `global_library_symbols`, `global_library_refusals`, `global_pointer_candidates`, `global_deferrals`, `globals_pointer_coverage` | 8,762, 22,661, 0, 335, 57, 15,134, 28,343, 2 | Map globals |
| `withheld_names`, `withheld_name_candidates` | 13, 25 | the names job |
| `function_shapes`, `callee_assertions`, `proven_call_targets` | 5,785, 6,979, 15,771 | the proofs' backfill, from the proven attempts |
| `proof_relocations`, `stand_in_targets`, `composition_contributions` | 40,943, 261, 2,536 | Composition proof, from the proofs' objects (contributions are the newest run's only) |
| `reverse_pop_sites` | 8 | its background check, from the proofs |
| `lever_sweeps`, `lever_compiles` | 6,705, 40,465 | the lever sweep: an empty table means it sweeps every banked source again; what a sweep proves or banks is in `attempts` and `near_misses` |
| `lever_candidates`, `assembler_rows` | 4,840, 7,200 | the lever ranking, from the parks |
| `function_notes` (and its 5 full-text tables), `function_signatures` | 246,116, 7,439 | the notes step, from the parks and the proofs' headers |
| `digest_checks`, `compiler_outputs` | 9,785, 1,144 | the compiles that write them: they are caches of a compile's result, 357 MB of it `digest_checks` |
| `port_files`, `port_shared_globals`, `port_shared_names`, `port_shared_objects`, `port_shared_types`, `port_stranded_literals`, `port_undefined_data` | 2,542, 575, 580, 2,528, 301, 0, 38 | the portable generation (Convert for browser), which rewrites them whole |
| `conversion_units`, `conversion_checks` | 2,635, 6,883 | Convert for browser and Conversion check, which checks every function again |
| `wasm_units`, `wasm_build_failures`, `wasm_build_imports`, `near_miss_units` | 2,637, 294, 159,079, 206 | Build and link |
| `boot_path_functions`, `boot_path_reached` | 1,043, 1,874 | Browser run, from the newest run |
| `replacement_checks`, `check_suites`, `check_planted_bugs` | 4,135, 2, 158 | Recheck replacements, the suites' hashes, Planted bugs |
| `windows_calls`, `windows_call_coverage`, `windows_call_checks`, `windows_generator_faults` | 99, 99, 134, 3 | Windows calls |
| `windows_case_answers`, `windows_case_unanswerable` | 396, 381 | asking Wine again: a cache of its answers |
| `phase_work`, `phase_gaps`, `health_figures` | 8, 6, 1 | Declared work, the funnel, Health figures |
| `request_owners` | 7 | Request checks, from each owner's records |
| `dashboard_tabs` | 781 | the dashboard, as each tab loads |

### No writer and no reader: to drop

`call_target_reports` (65 rows), `deploy_checks` (4), `service_instances` (2) and `working_on` (1): no code writes or reads
them now, so a new environment needs none of them.

### Large values: which become files, and how each file is named (proposed)

Alex, 2026-11-17 (through the Command Thread): "Big blobs of text are supposed to be files and then you just store the
reference to the file in the DB", and "why should the hash be the key? That's not always the case. It's task dependent
is it not?" So each column holding large text names its file one of three ways:

- **by content hash**, for immutable versions whose history matters or that rows share (as `attempts.source_sha` and
  `records/sources/` are now);
- **by what it is** (a function's address, a run's id), for a value with one current version, or one people browse: git
  keeps that file's history;
- **not stored**, for anything a job regenerates.

A column is listed here when one of its values is over 8 KB, or when the Command Thread named it. Sizes were measured on
2026-11-17 at 00:50 UTC: the column's total, its largest value, and its rows.

| Column | Total | Largest | Rows | Named | Why |
|---|---|---|---|---|---|
| `digest_checks.emitted_listing` | 180 MB | 142 KB | 9,785 | not stored | the compile's listing: compiling the source again gives it |
| `digest_checks.subject_listing` | 169 MB | 126 KB | 9,785 | not stored | the subject's listing of the function: disassembling the subject gives it |
| `trials.emitted_listing`, `trials.subject_listing` | 83 MB, 79 MB | 142 KB, 126 KB | 6,075 | not stored | as for `digest_checks` |
| `trials.source` | 31 MB | 361 KB | 6,075 | content hash, in `records/sources/` | every trial is an immutable version an agent wrote, and `source_sha` is already its text's hash (50 of 50 checked) |
| `near_misses.source` | 11 MB | 368 KB | 714 | by the function: `records/parks/<address>.cpp` | a park is one row per function, replaced in place, and read by people; only 80 of 661 share text with a trial |
| `near_misses.eliminated`, `.note`, `.blocked_class` | 4.2, 1.5, 0.9 MB | 71, 33, 21 KB | 714 | by the function: `records/parks/<address>.md`, the three as one file | the park's own notes, one current version, read with its source |
| `lever_sweeps.replaced_source` | 6.3 MB | 84 KB | 6,705 | not stored | the park's source before the sweep replaced it: that is the park file's previous version, which git keeps (879 rows hold only 427 texts) |
| `rejected_entries.evidence` | 0.9 MB | 90 KB | 258 | by the address: `records/rejected/<address>.txt` | one decode per address, written once and read by whoever doubts the rejection |
| `conversion_checks.differences` | 3.0 MB | 956 KB | 6,883 | by the function, in `local/` only | the newest check's differences per function; Conversion check writes them again |
| `function_shapes.shape`, `.coarse_shape` | 10.5, 2.6 MB | 59, 17 KB | 5,785 | not stored as a file | derived from the proofs, and queried by its text to group families; the working copy keeps it |
| `check_planted_bugs.unit` | 0.7 MB | 40 KB | 158 | not stored | Planted bugs writes each unit again from its clean source |
| `compiler_outputs.output` | 1.2 MB | 15 KB | 1,144 | content hash, in `local/` only | rows already share it by hash (many compiles fail alike); a compile gives it again |
| `input_runs.result` | 0.1 MB | 87 KB | 92 | by the workflow, in `local/` only: its newest result | the result that stands until its inputs change; the run before it is a log |
| `design_review_runs.figures` | 0.9 MB | 44 KB | 21 | by the run: `records/design-reviews/<run>.json` | each review's figures, written once |
| `cluster_replies.payload` (workflows) | 138 MB | 396 KB | 297,103 | not a file: pruned once its run has ended | effect/cluster stores it inline (`SqlMessageStorage`); an ended run's replies are needed only by the two readers above, whose results move to the platform's step outputs |
| `lever_compiles.diff` | 27.5 MB | 2 KB | 40,465 | not stored as a file | each diff is under 2 KB, and the table is the sweep's cache (below) |
| `function_notes.text` | 18.5 MB | 0.6 KB | 246,116 | not stored as a file | 246,116 short lines, 75 bytes on average: a full-text index the notes step rebuilds, 70 MB with its index |

Two of the sizes the Command Thread named are not large values:

- `agent_requests` (61 MB) stores no request body: 19 MB is the transcript's path repeated on every request, and 28 MB
  its index. It becomes a reference to its `agent_transcripts` row.
- `cluster_messages` (100 MB) holds no payload over 133 bytes: its size is ids, trace ids and indexes, one row per
  message. It is pruned with its replies.

### Rows: needed, log or cache (proposed)

- **Needed**, kept whole: every table under "Restored from git: items, checks, limits and requests", but for the tasks
  that are runs (below); and `trials` (an agent is shown a function's earlier trials), `funnel_history` (the funnel's
  chart, 793 rows) and `migrations`.
- **A run's records**, kept as long as its steps keep them: set once on the app (`WorkflowProject.settings`), over the
  platform's 7 days, and overridable on any workflow or step below it (decided by Alex, 2026-11-21: "time based retention
  is a good idea ... i think 7 days sounds reasonable"; `src/settings.ts`, `src/retention.ts`): `step_runs` and
  `step_functions` of each finished run, and the task, with its notes, of each run of a workflow whose tasks are its runs,
  but each step's newest runs however old, 10,000 where nothing sets it (`keepAtLeastRuns`; Alex, 2026-11-22: "we
  shouldn't lose run data in that case", "10k runs"), and each such workflow's newest tasks the same way. Both are also set
  on the page while the app runs, on the app, a workflow or a step, in `workflow_settings` (one row a level and setting,
  its value and `changed_at`; the project's table, restored from git with `workflow_budgets`), a stored value winning over
  the code's at its level. An item's task is the work's state and is never deleted. No app runs the deletion: the platform's own workflow
  Retention does, hourly unless the app sets its schedule, its one step recording what it deleted
  (`src/system-workflows.ts`; Alex, 2026-11-22: "not a bespoke workflow that every implementation must define"). The
  export drops what the database no longer has. Records from before versions were kept take their workflow's first recorded version
  (`version_backfills` records each fill).
- **Log**, pruned after 30 days in the working copy and in git, the newest row of each subject kept whatever its age:
  `job_runs`, `agents`, `agent_requests`, `agent_transcripts`, `round_token_splits`, `usage_readings`, `use_samples`,
  `outside_steps`, `undeclared_writes`, `cleared_but_listed`, `disk_sizes`, `disk_owned`, `request_checks`,
  `fresh_clone_checks`, `design_review_runs`, `design_review_files`, `notes_shown`, `composition_runs`, `conversion_gates`,
  `wasm_builds`, `wasm_unit_compiles`, `browser_runs`, `browser_run_functions`, `browser_run_speeds`,
  `windows_call_inventories`, `byte_coverage_reports`, `stale_proof_counts`, `gate_batches`; and the engine's
  `cluster_messages` and `cluster_replies` of every run that has ended.
- **Cache**, never exported, prunable at any time: `digest_checks`, `compiler_outputs`, `lever_sweeps`, `lever_compiles`,
  `lever_candidates`, `assembler_rows`, `function_notes` (and its 5 full-text tables), `function_signatures`,
  `windows_case_answers`, `windows_case_unanswerable`.
- **Derived**, needed while the service runs, never exported: the rest of "Regenerated".
- **Runtime**, needed only while a process holds it: `slots`, `slot_line`, `claims`, `cluster_locks`, `cluster_runners`.
- **Agent claims** (`agent_claims`, proposed: history while its run goes, then a run's record): an open row is a run holding
  an agent, counted only while the run at its top is unfinished in the engine, so a clone with no run in flight starts with
  none counting; an ended row is a run's record like its step records. Neither retention nor the export takes it yet: its
  rows stay in the working database. (`decomp.db`'s `claims` above is another thing: the project's lease on a function.)
- **Dead**: the 4 tables to drop.

### What follows, not yet decided

- The 30 days a log keeps is a proposal: with it, git holds about a month of each; without it, every row. The largest
  kept whole is `task_notes` (14 MB); `step_runs` keeps its runs' 7 days.
- The Fresh clone check asserts it once the list is approved: each git table's rows equal the export's manifest after
  the rebuild, and each regenerated table is filled by its job after the first start. Records commits owns the check's
  clone step; its assertions are agreed with it then.

## One file (replaced: the project's database)

**Replaced (2026-11-17, Alex: "the workflow platform should only have 1"):** the one file is the project's database,
`decomp.db` in the first project, and the engine's records move into it rather than the rest into the engine's file. The
engine's move waits for the old job runner to hand its shards over in the old file (`engineFileFree`: no other runner's
lock refreshed in the last 60 s), then copies every `cluster_*` table by rowid, its locks and runners left to start clean,
and renames `workflows.db` `.moved`; only then does the new runner's engine start, on `decomp.db`.

## Moving the rows, live (proposed)

Each store moves on its own, in this order: limits and pauses, sizes, input runs, step records and tasks, the CPU pool.

1. The new version opens the platform file for that store; on its first open, in one transaction, it copies the old
   file's rows (`ATTACH`, `INSERT OR IGNORE`) and records the copy with the highest id copied.
2. A process still on the old version, through a handover of up to 600 s, keeps writing the old file. A catch-up copy of
   rows above the recorded id runs once no process of the old version is left (the next runner start), keyed by primary
   key so nothing is copied twice. Ids in the new file start above the old file's highest plus a margin, so a late old row
   and a new row never share one.
3. The pool moves last and at one instant: a slot held in the old pool is invisible to the new, so both pools are read
   for the count of slots held until no holder of an old slot is alive.
4. The old file is renamed `.moved` only after its last catch-up copy, and deleted by Alex's yes, never by the move.

## Not decided

- Whether disk sizes stay with Disk use's owner: the Records commits thread owns `upkeep.ts` and `modules/db/*` now.
