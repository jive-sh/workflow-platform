# @jive-sh/workflow-platform

Durable workflows on Effect's workflow engine (`effect/workflow`), where every step of every run is measured and every
item a workflow works on is a task in a queue.

A project defines its workflows here and supplies only what it alone knows: its files, its process runner, its words for
items. The platform does the rest the same way for every workflow:

- **One way to define a workflow and its steps.** Each step has a kind, which a page says in words: plain code, an agent
  step, a check (it decides whether the work passes) or a sub-workflow. It also says what it may write and which step can
  follow it. Nothing else defines a step.
- **Workflows all the way down.** A workflow is a step of another through `defineSubWorkflow`: the step starts it as a run
  of its own and waits for it, the engine suspending the run above until it ends. One record in the workflow above names
  that run, its steps work on the item the run above works on, and its run's agent claim counts against the agents' limit
  of the workflow at the top. The top of a project is one workflow, which a page enters at and drills down from.
- **Every step is measured, never self-reported.** Time, tokens, CPU (its own and its child processes'), peak memory,
  files written and compiles go on one record per step run, per item.
- **Every item is a task**, with an append-only log of notes and one of four statuses read from them: queued, in
  progress, blocked or done (`src/tasks.ts`). Done means its workflow's final check passed. A queue is first in, first out,
  and one call reorders it by hand (`moveToFront`). Blocking is the logic of the step that picks: 10 failed tries, flipping
  between two versions, nothing new since its last failed try, or a reason of the workflow's own, each in words on the task.
  A failed try is a run that did its work and ended without success: a run that stood down, or one an outside service
  failed (a step failing with `OutsideServiceUnavailable`, or Claude's own usage-limit or rate-limit words), is none
  (`src/outside-failure.ts`).
- **Waiting is event-driven.** A Pick with nothing to claim waits for an event that can change that (a note, a new item,
  a run ending, a budget change) and never polls.
- **A run limit on every workflow, and an agents' limit where it has agent steps.** Every start of every workflow, however it
  starts (a timer, its inputs changing, its queue, a request), passes its run limit (`steps.ts` `gatedExecute`): a new run
  starts only while fewer are going, 0 starts none, and none set is no limit, or for a workflow with an agent step and a list
  of work its agents' limit. That kind of workflow also keeps its run limit's number of runs going, and the runs under it
  hold at most its agents' limit of agents at once (below). Setting either limit
  (`runPlanChanged`) has the run planner plan again at once. The run limit is the one way to stop a workflow: at 0 no run
  of it starts, and a run already going ends before it takes on more work (`steps.ts` `standDownIfSurplus`). In a workflow
  its budget keeps going that is before an agent step: the run still picks and tests with no agent, and ends at a Pick
  that finds nothing. In any other it is before a Pick, before an agent step, or at its first step when the engine
  resumes it after a restart. A step between those still runs, so what an agent step just made is checked and recorded.
  There is no pause beside it.
- **A run claims its agents at its first agent step and holds them to its end** (`steps.ts` `claimAgentsOrEnd`; Alex, 2026-11-22: "a subworkflow write C
  claims one on decompiles agents so while that task's own workflow is doing all these different things ... decompile is
  down one agent"). A workflow with an agent step of its own claims 1 agent, or the number it declares (`agentsClaimed`),
  at a run's first agent step, against the agents' limit of the workflow at the top of the run: Write C's against
  Decompile's. Its steps before that (a Pick, a Test with no agent) run with none, so a run at 0 agents still does what
  needs no agent and reaches its agent step with its task named. From then it holds the claim through every step, agent and deterministic, and through a handover or a restart, until the run ends, and its
  agent steps never wait for or take an agent of their own. A run under a run that holds a claim takes none. Each claim is
  a row of `agent_claims` (`storage/agent-claims.ts`: its start, end and outcome), and counts only while the run at its top
  is unfinished in the engine, so a claim whose end was never written cannot hold an agent once that run is gone.
- **A run that can have no agent never waits: it gives its task back and ends.** Where no claim is free (every agent the
  limit allows is claimed, the limit is 0, or the spending limit holds), the run marks its task "needs an agent" with why
  in words, which puts it at the back of its queue, and ends, giving its run slot to the next task. A run already holding a
  claim does the same before its next agent call once the limit is set to 0 or the spending limit holds; a limit lowered
  to above 0 ends no run. Its Pick passes over marked tasks while no agent is free, and takes them in queue order once a
  claim ends, which wakes it. Something new from outside the workflow clears the mark (a return to its queue, a move to
  the front, any note by a person or another workflow), and so do a run on the task taking an agent and its final check
  passing. A run with no task ends the same way, unmarked, and its trigger tries again. The status table's queued row says
  how many need agent, "804 queued (12 need agent)", and an open workflow lists them by reason.
- **One spending limit for the whole account: "agents stop at X% of the week"** (`spending-limit.ts`, 95 when none is
  set). While the newest good reading of the week is at or past X, no run of any workflow is given an agent claim, and a
  run holding one ends before its next agent call, as at an agents' limit of 0, its task marked "needs an agent: the week's
  use is N%, at or past the spending limit of X%"; runs claim again once a reading is below X. It judges the account's week, not the step records' tokens,
  because the week also counts what no workflow runs (agent threads run by hand). The project gives the reading
  (`WorkflowProject.weekUsage`) and tells the platform of each one it takes (`platform.spending.readingTaken`); a project
  that gives none has no spending limit. A failed or old reading never lifts it: the limit keeps the newest good reading's
  verdict, however old, and the page says the reading is stale and why. An unreadable one holds the same way.
- **Each queue's counts, kept current.** When a queue may have changed (a wake of its Picks, or a Pick claiming an item),
  the process that runs the workflows counts it within 5 seconds and stores each status's count where it moved
  (`queue-counts.ts`, `queue_counts`). A page reads the newest rows and their history and never counts.
- **A page read from the records at each request.** Every workflow with its limits, its queue and where work goes between
  them is a few small readings (`platform.view`, under 100 ms for 52 workflows and 166,000 step records); one workflow's
  steps, costs, graph and funnel are read from its own records when a page opens it (`platform.figures`). Nothing is built
  on a schedule or stored for a page.
  Nothing else decides how many run, and a page can set both (`WorkflowsDashboard`'s `setLimit`).
- **Runs only when their inputs change.** A workflow declares what it runs on (`inputs`); its trigger starts a run only
  when their fingerprint differs from its last successful run's, whose result stands meanwhile. A timer is only the fallback
  that checks. A workflow with a list of work can declare what each task runs on (`taskInputs`): each outcome records the
  task's fingerprint as its run left it, and its Pick blocks a task nothing new has reached since its last failed try.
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

const platform = createWorkflowPlatform<never>({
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
});
const { defineStep, defineWorkflow } = platform.steps;

const COUNT = defineStep({ name: 'Count', runs: 'deterministic', shared: true, description: 'Counts the files.', at: import.meta.path, success: Schema.Number });

export const CountFiles = defineWorkflow({
  item: null, description: 'Counts the files.', at: import.meta.path, steps: () => [COUNT],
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
| `project.ts` | What a project tells the platform about itself | n/a | `WorkflowProject`, `ProcessIdentity`, `UsageSink`, `TextStore`, `ProjectTree`, `WeekUsage` |
| `storage/storage-error.ts` | What every store call fails with, and a synchronous store's calls as effects | a store's calls | `StorageError`, `storeCall`, `storeCalls` |
| `storage/step-records.ts` | The step records' interface: one record per step run, and every read of them | n/a | `StepRecords`, its row types, `noSpend`, `StepScope` |
| `storage/task-store.ts` | The task store's interface: tasks, their append-only notes, their listing | n/a | `TaskStore`, `TaskNote`, `TaskRef`, `Listed` |
| `storage/engine-records.ts` | Which runs the engine has not finished, from its `cluster_*` tables | the engine's file | `EngineRecords`, `sqliteEngineRecords`, `ensureEngineIndexes` |
| `storage/budgets.ts` | Each workflow's two limits: runs going and agents its runs may hold; and the one spending limit | the file with `workflow_budgets` and `spending_limit` | `LimitStore`, `runLimit`, the limit SQL |
| `spending-limit.ts` | The spending limit: the rule, its verdict for a page, its wake on a reading, the one way to set it | limits, the project's `WeekUsage`, wakes | `makeSpendingLimit` (also `platform.spending`), `judgeSpending`, `spendingWait` |
| `storage/input-records.ts` | What each run ran on and how it ended; the check of re-runs on unchanged inputs | runs a trigger started | `InputRecords`, `rerunsOnUnchangedInputs` |
| `storage/agent-claims.ts` | Each run's claim on its top workflow's agents: taken at its first agent step, ended as it ends, with its outcome | `agent_claims` in the platform's database | `AgentClaims`, `claimsCounting` |
| `reasons.ts` | Why a step ended as it did, in a line, read from its result | a step's result | `standardReason`, `oneLine` |
| `storage/sqlite-store.ts` | Step records, tasks and input runs in the project's database | its file, the project's processes, the file they moved from | `sqliteStore`, `applyStepRecordsSchema` |
| `storage/move-store.ts` | The live move of the step records and tasks, and of the engine's records, from files of their own into the project's database | both files | `moveRecordsInto`, `catchUpMove`, `engineFileFree`, `moveEngineInto`, `movedInto` |
| `storage/engine-storage.ts` | The engine's message and runner storage in the project's database, every call tried again while yielding on a held lock | a SQL client that waits 0 ms | `lockRetryingSingleRunner`, `lockRetryingMessageStorage`, `lockRetryingRunnerStorage`, `retryHeldLock`, `isHeldLock` |
| `pick-wakes.ts` | What wakes a waiting Pick, and a minute's count of wakes by source | n/a | `PickWakes` |
| `step-meter.ts` | Measures what a step uses: CPU, memory, compiles, files | process usage, files written | `StepMeter` |
| `step-usage.ts` | Which step a piece of code works for, so its processes' usage reaches it | the step-record variable | `CurrentStepUsage` |
| `step-files.ts` | What an agent step changed in the tree, and taking it back | the project's tree | `StepFiles`, `filesChanged` |
| `tasks.ts` | The task rules (the four statuses, first-in-first-out order and the reorder call, the blocking a Pick runs) and the task writes | task store, engine records, step records, wakes, texts | `Tasks`, `queueOrder`, `standardBlock`, `PendingWork` |
| `settings.ts` | What every workflow and step inherits, set once on the app (`WorkflowProject.settings`) and overridable on any workflow or step below: how long its runs' records are kept (7 days where nothing sets it) and its agent steps' model | declarations, the app's settings | `stepSetting`, `workflowSetting`, `appSetting`, `InheritedSettings` (also `platform.settings`) |
| `steps.ts` | `defineWorkflow`, `defineStep`, `defineItemTest`: running and recording every step; an agent step's `AgentStep.model` | every store above | `Steps` |
| `retention.ts` | Deletes each finished run's records, and each task that was a run, once past what its steps keep; the platform's Retention runs it | declarations, the app's settings, step records, task store, engine records | `makeRetention` |
| `system-workflows.ts` | The platform's own workflows, which every app has and none defines (Retention, hourly): defined before the app's, refused to the app to define or hold as a step, their schedules the app's | the definer, retention, the app's schedules | `makeSystemWorkflows` (also `platform.system`), `SYSTEM_WORKFLOW_SCHEDULES` |
| `keep-running.ts` | The trigger's plan: how many runs of each budgeted workflow to start | declarations, budgets, runs going | `planRunStarts`, `oneTurnAtATime` |
| `budget-states.ts` | Each budget against the runs it has, for a page | budgets, runs | `workflowBudgetStates` |
| `failure.ts` | A failure as one line of text | any failure | `describeFailure`, `startAndEnd` |
| `cpu-limit/use.ts` | The CPU limit's arithmetic: room to start, what project work uses, what to pause | `ps` output, the pool's counts | `roomInThreads`, `readUse`, `pauseOrResume` |
| `cpu-limit/limiter.ts` | The CPU limit: the slot pool, the line, readings of use, holding work to the limit, the one way to start a process | the project's facts (`CpuLimiterFacts`) | `makeCpuLimiter`, `CpuLimiter` |
| `graph.ts` | A workflow's declared step graph and the check of a move against it; no dependencies, so a page can import it | declared edges, a run's last step | `StepEdge`, `edgeDeclared`, `RUN_STARTS`, `RUN_ENDS` |
| `views/runs-now.ts` | Where each unfinished run is now: the step it is in or waits after, and what a waiting step waits on | unfinished runs, their newest step records | `runsNow`, `WorkflowRunsNow` |
| `views/step-funnel.ts` | For each step, the window's runs that reached it, stopped or finished there, and why most stopped | the window's step records and item outcomes | `stepFunnel` |
| `views/step-graph.ts` | The declared graph (or, with none declared, the steps in their declared order) with the window's runs on each edge, and the moves it does not declare | declarations, the window's moves | `workflowGraphs`, `inOrder` |
| `queue-counts.ts` | Each queue counted when it may have changed, and stored where a count moved | tasks, task store, wakes | `makeQueueCounts` (also `platform.queueCounts`) |
| `views/workflows-view.ts` | The dashboard's two readings: every workflow (limits, queue, the top and the other outermost workflows), and one workflow's figures (steps with their cost, graph, funnel) | task store, limits; step records, engine records | `buildWorkflowsView`, `buildWorkflowFigures` (also `platform.view`, `platform.figures`) |
| `dashboard/` | React components for a project's page: `WorkflowsDashboard`, which a project gives its own header and controls; `dashboard.css` | the two readings and runs now, as JSON | `src/dashboard/index.tsx`, named by path from the host page |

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
- A claim lasts one run: Write C's rounds are each a run of it, so between two rounds, while Decompile's Byte check runs,
  the agent is free and another run can claim it first; the round after then gives its task back, as no try.
- `agent_claims` is not in retention or the records export yet: its rows stay in the working database.
- The scheduler's job ledger (which job turn is due) is still the first project's own, so an app starts the platform's own
  workflows on their schedules itself (below).

## Agents claimed by a run, held to its end (2026-11-22)

A run of a workflow with an agent step claims its agents at its first agent step and holds them to its end, and a run that
can claim none gives its task back and ends: nothing waits for an agent any more (above). What a consumer changes:

- **`WorkflowStorage` has `claims`** (`storage/agent-claims.ts`): `sqliteStorage` gives it, in the `agent_claims` table the
  store makes. `StepRecords` no longer has `runsInAgentStep` or `agentTakenUnder`.
- **`runsNow` takes `claims`**, the claims that count now (`platform.steps.agentClaimsNow()`). Its `RunDoing` kinds are
  `holding an agent`, `in a step`, `waiting at a step`, `between steps` and `not started`: `with an agent`, `waiting for an
  agent` and `held by the spending limit` are gone, and so is `StepRunsNow.heldBySpendingLimit`. `onAgents` is the agents
  its runs hold.
- **The spending limit** gives `holdsAgents()` as why in words, or none; `SpendingHold`, `spendingWait`,
  `isSpendingLimitWait`, `heldSteps` and `heldStepsWords` are gone, and `SpendingLimitControl` takes no `held`.
- **An agent step under a sub-workflow** is how a workflow does its work with no agent while none is free: Decompile has
  none of its own, and its Write C and Judge claim about another file runs claim one each.
- **A mark clears** on the new note kind `a run took an agent for it` (`AGENT_TAKEN`); `an agent step ran` is read on
  older notes. `defineWorkflow` takes `agentsClaimed` for a run that claims more than 1.

## The platform's own workflows, and the app's settings (2026-11-22)

Alex, 2026-11-22: "retention is supposed to be configurable at the platform layer and something configurable for all
tasks. not a bespoke workflow that every implementation must define. perhaps there can be some notion of system workflows
at the top level which can be configured but not amended without changing the platform itself".

- **Every app has the platform's own workflows and defines none of them** (`system-workflows.ts`). `createWorkflowPlatform`
  defines each before the app defines any of its own, so each is declared, measured, queued and shown like any workflow,
  marked `system`. The first is **Retention**: one step, Prune, that runs `retention.prune` every hour and whose record
  says what it deleted ("deleted 1,204 step records, 0 per-item parts of them, and 31 tasks that were runs with 62 notes").
- **The app configures them, never amends them.** It sets each one's schedule (`WorkflowProject.systemSchedules`), its run
  limit (the limits table and the page's − / +, as for any workflow) and the settings it inherits. A workflow of the app
  named like one, or holding one as a step (`defineWorkflowStep`, `defineSubWorkflow`), fails the app's start; the definer
  the app gets (`platform.steps`) has no way to define one. Changing their steps is changing the platform.
- **The app's settings are the top level** (`WorkflowProject.settings`): `retentionDays`, `keepAtLeastRuns` and `model`, given
  once, over the platform's defaults (7 days, 10,000 runs, no model), for every workflow and step, the platform's own
  included. A workflow or step below still sets its own. A page says where each is set: "keeps 7 days, at least 10,000
  runs (set on the app)".
- **Retention keeps each step's newest runs however old** (Alex, 2026-11-22: "a project might complete or stall but we
  shouldn't lose run data in that case", "10k runs"): a step's records of a run go only once the run ended more than
  `retentionDays` ago and it is none of that step's newest `keepAtLeastRuns` runs; a workflow whose tasks are its runs
  keeps its newest that many tasks the same way. There is no most it keeps.
- **The retention settings are set while the app runs** (Alex: "like it needs to be configurable"): on the app, a workflow
  or a step, from the page's − / + (`SetSetting`), stored with when (`workflow_settings`, `storage/budgets.ts`), a value
  stored at a level winning over the code's value there, "default" putting it back. The model is set in code alone. The
  project makes the table and serves the route, as for `workflow_budgets`; `platform.settings.changeRefusal` checks a change.
- **What an app wires once**, for every system workflow there is or will be: its engine runs `platform.system.layer` beside
  its own workflows' layers, and its scheduler starts each of `platform.system.workflows` every `everySeconds`, first
  `firstAfterSeconds` after its start, with `run(turn)` (it waits for the run) or `start(turn)`.
- **The page** shows them on each top-level page under "Platform workflows", after the workflow's own sections (every
  workflow's page keeps the same sections), each said in words to be part of the platform, with its runs and its limits; a
  system workflow's own page says the same under its title.
- **Every workflow's page has a Runs section and a Limits section** (`dashboard/limits-and-runs.tsx`; Alex: "i really want
  to see all this on separate lines. the set limits controls and the current runs status"): Runs, a line for each state its
  runs are in and their total, laid out as its tasks are; Limits, a line each for its run limit, its agents' limit, the
  days it keeps and the runs it keeps at least, each with its − / + and where its value is set. Each step's box has its own
  retention lines, and the page's header the app's.

## The dashboard

A project serves `{ view, runsNow, cpu }` as JSON, all read at the request (`platform.view(...)` and `runsNow`), and one
workflow's figures at a route of their own (`platform.figures(...)`), which the page reads while that workflow is open. In
the process that runs its workflows it starts the queue counts once: `platform.queueCounts.record((count) => runtime.runPromise(count))`.
It renders `WorkflowsDashboard` on a page of its own, which brings React. The page shows a workflow at a time
(`src/dashboard/drilldown.ts`): it enters at the project's top workflow, a sub-workflow step opens that workflow's view,
and a breadcrumb says where it is. The host routes each level's address back as `path`. Every workflow, at every depth,
the top included, gets the same page (`WorkflowPage`), with these sections in this order whatever kind of workflow it is;
a section with nothing to show says so in a line:

- **Tasks**: its tasks as a column addition, `queued + in progress + blocked + done = total` (`src/dashboard/queue-table.ts`),
  its runs now and its two limits with − and +. A workflow with no item on its own trigger has one task a run (below). One
  run as a step of another (`defineSubWorkflow`) shows that workflow's calls of it, its tasks passing through
  (`WorkflowFigures.passingThrough`); one made of workflows says its tasks are its steps', each counted under its own;
- **Steps**: its step graph (`src/dashboard/workflow-dag.tsx`), laid out by ELK, its declared graph or, where it declares
  none, its steps in their declared order (`views/step-graph.ts` `inOrder`). Each step is a box headed by its name, with
  what it is and how it runs in words and its description as text. A step that is a workflow links to that workflow's own
  page and shows that workflow's tasks, runs and limits, or, where it has none of its own, this workflow's calls of it;
  any other step shows its own calls in the window as an addition, `in progress + failed + done = calls` (its step
  records: nothing records a task's status at a step), its runs in it now, and what its calls cost. Each edge carries its
  condition and the window's runs beside its own line;
- **Tasks over time**: each line one status as a percent of a workflow's tasks, chosen in a table with a row for it and
  each workflow among its steps (`src/dashboard/queue-chart.tsx`);
- **Blocked, by reason**, **Queued, needing an agent**, **What its runs gave** and **Where runs stopped**, read from its
  own records while it is open.

Above it, the same on every page, it draws what the project gives of its machine and its agents' account, each only where given: the CPU
limit with − and + (`setCpuLimit`, `cpu.threads`), the stop of everything and its resume (`stopEverything`, `resume`,
`stopped`), and what the account has used of each of its limits (`usage`, `src/dashboard/agent-usage.ts`).

On every level it draws the spending limit where the project reads its week (`view.spending`,
`src/dashboard/spending-limit-control.tsx`): what it is set to with − and + (`setSpendingLimit`), the week's reading
against it and whether it withholds every agent, and why the reading is stale where it is, each in words.

`usePolledJson` reads its route at once and again each interval after an answer, one read at a time, and reads nothing
while the page is hidden; shown again, it reads at once. The open workflow's figures (`figuresUrl`) and step times
(`timesUrl`) are read the same way (`src/dashboard/poll-while-visible.ts`).

```tsx
import { usePolledJson, WorkflowsDashboard, type WorkflowsPageData } from '@jive-sh/workflow-platform/dashboard';

const { data, error } = usePolledJson<WorkflowsPageData>('/api/platform/workflows', 10_000);
<WorkflowsDashboard data={data} error={error} path={path} hrefOf={(path) => `/workflows/${path.map(encodeURIComponent).join('/')}`}
  figuresUrl={(workflow) => `/api/platform/workflows/${encodeURIComponent(workflow)}`} setLimit={storeLimit} />
```

The dashboard ships in the npm release as source, in `src/dashboard`: every file of it is a `.tsx` or a stylesheet, which
the package's build (`jive-abstract-library`, compiling `src/**/*.ts` with no JSX) leaves for the host page's bundler. The
release exports the main entry only, so a host names the dashboard's two files by path: alias
`@jive-sh/workflow-platform/dashboard` to `node_modules/@jive-sh/workflow-platform/src/dashboard/index.tsx` and
`@jive-sh/workflow-platform/dashboard/dashboard.css` to `.../src/dashboard/dashboard.css`, in the bundler and in
`tsconfig.json`'s `paths`. It has no React of its own: add the package to `transpilePackages`, and alias `react` and `elkjs/lib/elk.bundled.js` to the
app's copies (`aoe2-in-browser/decomp-dashboard/next.config.ts` does this).

## A hidden page reads nothing (0.7.1, 2026-12-25)

The dashboard's reads (`usePolledJson`, and the open workflow's figures and step times) stop while the page is hidden, as
the Page Visibility API reports it, and read at once when it is shown again, then every interval as before. A read already
asked for when the page is hidden still answers and is shown. A browser tab left open in the background had read a
workflow's figures every 15 seconds all day: about 16,300 requests a day from one laptop to the Skill Sync service,
against its Cloudflare allowance of 100,000. A visible page reads as it did. Nothing a host passes changes.

## 0.7.0 (2026-11-28): workflows made of workflows, agent claims, inherited settings

The last minor release of the 0.x line, which takes only fixes from here on (branch `v0`); 1.0.0 is the Convex
platform. It brings the changes described in the sections dated 2026-11-21 and 2026-11-22: workflows made of workflows
with no phases, agents claimed by a run and held to its end, the platform's own workflows and the app's settings, and
one dashboard page for every workflow. Breaking for a 0.6 caller: `phase` is gone from every declaration and view (see
"Workflows made of workflows, and no phases").

## A block for failed tries lapses once fewer count (0.6.3, 2026-11-28)

A Pick returns a task it blocked for its failed tries to the queue once fewer than 10 count, as it returns one blocked for
nothing new once something new reaches it: the note is `unblocked`, "fewer than 10 failed tries count now". Its count
stands, so its next failed try blocks it again. 0.6.2 stopped counting a run an outside service failed, but a task 0.6.1
had already blocked for 11 tries, 2 of them weekly limits, stayed blocked with 9.

## A run an outside service failed is no try (0.6.2, 2026-11-28)

A task is blocked after 10 failed tries, and only a run that did its work and ended without success is one now. A step
that fails because a service outside it could not do the work fails with `OutsideServiceUnavailable` ({ service, reason }),
and its outcome is no try. Claude's own usage-limit and rate-limit words in a failure are read the same way whatever
error carries them, so outcomes recorded before 0.6.2 count right too: a task that had 9 tries and 2 such failures, and
so was blocked, gets its tenth try without being returned to its queue. Nothing stored changes shape.
## Workflows made of workflows, and no phases (2026-11-21)

One concept at every depth: a workflow is steps, and a step is code, an agent call or another workflow (Alex: "just one
fucking workflow that has steps some of which can be other workflows"). A project's top is a workflow it declares like
any other, and so is each grouping of workflows under it.

- **`steps.defineWorkflowStep(name)`** is a step that is another workflow on its own trigger (its queue, its inputs, a
  timer): no run of the workflow above starts it, so its runs and limits stay its own. A workflow whose steps are all such
  steps (`isMadeOfWorkflows`) has no runs of its own: its runs and agents now are its steps', added up (`runsNow`), it has
  no limits, and its view says it starts on its steps (`StartsOn` `its steps`). `defineSubWorkflow` is unchanged: a step
  whose workflow a run of the one above starts and waits for. `startedAsSteps` names those.
- **`steps.graphOfFeeds(steps)`** is the step graph of a workflow made of workflows, from `fedBy` at any depth under each step.
- **`platform.view({ now, top })`**: `top` is the name of the declared workflow a page enters at, and `phases` is gone.
  `WorkflowsView.workflows` lists every workflow in the order defined (it was `groups`, by phase), and `outermost` names
  the other workflows no workflow has as a step, which a page opens at their own names. `flows` is gone.

Phases are gone. `defineWorkflow` and `oneStepWorkflow` take no `phase`; `WorkflowDeclaration<R>`, `makeSteps<R>`,
`createWorkflowPlatform<R>` and `WorkflowPlatform<R>` lose their `Phase` parameter; `AssignedRun` and
`WorkflowBudgetState` lose `phase`, `WorkflowView` loses `phase` and `place`, and `runsNow` takes no `phases` and
returns one `WorkflowRunsNow` a workflow (`PhaseRunsNow` is gone). A project moves each group of its workflows into a
workflow made of them, and its top into one more.

One renderer: the map of workflows (`views/workflow-flows.ts`) is gone, and with it the store's `returnedBetween` and
`listedWaits`, which only it read. `WorkflowsDashboard` takes no `phaseLabel`. Nothing stored changes shape.

One page and one graph, the map's: every workflow's page has the same sections, and its steps are drawn by the map's
renderer and box (`dashboard/workflow-dag.tsx`, ELK), each step a box with its name, kind, description and bar; the bare
step graph (`dashboard/step-graph.tsx`) and the list of steps (`StepList`) are gone. A workflow that declares no graph has
its steps in their declared order (`inOrder`), so `WorkflowGraph.edges` is never empty for one with steps. A host keeps its
alias for `elkjs/lib/elk.bundled.js`.

One task a run: a workflow that works on no item, has runs of its own and runs on its own trigger (`steps.tasksAreRuns`)
gets a task for each run, its item the run's id (`tasks.runStarted`): in progress while the run goes, done when it
succeeds, blocked when it fails or stands down, with why (the step it failed at, or the stand-down's reason). A start its
run limit refuses leaves no run waiting, so none is queued. Every task is kept and read, as any workflow's are. Its
counts start at its first run after this change.

Each step's time distribution, over the current version of its workflow, from every task's data:

- **A workflow's version** (`steps.versionOf`) is a hash of the code a process loaded: its own file and each step's file (an
  agent step's prompt included), a step that is a workflow counted by that workflow's version. Each step record carries
  its run's version (`step_runs.version`, indexed with workflow and step); a run resumed under newer code keeps the version
  of its first record. Whole files are hashed (`codeOf`), so any change in such a file is a new version; records from
  before versions were recorded have none, and are no version's (`previousVersion` reads only versions).
- **One value per task per run** (`step-times.ts` `taskTimes`): the task's whole time in the step within the run, its calls
  added up; a batch record counts each item by its own part. A value counts once the run has left the step.
- **Held in memory** (`makeStepTimes`, `platform.stepTimes.timesOf`): a version's records are read once through their index,
  then each read takes only the records written since and those still open. Where the current version has no value yet,
  the previous version's are given, said to be that. A host routes it (`/api/platform/workflows/<name>/times`) and names
  the route as `timesUrl`; the page reads it each minute.
- **Drawn in each step's box** (`dashboard/time-distribution.tsx`): a continuous bar graph, x time taken on a linear axis
  from 0 to the slowest, one bar per pixel column, y how many tasks took that long; n, the median (▲) and the 90th
  percentile (◆) in words, both marked on the axis by those shapes.

## The spending limit, and tasks that need an agent (0.6.0, 2026-11-20)

A project gets a spending limit by giving its week and storing the setting:

- **`WorkflowProject.weekUsage`**: `now()`, its newest good reading of the week (used percent, when read, when it resets)
  and a read that failed after it; and `staleAfterSeconds`, when a page calls the reading stale. Without it nothing
  changes.
- **`platform.spending.readingTaken()`** after each reading it stores: a verdict that changed wakes every waiting step.
- **A table `spending_limit`** in the file with `workflow_budgets` (`storage/budgets.ts` gives its shape); no row is 95%.
- **A route** that calls `platform.spending.set({ weekPercent, from, write })`, which checks the percent, writes it with
  the platform's statement, wakes every waiting step and logs who asked; and the page's `setSpendingLimit`.

Three shapes grew: `LimitStore` has `spendingLimit`, `WorkflowsView` has `spending`, and `StepRunsNow` has
`heldBySpendingLimit`, so a store of its own, or a test building these by hand, needs them.

The same release marks a task that needs an agent no run can have (above). Nothing stored changes shape: the mark is two
new note kinds, `needs an agent` and `an agent step ran` (`storage/task-store.ts`), and the queued tasks marked are a
count of their own in `queue_counts` (`queue-counts.ts` `QUEUED_NEEDING_AN_AGENT`). A workflow that branches on
`isStoodDown` treats the new end of a run, `NEEDS_AN_AGENT_STOOD_DOWN`, as it treats a run that stood down: no try, its
item given back. Shapes that grew: `TaskState` and `TaskSummary` have `needsAgent`, a fake `AgentBudgets.agentSlot`
answers `unavailable` beside `why`, `WorkflowFigures` has `needingAnAgent`, `WorkflowView` has `queuedNeedingAnAgent`,
and `QueueBar` takes it.

## Moving from six buckets to four statuses (0.x, 2026-11-19)

Until this version a task stood in one of six derived buckets (queued, running, waiting, stuck, held, done) and its queue
was ranked. A consumer changes this:

| Before | Now |
|---|---|
| `createWorkflowPlatform({ ..., rules: { urgent } })` | No `rules`. A step that needs a task first calls `tasks.moveToFront`. |
| `tasks.giveNewInput`, `tasks.releaseTask` | `tasks.requeue`: the task joins the back of its queue, its failed tries counted again. |
| `tasks.hold` | `tasks.block`, with the reason in words. A run's own step can also block its task with its outcome (`RunOutcome.blocked`). |
| `tasks.bucketOf`, `bucketCounts`, `BUCKETS`, `TaskSummary.bucket` | `tasks.statusOf`, `statusCounts`, `TASK_STATUSES`, `TaskSummary.status`. |
| `TaskSummary.front`, `urgent`, `reopened`, `unchanged`, `PendingWork.last` | Gone, with the ordering rules they fed. `TaskSummary.returned`: a step or a person put it back, and it has not finished since. |
| `tasks.recordListing(workflow, work)` | `tasks.recordListing({ workflow, work, everyItem })`. |
| A waiting, stuck or held task | Blocked by its Pick, with the reason (`settleQueue`, which `queueNow` and `pickOrder` run). |
| Done: off its workflow's list | Done: its final check passed (a run's outcome with `finished`). A task that only left a `pending` list is no longer its workflow's task and is not counted. |

Nothing stored changes shape. Notes written before are read as what they did (`storage/task-store.ts` `STATUS_KINDS`),
and counts recorded under the six names are drawn as the four (`views/workflows-view.ts` `historyByStatus`).

A workflow keeps its `pending` list and works unchanged. It declares `items` in place of it (every item it has a task
for, done or not) once its final check is the one thing that marks its task done.

The dashboard changed with it. `WorkflowsDashboard` now takes two more props, both required: `path`, the sub-workflow
steps opened below the top workflow, and `hrefOf`, each level's address, which the host page routes back as `path`.
`platform.view` takes `top`, the project's top workflow in its own words. Each workflow's view shows its own steps with
their kinds, its tasks as `queued + in progress + blocked + done = total`, and its blocked tasks counted by reason.
The top level draws the map of workflows again (`src/dashboard/workflow-dag.tsx`): a box a workflow, its name a link to its own level, with the arrows work takes between them, from `fedBy` on a workflow and the store's `returnedBetween` and `listedWaits` (`views/workflow-flows.ts`). A host keeps its alias for `elkjs/lib/elk.bundled.js`, which lays the map out.
A step declares how it runs, `runs: 'deterministic' | 'agentic' | 'classification'`, where it declared `agent: true` or `false`; its kind is what it is: step, check or sub-workflow. The `panels` and `phaseSummary` props are gone, and `sourceHref` is optional now. A sub-workflow step starts its workflow with no run limit of that workflow's own asked, and its steps stand down by the budget of the run at the top: a limit belongs to the workflow whose runs it lets start.

Two projects run on the platform: the aoe2-in-browser decompilation service, by path from a checkout beside it, and
skill-sync's daemon, on the published release. A release with these changes is a breaking one for the second.
