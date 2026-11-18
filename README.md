# @jive-sh/workflow-platform

Durable workflows on Effect's workflow engine (`effect/workflow`), where every step of every run is measured and every
item a workflow works on is a task in a queue.

A project defines its workflows here and supplies only what it alone knows: its files, its process runner, its words for
items. The platform does the rest the same way for every workflow:

- **One way to define a workflow and its steps.** Each step says whether it uses an agent, what it may write, and which
  step can follow it. Nothing else defines a step.
- **Every step is measured, never self-reported.** Time, tokens, CPU (its own and its child processes'), peak memory,
  files written and compiles go on one record per step run, per item.
- **Every item is a task**, with an append-only log of notes and a bucket the platform derives: queued, running, waiting,
  stuck, held or done. A workflow declares its items and each run's outcome; the queue order, the stuck rule (over 10 runs
  with no success) and the waits are the platform's.
- **Waiting is event-driven.** A Pick with nothing to claim waits for an event that can change that (a note, a new item,
  a run ending, a budget change) and never polls.
- **A run limit on every workflow, and an agents' limit where it has agent steps.** Every start of every workflow, however it
  starts (a timer, its inputs changing, its queue, a request), passes its run limit (`steps.ts` `gatedExecute`): a new run
  starts only while fewer are going, 0 starts none, and none set is no limit, or for a workflow with an agent step and a list
  of work its agents' limit. That kind of workflow also keeps its run limit's number of runs going, and at most its agents'
  limit of them are in an agent step at once: a run at an agent step with no agent free waits there, its task kept and its
  record saying so, until a limit is set. At 0 agents nothing gets past a first agent step. Setting either limit
  (`runPlanChanged`) has the run planner plan again at once. The run limit is the one way to stop a workflow: at 0 no run
  of it starts, and a run already going ends before it takes on more work (`steps.ts` `standDownIfSurplus`). In a workflow
  its budget keeps going that is before an agent step: the run still picks and tests with no agent, and ends at a Pick
  that finds nothing. In any other it is before a Pick, before an agent step, or at its first step when the engine
  resumes it after a restart. A step between those still runs, so what an agent step just made is checked and recorded.
  There is no pause beside it.
- **Where work flows between workflows, from declarations and records.** A workflow names the ones whose results it works
  on (`fedBy`); new input one gives another (`giveNewInput`) and the waits its list names are recorded. The view turns them
  into a DAG's edges (`views/workflow-flows.ts`): feeds, sends back (to one upstream), gives input, waits on.
- **Each queue's counts, kept current.** When a queue may have changed (a wake of its Picks, or a Pick claiming an item),
  the process that runs the workflows counts it within 5 seconds and stores each bucket's count where it moved
  (`queue-counts.ts`, `queue_counts`). A page reads the newest rows and their history and never counts.
- **A page read from the records at each request.** Every workflow with its limits, its queue and where work goes between
  them is a few small readings (`platform.view`, under 100 ms for 52 workflows and 166,000 step records); one workflow's
  steps, costs, graph and funnel are read from its own records when a page opens it (`platform.figures`). Nothing is built
  on a schedule or stored for a page.
  Nothing else decides how many run, and a page can set both (`WorkflowsDashboard`'s `setLimit`).
- **Runs only when their inputs change.** A workflow declares what it runs on (`inputs`); its trigger starts a run only
  when their fingerprint differs from its last successful run's, whose result stands meanwhile. A timer is only the fallback
  that checks. A workflow with a list of work can declare what each task runs on (`taskInputs`): each outcome records the
  task's fingerprint as its run left it, and a task whose inputs and notes have not changed since waits for them to.
- **A reason with every outcome.** Each step record says why it ended as it did; the dashboard counts endings per step,
  where runs stopped and why, what each workflow yields per run, per million tokens and per compile against the window
  before, and what a run costs, its child processes included.
- **A declared step graph.** Each workflow names which step can follow which and when; a run that takes another edge fails
  in tests.
- **One CPU limit.** Every heavy process of the project holds a slot of one pool from before it starts until it exits, and
  running work is paused while what the project uses is over the limit (`makeCpuLimiter`). The project says only what it
  alone knows: where its pool lives, which commands are light, which processes are its own. The dashboard shows where the
  project stands against it.
- **Storage is behind interfaces, in one database.** Step records, tasks, input runs, both limits and the engine's own
  records each have an interface and a SQLite implementation. Every call is an effect that fails with `StorageError`, so
  another database (Convex) can stand behind any of them; a step whose record cannot be written goes on and says so. The
  platform's tables, the CPU limit's pool and the engine's records live in the project's own database, beside the schema
  the project declares (`STORAGE.md`); a held lock is tried again while yielding, never waited on inside SQLite. The
  engine gets that from `lockRetryingSingleRunner`, effect/cluster's single runner on SQL storage whose every call is
  retried this way, with a client set to wait 0 ms (`busyTimeout: Duration.zero`).

It runs today inside the aoe2-in-browser decompilation service, its first project
(`aoe2-in-browser/decomp-service/src/workflows/platform.ts`).

## A first workflow

```ts
import { createWorkflowPlatform, sqliteStorage, RUN_STARTS, RUN_ENDS } from '@jive-sh/workflow-platform';
import { Effect, Schema } from 'effect';

const platform = createWorkflowPlatform<'main', never>({
  project: {
    sourceRoot: ROOT,
    tree: { root: ROOT, snapshots: `${ROOT}/local/step-files`, notTree: ['local'] },
    texts: { write: storeText, read: readText },
    runLightNow,
    processes: { thisProcess, isAlive },
    stepRecordVariable: 'MY_STEP_RECORD',
    isTransientFailure: (e) => String(e).includes('database is locked'),
  },
  storage: sqliteStorage({ stepRecordsFile: () => `${ROOT}/local/app.db`, engineFile: () => `${ROOT}/local/app.db`, budgetsFile: () => `${ROOT}/local/app.db`, processes: { thisProcess, isAlive } }),
  rules: { urgent: () => false },
});
const { defineStep, defineWorkflow } = platform.steps;

const COUNT = defineStep({ name: 'Count', agent: false, shared: true, description: 'Counts the files.', at: import.meta.path, success: Schema.Number });

export const CountFiles = defineWorkflow({
  phase: 'main', item: null, description: 'Counts the files.', at: import.meta.path, steps: () => [COUNT],
  graph: () => [{ from: RUN_STARTS, to: COUNT.name, when: 'each run' }, { from: COUNT.name, to: RUN_ENDS, when: 'always' }],
})('Count files', { payload: { turn: Schema.Number }, idempotencyKey: ({ turn }) => String(turn), success: Schema.Number, error: Schema.String });

export const CountFilesLive = CountFiles.toLayer(() => COUNT.run(Effect.succeed(42)));
```

The step's record (start, end, outcome, CPU) is written by `COUNT.run`; the workflow body has no measuring code.

## Installing it

```sh
bun add @jive-sh/workflow-platform effect
```

It runs on Bun (its stores are `bun:sqlite`) and shares its consumer's `effect` 4, a peer dependency. Each push to `main`
with a new version publishes it to npm through Jive's pipeline (`.github/workflows/pipeline.yml`, the six `jive:cicd:*`
scripts of `jive-abstract-library`); a push without a version bump publishes nothing.

## Using it from a checkout

The package runs inside its consumer's processes and must share their one copy of `effect`, so a checkout beside its
consumer has no packages of its own: `node_modules` here is a link to the consumer's (`aoe2-in-browser/install/setup.ts`
makes it). Never run `bun install` in such a checkout: it would write through the link into the consumer's packages. The
pipeline installs the package's own devDependencies from `bun.lock`, on a clean runner. The consumer imports
it by path, through its tsconfig (`"@jive-sh/workflow-platform": ["../../workflow-platform/src/index.ts"]`).

```sh
bun test                        # the package's own tests
node_modules/.bin/tsc --noEmit  # its typecheck
```

## Modules

Each module's inputs come from `createWorkflowPlatform` (`src/index.ts`), which builds them in this order.

| Module | What it does | Takes | Gives |
|---|---|---|---|
| `project.ts` | What a project tells the platform about itself | n/a | `WorkflowProject`, `ProcessIdentity`, `UsageSink`, `TextStore`, `ProjectTree` |
| `storage/storage-error.ts` | What every store call fails with, and a synchronous store's calls as effects | a store's calls | `StorageError`, `storeCall`, `storeCalls` |
| `storage/step-records.ts` | The step records' interface: one record per step run, and every read of them | n/a | `StepRecords`, its row types, `noSpend`, `StepScope` |
| `storage/task-store.ts` | The task store's interface: tasks, their append-only notes, their listing | n/a | `TaskStore`, `TaskNote`, `TaskRef`, `Listed` |
| `storage/engine-records.ts` | Which runs the engine has not finished, from its `cluster_*` tables | the engine's file | `EngineRecords`, `sqliteEngineRecords`, `ensureEngineIndexes` |
| `storage/budgets.ts` | Each workflow's two limits: runs going and agents in an agent step | the file with `workflow_budgets` | `LimitStore`, `runLimit`, the limit SQL |
| `storage/input-records.ts` | What each run ran on and how it ended; the check of re-runs on unchanged inputs | runs a trigger started | `InputRecords`, `rerunsOnUnchangedInputs` |
| `reasons.ts` | Why a step ended as it did, in a line, read from its result | a step's result | `standardReason`, `oneLine` |
| `storage/sqlite-store.ts` | Step records, tasks and input runs in the project's database | its file, the project's processes, the file they moved from | `sqliteStore`, `applyStepRecordsSchema` |
| `storage/move-store.ts` | The live move of the step records and tasks, and of the engine's records, from files of their own into the project's database | both files | `moveRecordsInto`, `catchUpMove`, `engineFileFree`, `moveEngineInto`, `movedInto` |
| `storage/engine-storage.ts` | The engine's message and runner storage in the project's database, every call tried again while yielding on a held lock | a SQL client that waits 0 ms | `lockRetryingSingleRunner`, `lockRetryingMessageStorage`, `lockRetryingRunnerStorage`, `retryHeldLock`, `isHeldLock` |
| `pick-wakes.ts` | What wakes a waiting Pick, and a minute's count of wakes by source | n/a | `PickWakes` |
| `step-meter.ts` | Measures what a step uses: CPU, memory, compiles, files | process usage, files written | `StepMeter` |
| `step-usage.ts` | Which step a piece of code works for, so its processes' usage reaches it | the step-record variable | `CurrentStepUsage` |
| `step-files.ts` | What an agent step changed in the tree, and taking it back | the project's tree | `StepFiles`, `filesChanged` |
| `tasks.ts` | The queue's rules (buckets, order, list view) and the task writes | task store, engine records, step records, wakes, texts, rules | `Tasks`, `queueOrder`, `bucketView`, `PendingWork` |
| `steps.ts` | `defineWorkflow`, `defineStep`, `defineItemTest`: running and recording every step | every store above | `Steps` |
| `keep-running.ts` | The trigger's plan: how many runs of each budgeted workflow to start | declarations, budgets, runs going | `planRunStarts`, `oneTurnAtATime` |
| `budget-states.ts` | Each budget against the runs it has, for a page | budgets, runs | `workflowBudgetStates` |
| `failure.ts` | A failure as one line of text | any failure | `describeFailure`, `startAndEnd` |
| `cpu-limit/use.ts` | The CPU limit's arithmetic: room to start, what project work uses, what to pause | `ps` output, the pool's counts | `roomInThreads`, `readUse`, `pauseOrResume` |
| `cpu-limit/limiter.ts` | The CPU limit: the slot pool, the line, readings of use, holding work to the limit, the one way to start a process | the project's facts (`CpuLimiterFacts`) | `makeCpuLimiter`, `CpuLimiter` |
| `graph.ts` | A workflow's declared step graph and the check of a move against it; no dependencies, so a page can import it | declared edges, a run's last step | `StepEdge`, `edgeDeclared`, `RUN_STARTS`, `RUN_ENDS` |
| `views/runs-now.ts` | Where each unfinished run is now: the step it is in or waits after, and what a waiting step waits on | unfinished runs, their newest step records, the phase order | `runsNow`, `PhaseRunsNow` |
| `views/step-funnel.ts` | For each step, the window's runs that reached it, stopped or finished there, and why most stopped | the window's step records and item outcomes | `stepFunnel` |
| `views/step-graph.ts` | The declared graph with the window's runs on each edge, and the moves it does not declare | declarations, the window's moves | `workflowGraphs` |
| `queue-counts.ts` | Each queue counted when it may have changed, and stored where a count moved | tasks, task store, wakes | `makeQueueCounts` (also `platform.queueCounts`) |
| `views/workflows-view.ts` | The dashboard's two readings: every workflow (limits, queue, flows), and one workflow's figures (steps with their cost, graph, funnel) | task store, limits; step records, engine records | `buildWorkflowsView`, `buildWorkflowFigures` (also `platform.view`, `platform.figures`) |
| `dashboard/` | React components for a project's page: `WorkflowsDashboard`, which a project gives its own header, panels and phase names; `dashboard.css` | the two readings and runs now, as JSON | `src/dashboard/index.tsx`, named by path from the host page |

`src/imports.test.ts` fails on any import from outside this package other than effect, Bun and Node (and, in a test, the
SQL client it runs the engine on), and on a dashboard file importing anything but React, its own folder, `graph.ts`,
`views/format.ts` and other modules' types.

## Limits

- The CPU limit's pool (`cpu-limit/limiter.ts`) is not behind a store interface: it is this machine's, read every 250 ms,
  and opened by a project's setup before anything is installed, `effect` included.
- A project still writes each workflow's limits with its own statements (`storage/budgets.ts`),
  and the engine's own writes are effect/cluster's `MessageStorage`: a store elsewhere needs its own of each.
- Some stored names keep the first project's words: the per-item part table is `step_functions`, and a step with per-item
  parts has scope `'functions'`.
- Wakes reach only the Picks of the process that raised them, and another process's only through the project's relay
  (`relayTo`, then `wake` there).
- A task's inputs changed by anything but a note, a listing or one of its workflow's runs ending (another workflow's write,
  say) wake no waiting Pick: the next of those events reads them.
- A run waiting at an agent step keeps its task for as long as it waits; a lease the project keeps on the item itself can
  run out meanwhile.
- The scheduler's job ledger (which job turn is due) is still the first project's own.

## The dashboard

A project serves `{ view, runsNow, cpu }` as JSON, all read at the request (`platform.view(...)` and `runsNow`), and one
workflow's figures at a route of their own (`platform.figures(...)`), which the page reads while that workflow is open. In
the process that runs its workflows it starts the queue counts once: `platform.queueCounts.record((count) => runtime.runPromise(count))`.
It renders `WorkflowsDashboard` on a page of its own, which brings React. It draws:

- each queue over time, small, the lines the reader chooses kept in the browser (`src/dashboard/queue-chart.tsx`);
- the workflows as a DAG, a node per workflow in its stage's row, its queue's progress and its tasks by category as a column
  addition with their total (`src/dashboard/queue-table.ts`), what starts it, its runs and limits,
  and its steps when opened (`src/dashboard/workflow-dag.tsx`).

```tsx
import { usePolledJson, WorkflowsDashboard, type WorkflowsPageData } from '@jive-sh/workflow-platform/dashboard';

const { data, error } = usePolledJson<WorkflowsPageData>('/api/platform/workflows', 10_000);
<WorkflowsDashboard data={data} error={error} figuresUrl={(workflow) => `/api/platform/workflows/${encodeURIComponent(workflow)}`} sourceHref={(s) => `/source?path=${s.path}#L${s.line}`} panels={<MyPanels />} setLimit={storeLimit} />
```

The dashboard ships in the npm release as source, in `src/dashboard`: every file of it is a `.tsx` or a stylesheet, which
the package's build (`jive-abstract-library`, compiling `src/**/*.ts` with no JSX) leaves for the host page's bundler. The
release exports the main entry only, so a host names the dashboard's two files by path: alias
`@jive-sh/workflow-platform/dashboard` to `node_modules/@jive-sh/workflow-platform/src/dashboard/index.tsx` and
`@jive-sh/workflow-platform/dashboard/dashboard.css` to `.../src/dashboard/dashboard.css`, in the bundler and in
`tsconfig.json`'s `paths`. It has no React of its own: add the package to `transpilePackages`, and alias `react` and
`elkjs/lib/elk.bundled.js` to the app's copies (`aoe2-in-browser/decomp-dashboard/next.config.ts` does all of this).
