# @jive-sh/workflow-platform

Durable workflows in Convex. A workflow is one primitive, drawn as one diagram: a task schema, steps (code, an agent,
or another workflow), the lines between them, the events that bring tasks in, and the end states it names. Every line
is a queue, every step and line counts its tasks, and each workflow has an agent budget and a CPU budget. Workers on
your machines take tasks from Convex and run the code and agent steps; sub-workflow steps run inside Convex.

1.0.0 replaces the 0.x platform (`effect/workflow` over SQLite), which lives on as the `v0` branch for fixes.
[DESIGN.md](DESIGN.md) holds the design and the decisions behind it, and [MIGRATION.md](MIGRATION.md) maps each
decomp-service workflow onto this one.

## Installing it

```sh
bun add @jive-sh/workflow-platform convex effect
```

The package includes the following entry points.

| Import | Holds |
| --- | --- |
| `@jive-sh/workflow-platform` | Defining workflows (`Workflow.make`, `TaskSchema.make`), the step services (`AgentRunner`, `FileStore`, `ProgramBuild`, `Tasks`, `WorkflowComments`) and the graph types |
| `@jive-sh/workflow-platform/component/convex.config.js` | The Convex component a workforce installs once per workflow (`app.use(workflowPlatform, { name })`) |
| `@jive-sh/workflow-platform/worker/index.js` | The worker loop (`workOnce`, `workUntilIdle`, `workForever`) and its Convex client |
| `@jive-sh/workflow-platform/dashboard/index.js` | [Activity diagrams and inspection](dashboard/README.md) with live counts, comparisons, step and line details, all-time metrics and run transcripts |

Convex can bundle `worker/worker.js` and `worker/platform-client.js` with a package's workflow definitions, so those two
import no Node builtin, whatever they reach; the rest of `worker/` runs only on workers and may. A test bundles them as
Convex does and fails on any builtin they reach.

Write `.js` in the import: TypeScript and Convex's bundler both resolve it to the shipped `.ts`. Convex's codegen
writes `@jive-sh/workflow-platform/component/_generated/component.js` into an app installing the component, for the
component's API types.

## Upgrading to 7.0

7.0 moves the check of which machines the compute launcher may start, read and remove out of the connector and into the
platform ([issue 69](https://github.com/jive-sh/workflow-platform/issues/69)): connectors keep no grants and take no
caller. **An organization moves to 7.0 in the same deploy as connectors and an organization package that take 7.0's
arguments.** A connector of another version refuses each call by its arguments, before running anything, and so does a
7.0 connector called by 6.x. The launch rows 7.0 writes are the ones 6.13.1 writes, so deploying the previous commit again
still reads and removes the machines 7.0 started.

| 6.x | 7.0 |
| --- | --- |
| `workers.createBound`, `getBound`, `removeBound` take `{ connection, caller: { organization, holder }, id, … }` | They take `{ connection, organization, id, owner, … }`. `owner` is `workflowHolder(workflow)`, the holder string 6.x sent, taken from the launch's row for `getBound` and `removeBound` |
| A machine's `spec.filesystems` name each share by its ID | Each also carries `immutableId`, the ID its binding stores. A step whose filesystem binding stores none gets no machine |
| The launcher's `resources.findWorkerCapability` answers a caller and the connector's three functions | `resources.mayRunMachine` answers whether the step's machine may run on its binding. The launcher finds the three functions at `mount` itself |
| `resources.findAvailableModel(ctx, workflow, names, bound)`, and `OrganizationModels.findAvailableModel` | `findAvailableModel(ctx, names, bound)`: a model's connector is asked by the bound model's id alone |
| Reading and removing a machine asks for its step's current binding and capability | They read the launch's own row only, so a machine whose workflow was removed or rebound is still removed |
| `computeFunctions` serves `run`, `get`, `remove`, the filesystem and volume functions, the owner's `allow` and the `/ci/compute/*` routes | It serves only the route a worker reports on (`workerReportPath`, `workerReport`), and takes `{ mount, system, components }`. People and jobs reach the connector through the organization's own connector API |
| `provisionComputeFilesystem`, `findSourceRepositoryIdOfEnv`, `workflows:provisionResource`, `prepareCompute`'s `provision` | Gone: no deploy has called them since `jive-abstract-organization` 0.98.0 |

## Upgrading to 5.0

5.0 changes names and types only. What is stored, what is sent, and the graph and version of a workflow stay as they are, but for
[a default written out](#a-default-written-out), so a 4.x component, launcher or worker can be replaced while
it works. A value that may be missing is an `Option` whose name
starts with `maybe`, and a function that may find nothing starts with `find` or `select`.

**An organization moves to 5.0 together with all its workflow packages.** bun gives a package built with 4.x the platform the
organization has, whatever its peer range says, and the package then refuses to load, naming what changed. One that carries a 4.x
platform of its own does load, and a step it gives a 5.0 worker fails its run with a message that names the package to rebuild.
Rebuild a compiled workflow package with a compiler that emits 5.0's `Workflow.make`.

One step, before and after:

```ts
// 4.x
step.code({
  activity: { title: "Check", description: "Checks the report.", question: "Does it pass?" },
  endStates: ["checked", "failed"],
  access: { services: [FileStore.FileStore] },
  retries: { limit: 2, delayMs: 1000, giveUp: "failed" },
  run: function* (task) {
    return { endState: "checked" as const, fields: { checked: true }, note: task.fields.title }
  },
})

// 5.0
step.code({
  ...Workflow.STEP_DEFAULTS,
  maybeActivity: Option.some({
    ...Workflow.ACTIVITY_DEFAULTS, title: "Check", description: "Checks the report.", maybeQuestion: Option.some("Does it pass?"),
  }),
  endStates: ["checked", "failed"],
  access: { ...Workflow.NO_ACCESS, services: [FileStore.FileStore] },
  maybeRetries: Option.some({ limit: 2, delayMs: 1000, giveUp: "failed" } as const),
  run: function* (task) {
    return pipe(Workflow.outcome("checked"), Workflow.withFields({ checked: true }), Workflow.withNote(task.fields.title))
  },
})
```

Inside `Option.some`, TypeScript takes a name for any string. Where the name has to be an end state (`giveUp`) or a field
(`maybePer`), write `as const` after it or after the object that holds it.

A workflow, a step, an event, a line or an activity that still says something under its 4.x name is refused where it is made, with the
new name. The compiler can't say so where the old name comes in by a spread, or in an event.

### A default written out

A step that says `effects: []`, `classifiers: []` or `kind: "code"` in its activity, or `tasks: { read: [], write: [] }` in its
access, had that in its workflow's graph. 5.0 leaves it out, as 4.x did when nobody wrote it. The step does the same, but the graph
loses that part, so the workflow gets another version when it is rebuilt.

### A workflow package

| 4.x | 5.0 |
| --- | --- |
| `return { endState, fields, note, files, fingerprint, listed, used, others }` | `Workflow.outcome(endState)` with [`withFields`, `withNote` and the others](#what-a-step-returns) |
| `Workflow.make({ title, description, package, retention, inProgress: { limit, per } })` | `...Workflow.WORKFLOW_DEFAULTS`, then `maybeTitle`, `maybeDescription`, `maybePackage`, `maybeRetention`, `maybeInProgress: Option.some({ limit, maybePer })`, and `maybeReview` |
| An event's `title`, `source`, `resumes` | `...Workflow.EVENT_DEFAULTS`, then `maybeTitle`, `maybeSource`, `maybeResumes` |
| A timer's `fields` | `turnFields: Workflow.turnWith({ … })` |
| A line's `limit` | `...Workflow.LINE_DEFAULTS`, then `maybeLimit` |
| A step's `activity`, `machine`, `retries`, `retention`, `collect` | `...Workflow.STEP_DEFAULTS`, then `maybeActivity`, `maybeMachine`, `maybeRetries`, `maybeRetention`, `maybeCollect` |
| `step.code` with a `modelGroup` and `activity.kind: "decision"` | `step.decision` with `modelGroup` and `activity` |
| `Workflow.stepsOf(task, modelGroups)` | `Workflow.stepsWithModelsOf(task, modelGroups)` |
| `TaskSchema.make({ fields, files })` | `TaskSchema.makeWithFiles({ fields, files })` |
| `task.modelChoice`, and `task.resources` where the step names some | `task.maybeModelChoice`, and `task.resources` always, `{}` for none |
| `tasks.find({ workflow, where, at, limit })` | `...Tasks.FIND_DEFAULTS`, then `maybeWorkflow`, `maybeWhere`, `maybeAt` |
| `runner.run({ instructions, cached, tools })` | `...AgentRunner.RUN_DEFAULTS`, then `maybeInstructions`, `maybeCached` |
| `resources.call` without `args` | `args: {}` |
| A comment's `editedAt` | `maybeEditedAt` |

### An organization

| 4.x | 5.0 |
| --- | --- |
| `entryStepOfEvent`, `firstAvailableModel` | `findEntryStep`, `selectModel`: each answers an `Option`. A check that reads one must follow, such as refusing a timer's agent turn over the spending limit |
| `ActivityModelBinding`'s `windows`, `plan`, `account` | `...MODEL_BINDING_DEFAULTS`, then `maybeWindows`, `maybePlan`, `maybeAccount`. `resolve` answers an `Option` of one |
| `computeTakeAllowed({ workerScopedPool, registered })` | `maybeWorkerScopedPool`, `maybeRegistered` |
| `computeLauncherFunctions({ workerScopedPool })` | `maybeWorkerScopedPool`, `findOrganizationSiteUrl`, `getWorkerSessionToken` |
| Its `resources.firstAvailableModel` and `workerCapability` | `findAvailableModel` and `findWorkerCapability`. `modelChoiceAvailable` is required |
| `definition.review` | `definition.maybeReview` |
| `workflow.task.fields` encodes to a `Record<string, unknown>` | It encodes to an `object`. Check it with `Predicate.isObject` to read a field by its name |
| `retentionOf(graph, null)` | `workflowRetentionOf(graph)` |
| `WorkflowDefinition<any, any, any>` for a workflow of any kind | `AnyWorkflow`, or `AnyWorkflow<Services>` for ones a worker is to run. Only the workflow's own type can call a step's `run` |
| The launcher's `resources` and `readSpendingLimit` get a `GenericMutationCtx<any>` | They get a `GenericMutationCtx<GenericDataModel>`, and may still take the organization's own |
| `modelGroupDeclarationProblems` | Its input is complete: `resources`, `modelGroups` with `maybeTitle`, and steps of `{ id, kind, maybeActivityKind, maybeModelGroup }`. A problem has `maybeStep` and `maybeGroup` |

### A worker

| 4.x | 5.0 |
| --- | --- |
| `workOnce({ modelOffers, steps, fileStoreOf })`, and the two other loops | `...WORKER_DEFAULTS`, then `maybeModelOffers`, `maybeSteps`, `maybeFileStoreOf` |
| A client's `take`, null for nothing | `takeNext`, an `Option`. `heartbeatTarget`, `commentCalls` and `resourceCalls` are always there |
| `TakenStep`'s `lastFingerprint`, `modelResource`, `modelChoice`, `resources` | `maybeLastFingerprint`, `maybeModelResource`, `maybeModelChoice`, `maybeResources` |
| `WorkerFunctions`' `budgets`, `comments`, `resourceCall` | `...WORKER_FUNCTION_DEFAULTS`, then `maybeBudgets`, `maybeComments`, `maybeResourceCall` |
| `workflowOf`; `computeStepsOf({ step })` | `findWorkflow`; `maybeStep` |
| An agent runner's `forResource({ model })` and `usage` | `maybeForResource`, given `maybeModel`, and `maybeUsage` |

### A page

| 4.x | 5.0 |
| --- | --- |
| `mountActivity({ runtime, dark, onSelect, onComment, compare, panGroup, getVisibleRange, overlay, onFullscreenChange })` | `...ACTIVITY_VIEW_DEFAULTS`, then `maybeRuntime`, `theme`, `maybeOnSelect`, `maybeOnComment`, `maybeCompare`, `maybePanGroup`, `maybeGetVisibleRange`, `maybeOverlay`, `maybeOnFullscreenChange` |
| `view.update({ … })`, which kept what it left out | `...ACTIVITY_DEFAULTS`, then all that the diagram shows |
| `mountWorkflowInspection({ client, queries, compare, taskName, fileHref })` | `...INSPECTION_DEFAULTS`, then `maybeLive: Option.some({ client, queries })`, `maybeCompare`, `findTaskName`, `findFileHref` |
| `mountActivityLegend({ element, dark })` | `{ element, theme }`: `"device"`, `"dark"` or `"light"` |
| `activityRuntime(history, { metrics: "finished" })` | `finishedActivityRuntime(history, { localCounts: "available" })` |
| `differenceMark` | `findDifferenceMark` |

## Upgrading to 4.0

Existing Convex registrations and run records can stay in place. Older graphs retain their queue IDs,
labels and model routing. A package that still calls an earlier version of `Workflow.make` must resolve its
own compatible platform dependency until you update its source.

1. Give each step at least one [outcome](#outcomes-and-input-names). Move each line label to its outcome
   or input and keep the existing IDs and destinations.
2. Declare [model groups](#agent-models-and-decision-models) for agent and decision steps. Rebuild any
   generated workflows with a compiler that emits the outcome names and passes through the groups.
3. Deploy readers before new data producers. Strict snapshot decoders must accept optional `average`,
   `modelGroup` and `modelGroups` fields and the optional connector and allowance fields on model records.
4. Install the component and the organization’s model selection and authorization code before registering
   grouped workflows. Provide compatible workers for those steps. A claim without a matching model choice
   cannot take work from a grouped step.

Before replacing a registration, an organization can let an older worker finish interrupted or downstream
work. Set the internal `drainOnly: true` flag on the same steps in both `worker.oldestTakeable` and
`worker.take`. The component skips the input queues for all starting events. Only the organization sets
this flag, after checking the worker version, permissions and model choice against the registered workflow.

## A workflow

```ts
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { Option, pipe, Schema } from "effect"

export const review = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review",
  task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.String, good: Schema.Boolean, checkedAt: Schema.Number }) }),
  endStates: ["approved", "rejected"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeTitle: Option.some("Review submitted") } },
  steps: (step) => ({
    check: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: [{ id: "ok", label: "Passed" }, { id: "bad", label: "Needs changes" }],
      run: function* (task) {
        if (!task.fields.good) return pipe(Workflow.outcome("bad"), Workflow.withNote("the review found something to change"))
        return pipe(Workflow.outcome("ok"), Workflow.withFields({ checkedAt: Date.now() }))
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "ok" }, to: { end: "approved" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "bad" }, to: { end: "rejected" } },
  ],
})
```

A workflow, an event, a step, its activity and a line each start with their defaults, and name what differs from them.
What may be missing is an `Option` whose name starts with `maybe`.

A package that builds its steps as values of their own, to export them (as a compiled diagram binds its elements to
them), gets the same builder outside a workflow from `Workflow.stepsOf(taskSchema)` (1.1.0).

### What a step returns

A step ends in one of its end states with `Workflow.outcome("ok")`. Each of these adds something to it:

| Function | What it adds |
| --- | --- |
| `withFields({ checkedAt })` | Sets these fields of the task and leaves the others as they are. A field the task lacks, or a value of another type, fails to compile |
| `withNote(note)` | What the step has to say about the task, for its record and for later steps |
| `withFiles([{ name, bytes }])` | Files of the task. One of a name it has takes its place |
| `withFingerprint(text)` | What the step read of its inputs, given to its next run as `lastFingerprint` |
| `withUsed({ ...Workflow.NOTHING_USED, compiles })` | What it says it used that the worker can't see: compiles outside the metered `ProgramBuild`, and usage it paid for. The run keeps it as `reported`, apart from what was measured, and never adds it to a total. The worker measures the CPU of the processes it starts, and ignores a `childCpuSeconds` given here |
| `withListed(items)` | Every item of a declared list. `step.syncList` does this itself |
| `withOthers([write])` | Writes to other tasks, applied with the step's own result |

A write to another task starts with `Workflow.writeTo({ taskId, note })`. `inWorkflow(name)` names a workflow other than the
step's own, `settingFields(fields)` and `addingFiles(files)` change the task, and `requeuedBy(event)` sends it back through that event.

### Outcomes and input names

Each step declares one or more outcomes in `endStates`. An outcome names the queue that leaves the step.
Use a string for the ID or supply `{ id, label }` for a custom display name. Return its ID from `run`
and route that ID exactly once in `lines`, including retries and failures. A line that leads directly to
a workflow end finishes the task. Two outcomes that lead to the same step keep separate queues.

When migrating a handwritten workflow, move a line's `guard` to its outcome's `label` and name the
trigger with `events.<id>.maybeTitle`. Keep the existing event, step and outcome IDs and destinations to preserve
queued work and historical line IDs. Generic step helpers should accept a nonempty tuple such as
`readonly [string, ...string[]]`.

For a BPMN package, keep each display name in one place. The compiler can bind a diagram's guard to an
exported step with `Workflow.withOutcomeLabels(check, { ok: "Passed" })`. It rejects unknown IDs and
attempts to rename an already labelled outcome. Rebuild the package from its sources. Stored graphs still
use the existing line `guard` field, and older graphs without names display the trigger or outcome ID in words.

A step's `access` lists what its code may use: services (the platform's or an organization's) and the workflows whose
tasks it may read and write. Nothing listed grants nothing, a `run` that uses anything else fails to compile, and the
worker gives a run only what its step lists.

A workflow carries the npm package it comes from (1.11.0): `maybePackage: Option.some({ name, version, repository })` in `Workflow.make`,
which the definition holds as `package` (an `Option`). A workflow package's build writes it from
the package's own `package.json` and git remote (`jive-abstract-agentic-workflow` 0.4.0), so no one writes it by hand.
It stays out of the graph, so a release of the package that leaves the diagram as it was keeps the workflow's
`version`. The component's `workflows.register` takes it as `package` and keeps it on the workflow, `workflows.get`
returns it, and a registration naming none leaves the workflow with none rather than the package an earlier one named.

## Changing a registered workflow

Before replacing the graph, `workflows.register` checks the old queues and running steps in the same transaction.
Drain a queue before removing its input line or renaming its step. Let running workers finish before removing an
outcome or changing the step kind. If a running step loses its original input, retries can use its sole new
queue. Registration refuses an ambiguous retry destination or the loss of an active arrival event. An `InvalidGraph` error
leaves the existing registration and worker leases intact. The owner can still change budgets independently.

To route one step's decisions through `@convex-dev/state-machines`, pass `review` alongside `graph` at registration.
Set `step` to the step ID and `revision`, `approval`, `rejection` and `failure` to its four distinct BPMN outcomes.
The machine records one decision per completed review run. The graph still determines the next queue or end state,
and Jive still schedules workers and enforces limits. Decisions expire with their step runs.

To roll back, register the same graph without `review`. This also works while a worker holds a review.
The workflow keeps its graph version, budgets, tasks and prior decisions. Keep the component schema installed.

Every deploy registers every workflow again. A registration that changes nothing (the same graph, `review`, `hooks`,
`package` and pause) writes no row, since a row holds the workflow's whole graph, and leaves its timers and its daily
retention pass running on the jobs they have. It writes only a copy of the row that an earlier version left stale
(`registrationSummaries`, `registrationOverviews`, `registrationTimers`), or one it never wrote. One that changes the
graph, `review`, `hooks` or `package` replaces the row and starts the timers again in a new generation, as before; one
that changes only the pause writes the row once.
A timer whose next tick is gone (a tick that failed schedules no next one) or a retention pass that is gone starts again,
in a new generation, at the next registration: it looks for each timer's newest tick among the component's 64 newest
scheduled functions, and one it doesn't find there starts again too, which writes the row once and never leaves two
lines of ticks, since a tick of an earlier generation stops when it fires.

## What a workflow can do

- **Events:** a task, a request, a change to a field (which can resume a task waiting at an end state), a timer, and a
  declared item list kept in step by `step.syncList`. A workflow may have any number of them, of any kinds. A timer's
  turn task is what the schema decodes from the fields the timer names
  (`{ ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs, turnFields: Workflow.turnWith({ title }) }`, as
  stored), or from `{}` when it names none; so a workflow whose items arrive with required fields names its turn's
  values on the timer and its schema keeps refusing an item without them (2.1.0). A named field the schema lacks, or a
  required one left out, refuses the workflow at registration. An organization gives a timer of a workflow it installs its
  own turn with `Workflow.withTurnFields(workflow, eventId, fields)` (7.1.0), as it attaches a mapper with
  `withEventMapper`: the fields go through the same check, and a wrong one, an unknown event or one that isn't a timer
  throws, naming them, where the organization declares it. Nothing else of the graph changes. A timer's turn starts a
  task only when it can make progress: not while the workflow is paused, its first step's budget is full, or an earlier
  turn of the same timer still waits to be taken (2.1.0; before, a timer no worker took from added a waiting turn every
  period, 659 of them on
  one 5-minute timer). A first step that is a sub-workflow takes its task off the line at once, so there the earlier
  turn waits on its sub-workflow tasks instead: the workforce starts no turn while the newest turn in that step still
  has its first sub-workflow task to be taken, which no step has run or ended (6.12.1; before, an hourly timer whose
  sub-workflow no worker took from added a parent and its children every hour). Tasks are taken in the order they were
  made, so turns start again once that task is taken. The check reads at most four rows, each through an index, however
  many turns wait. A turn that starts none is kept as skipped with why (`events.skippedTimerTurns`).
- **Description (2.1.0)** comes from the workflow’s process documentation. `Workflow.make` stores it as
  `graph.description`. The host can display it above the diagram with [`showDescription`](dashboard/description.ts).
- **Steps:** code, a decision by a classifier, an agent, a sub-workflow (`step.workflow`, or `step.each` with `maybeCollect`), an inputs gate
  (`step.inputsChanged`), retries with a delay and a give-up end state, notes on a task that later steps read, and
  writes to other tasks (`Workflow.withOthers`) in the same transaction as the step's own result. A note written that
  way carries its writer as `by: { workflow, step, task }` (1.1.0; 1.0.0 put the writer in the note's words).
- **Bounded loops (1.9.0):** a line out of a step's end state can carry a `maybeLimit: Option.some({ times, giveUp })`, such as a loop
  back to an earlier step: after a task's flow has travelled it `times` times, the step's next end in that state leaves
  through `giveUp`, another of the step's end states, with why as a task note, and the run records `giveUp` as its end
  state. The count starts over when a change event resumes the flow. The dashboard shows the limit under the line's
  name.
- **Outside failures (2.5.0):** a run that failed because a service outside it could not do the work (a usage or rate
  limit, an overload, an outage) is no try, as in 0.x. The step fails with
  `OutsideServiceUnavailable({ service, reason, retryAt })`, where `retryAt` is an `Option` of the time in unix
  milliseconds when the service said it can work again. The worker reports it, and the run's record keeps it as
  `outside`. The run never counts toward the step's `retries.limit`, and never ends a streak of failed runs. Its task
  goes back to the place it held in its queue, ahead of every task that entered after it. No worker takes it before
  `retryAt`. When the service named no time, or one already past, it waits a minute after its first such failure in a
  row, doubling each time up to half an hour. Every other failure counts as a try, as before. The organization's `fail`
  worker function has to pass `outside` on to the component's `worker.fail`.
- **Sub-workflows (1.3.0):** a child at an end state one of its change events resumes is parked, not done. Its
  parent's step waits on, at no budget cost, and that end is no end of the step, so a parent line out of it is refused.
  `tasksAt` says where each parked child waits, in words (`inside`). `step.workflow({ workflow, returns })` copies
  the named child fields onto the parent as the step ends. To redo a child after its final end, send the parent back
  into its step, from another workflow's step with `Workflow.withOthers`, `Workflow.inWorkflow` and `Workflow.requeuedBy`; a child
  re-opened after its parent moved on is kept on the parent as a note.
- **Agents:** `AgentRunner` with no tools, a reading mode or a working mode with write scopes, a cached input, and a
  turn limit; the organization implements it.
- **Comments (1.8.0):** `WorkflowComments` reads a comment people left on an element of a workflow's diagram, with its
  conversation and a link to it, and lets the agent react, reply once per key and edit its own reply. The
  organization's server keeps the comments (`jive-abstract-organization`), and each call is made as the run that makes
  it. Like `Tasks`, the worker makes it per run, from its platform client's `commentCalls` (the organization's
  `commentGet`, `commentReact`, `commentReply` and `commentEdit` worker functions); a client without them refuses to
  start for a step that lists it.
- **Builds:** `ProgramBuild` builds the whole program, or (1.4.0) compiles one function's unit with
  `compileUnit({ address })`, saying whether it compiles and the compiler's first error; each unit compile counts as
  one of the step's compiles.
- **Queues:** requeue with a note, move tasks to the front, an in-progress limit per workflow or per field value (a
  lock across steps), and retention of records (7 days and the newest 10,000 runs by default, transcripts included: see
  [What retention deletes](#what-retention-deletes)).
- **Withdrawing a task (5.4.0):** `tasks.withdraw({ task, endState, note })` stops all further work on a task that
  should not have been made, such as feedback handed over by mistake. `endState` is one of the workflow's end states
  that no line leaves and no change event resumes; the call refuses any other (`EndStateNotFinal`).
  - A task waiting in a queue, or parked at another end state, goes to `endState` at once: `{ outcome: "withdrawn" }`.
  - A task in a step whose run changes nothing outside the platform goes there when that run ends, whether it
    completes, fails or loses its lease, and the step after it never starts: `{ outcome: "whenStepEnds", step }`.
    It goes there even when a newer version of the workflow no longer has that step (6.4.0). That run emits no step
    telemetry, since the step is gone and has no kind to report.
  - The worker running that step is told (6.4.0). The component's `worker.heartbeat` and `worker.complete`, and the
    workforce's and worker access's `heartbeat` and `complete` that call them, answer
    `{ withdrawn: { endState } }` instead of null (`runAnswerValidator`). `withdraw` writes the end state on the run's
    lease, so the heartbeat answers from the row it already reads and reads no task.
    - Told by a heartbeat, the worker stops the step and fails the run with why. The task goes to `endState`, and the
      failure spends no try and starts no failure streak. Told by `complete`, it has already kept what the step
      reported on the task.
    - Either way `workOnce` gives the run the outcome `withdrawn`, which a warm machine logs, never `completed` or
      `failed`.
    - The failed run's record still has status `failed`, with the worker's reason as its error, so `stepStats` counts
      it among `failed`. Its step telemetry says `withdrawn`.
    - In the worker's API, `IWorkflowPlatformClient.complete` and `heartbeat` return an `Option<TaskWithdrawal>`, and
      `WorkResult`'s outcome can be `withdrawn`.
    - A worker before 6.4.0 ignores the answer, so it runs the step to its end and calls the run completed, as before.
      A 6.4.0 worker against an organization before 6.4.0 is answered null and does the same.
    - A task withdrawn by a component before 6.4.0 has no end state on its run's lease, so only `complete` tells.
  - A task in a step that declares an `action` effect (it changes something outside, such as installing a file), or
    in a sub-workflow step, is refused with `TaskInProgress` until that step ends, since its run can't be cut short.
  - Withdrawing again answers `{ outcome: "alreadyWithdrawn", at, step? }` and changes nothing.
  The task keeps `withdrawn: { endState, at, note }`, which `tasks.get` returns, and a `withdrawn: <note>` task note.
  It is never sent back afterwards: `requeue` refuses it (`TaskWithdrawn`), a `writeOther` requeue skips it, a list
  sync leaves it, and a field change starts no change event on it.
- **Records:** every step run's worker, times, end state, error, spend (tokens by kind, requests, cost, compiles),
  CPU and memory, files and agent transcripts, read through the workforce's `stepStats`, `stepRuns`, `tasksAt`,
  `counts` and `task` queries. The CPU is the worker process's own (`ownCpuSeconds`) and that of the processes
  that ended and were waited for while the step ran (`childCpuSeconds`), which the worker reads with
  `getrusage(RUSAGE_CHILDREN)` on Linux and macOS. Where its system can't say, a run has no `childCpuSeconds`, its
  activity has no CPU figure, and `stepStats` counts it in `cpuSeconds.childUnknownRuns`. Both figures are the whole
  worker process's, so a process that runs two worker loops at once mixes their steps'.
  Spend, usage and compiles are what the worker measured (8.11.0): the agent runs of the metered `AgentRunner` and the
  builds of the metered `ProgramBuild`. What a step reports of itself with `withUsed` is kept on its run as `reported`
  and listed by `stepRuns` and `task`, but never added to its spend, its usage or `stepStats`, so a step that reports
  nothing, repeats a measured charge or overstates one leaves the totals as they are. A model call the step makes
  through its own `Resources` (a generation or classification resource) is one the worker sees but can't measure: the
  run's usage is incomplete (`usageIncomplete`), its activity has no usage figure, and `stepStats` counts it in
  `usageIncompleteRuns`, so an unknown amount never reads as 0. A call refused before it reached a connector counts as
  no use. Runs an older worker recorded have no `reported`: no published workflow reported anything. A worker of
  this version sends `reported` only for a step that reports, and an organization before 8.11.0 refuses that report.
- **Bounded Convex reads and OCC hygiene (5.6.0):** `workflows.counts` reads maintained per-place counters
  (`placeCounts`, backfilled atomically on registration for pre-existing workflows) instead of scanning every `flows`
  row; `worker.take` and `worker.fail` read `stepRuns` through tight indexed lookups (`by_task_step`, `by_task_note`,
  `by_flow_step_started`, `by_workflow_step_status_started`) and per-flow failure streaks (`flowFailureStreaks`) so
  database reads stay O(1) regardless of historical retries; and `workerModelReports` is keyed per
  `(workflow, account, device)` via `by_workflow_account_device` so concurrent multi-device polling on the same account
  never contends on a single row and `workflowFunctions`' `take` skips rewriting unchanged rows until half of their
  3-minute TTL has elapsed, keeping idle worker polls read-only.
- **Registration summaries:** each workflow's component keeps a summary of its registration beside its row
  (`registrationSummaries`: the graph's hash, the budgets, the pause and the package). Only `writeWorkflowRow` writes
  either, together, in one transaction, and `workflows.registrationSummary` answers it. The callers that only decide
  whether to ask anything of a workflow read it instead of the row and its graph: the workers' `budgets`, a waiting
  machine's `reportModels` and `waiting`, and the launcher's claim of a workflow whose machine steps have no room.
  - A workflow registered by an earlier version has no summary until its row is next written; until then it is
    answered from its row. Every deploy registers every workflow, which writes it, even when it leaves the row as it was.
  - `take` and the launcher's claims read the row itself. So a summary an earlier version left stale after a rollback
    (a pause or a budget set while it ran) can only make a machine ask in vain, or wait, between the push and the
    deploy's registration, which rewrites it. It never hands out work a pause or a budget of 0 forbids.
- **Registration overviews:** the organization's list of its workflows (`workflowViewFunctions`' `list` and
  `workflowFunctions`' `installedWorkflows`) asks each workflow's component once, `workflows.overview`, with the graph the
  app installs. While that is the graph registered, the component answers from a second copy of the row,
  `registrationOverviews` (the graph's hash, its `version`, the budgets, an owner's run limit and the package), and counts
  the places of the installed graph, so it reads no graph. Otherwise, and for a workflow registered before this copy was
  kept, it reads the row once. Its answer is what `workflows.get` and `workflows.counts` answered together, `TooManyRows`
  included; `counts` answers as before.
  - `writeWorkflowRow` writes it with the row and the summary, in one transaction.
  - It is a table of its own, never more fields on `registrationSummaries`: Convex refuses to deploy a schema a stored
    document doesn't match, and an earlier release's schema leaves a table it doesn't list unchecked, so a rollback still
    deploys.
  - A copy an earlier release left stale after a rollback (a run limit, a budget or a package changed while it ran) shows
    in the list until the deploy's registration rewrites it. A graph registered while it ran has another hash, so the row
    is read.
- **Timer ticks read no graph (7.0.3):** a timer's tick only learns whether the registration it was scheduled under is
  still the current one and how often the timer fires, so it reads a third copy of the row, `registrationTimers` (the
  generation the ticks carry, the next retention pass, and each timer's interval and where its turn enters the graph),
  never the row and its graph. A turn that can't progress (the workflow paused, an earlier turn
  still waiting to be taken, its first step's budget full) decides so from that copy and the summary, and reads no graph
  either; a turn that starts a task reads the row. The tick and the turn are still two mutations.
  - `writeWorkflowRow` writes it with the row, in one transaction. It is a table of its own because its generation and
    retention pass change at every start of the timers and every daily pass, which would run the queries that read the
    summary and the overview again; nothing live reads it.
  - A workflow registered by an earlier version has no copy until the deploy's registration writes one, even when it
    leaves the row as it was; until then its ticks read the row, as before.
  - An earlier release writes the row alone after a rollback. It starts the timers again, or removes the workflow, only by
    cancelling the row's retention pass, so a copy is taken to be the row's only while the pass it names is still to run;
    otherwise the tick reads the row, and the next registration rewrites the copy.
- **Reads that go on past their usual size (5.6.1):** these no longer act as if the rows past a limit were not there.
  - A step that starts a sub-workflow task for each item of a list goes on once all of them have ended, up to the 8,192
    items Convex holds in one list.
  - `tasks.find` answers fewer tasks than its `limit` only after looking at every one it could be. It looks at up to
    12,000 tasks of a workflow, or 12,000 at one place, and fails with `TooManyRows` past them unless it has found
    `limit` by then. At a place with more than 2,048 it needs the whole workflow to have no more than 12,000.
  - `stepStats` counts the newest runs that started in its range, up to 10,000 (as many as a step keeps by default)
    and, since 6.7.0, 8 MiB of them, and says from when it counted if it left older ones out (6.7.0, below).
- **Exact counts (5.6.2):** the tasks `workflows.counts` gives for each line, step and end state are exact, or it fails
  with `TooManyRows`. A place with 0 holds none, so a deploy can rely on it to see whether work is under way. It fails for a workflow that had more than 15,000
  flows, ended ones included, when it was first registered on 5.6: those can't be counted in one transaction. Check that
  number on the version that runs now before moving such a workflow to 5.6.
- **The newest of what was said and run (6.6.0):** a list a person or a worker acts on holds the newest rows, or says it
  left older ones out; a read that decides something reads every row or refuses.
  - A task's notes, as `tasks.notes`, `tasks.find` and a step's `notes` give them, are every note up to 1,024, oldest
    first. Past that come the newest 1,024, after one note no step wrote: `older notes on this task are left out: these
    are the newest`. Once more than 1,024 of a task's runs left a note, the notes of its newest 2,048 runs are read, so a
    task that runs a step again and again costs a take no more than that. The note `tasksAt` shows is the newest.
  - `tasks.get` gives a task's newest 1,024 step runs, oldest first, with `olderStepRunsLeftOut: true` only when it
    has older ones, so the answer for any other task is what it was before. `retractFeedback` leaves such a task as it
    is and refuses (`TaskRunsLeftOut`, which `POST /worker/feedback/retract` answers with 409), since what of its runs
    stays is told from every one.
  - The comment functions' `list` gives every comment on the version and `commentGet` every reply in the conversation,
    up to 4,000, each with its reactions; past that they fail with `TooManyRows`.
- **Step figures that say which runs they cover (6.7.0):** `stepStats` reads a step's runs newest first and stops at
  10,000 runs or 8 MiB of them, half of what Convex lets one transaction read, so it no longer fails for a step whose
  runs come to more, such as one on a one-minute timer with large runs.
  - It reads a few hundred runs at a time, sized for runs of up to 64 KB, or four times the largest it has read: a step
    of 100 runs takes one read, and 10,000 small runs about 50. Runs much larger than that are allowed, about 430 KB
    through worker access and up to Convex's 1 MiB through the organization's own `complete` and `fail`, so it can still
    fail where, going back in time, some forty runs of 430 KB or sixteen of 1 MiB follow runs of 16 KB or less.
  - When it leaves out older runs in the range, its answer has `countedSince`: the figures cover exactly the runs that
    started in `[countedSince, until)`, and asking with `until: countedSince` gives the ones before. Runs that started
    at the same moment are counted or left out together.
  - An answer that counts every run has no `countedSince` and is what it was before 6.7.0.
  - The dashboard's step panel then says its stats cover the runs that started in the last so long, and the pie names
    the steps that count only their newest runs.

## Doing work once: claiming a key

Some work must happen once however many tasks carry it. When two people approve the same plan at the same moment, two
tasks run side by side, and only one of them may carry the plan out. Each asks to claim the plan's key for itself, and
the platform answers which task holds it:

```ts
const tasks = yield* Tasks.Tasks
const claimed = yield* tasks.claimKey({ key: `ack:${plan}`, takeOverFrom: ["failed"] })
if (claimed.kind === "heldByOther")
  return pipe(Workflow.outcome("alreadyApproved"), Workflow.withNote(`the plan ${plan} was taken up by task ${claimed.taskId}`))
// This task holds the plan's key: it carries the plan out.
```

- The first task to ask holds the key. Convex runs the claim as one transaction, so of two tasks asking at once, one
  holds it and the other is told so.
- The same task asking again still holds it, from the same run or a later one, so a run that failed, or whose report
  was lost, is tried again and goes on.
- Every other task is answered `{ kind: "heldByOther", taskId, at }`: which task holds the key, and where that task is
  now, as `Tasks.find` says it.
- Keys belong to the step's own workflow. Another workflow can use the same words for its own keys.
- `takeOverFrom` names end states of the workflow. A holder that ended at one of them gives the key up to the task
  asking now, so one failed approval doesn't block its plan forever. A holder anywhere else keeps it: while it runs or
  waits, once it was moved by hand or sent back in front of a step, and once it ended at another end. A task withdrawn
  while its step runs keeps the key until that run ends, at the end it was withdrawn to. A holder that no longer exists
  gives it up. Of two tasks taking a key over at once, one holds it. A name that is no end state of the workflow is
  refused (`NotAnEndState`).
- A claim goes with its task, when retention deletes a timer's turn task, and with its workflow, when `remove` deletes
  it. Nothing else gives a key up: a claim never expires, and no task waits for one.
- Importing tasks into a paused workflow brings no claims along, so a claim made before the import doesn't hold after it.
- A claim reads a fixed few rows however many tasks the workflow has: its registration, the asking task, the key's
  row, and, when another task holds the key, that task and the flow that brought it in. Deleting a task that holds no
  key reads nothing more than before; one that holds some reads one row per key.
- A key is 1 to `Tasks.MAX_CLAIM_KEY` (200) characters, and a task holds at most `Tasks.MOST_CLAIMS_PER_TASK` (16) keys;
  one more is refused (`TooManyClaims`).
- The step's access lists its own workflow in `tasks.write`, since a claim decides which task does the work:
  `access: { ...Workflow.NO_ACCESS, tasks: { read: [], write: ["commentAnswering"] } }`. A step without it is refused
  (`AccessRefused`), and so is a run that isn't running, of another workflow or of another machine.
- An organization offers it through the workflow function `claimKey` and the worker mutation `claimKey`, which
  `WorkflowReferences.maybeClaimKey` connects; on a worker, `WorkerFunctions.maybeClaimKey` names the worker mutation.
  With none, a claim fails saying so, and the run fails. Workers of earlier versions never call it, and the component
  keeps the claims in a table of their own (`keyClaims`) and on each task that holds one (`claimedKeys`).

## A workflow's tasks, by hand (7.3.0)

An organization's `workflowViewFunctions` give a person four more functions beside `counts` and `task`. Each takes
`workflow` and `sessionToken` and reaches only that workflow's own component, so a task of another workflow is no task
of it.

| Function | Who | Takes | Answers |
| --- | --- | --- | --- |
| `tasks` (query) | member | `paginationOpts` | a page, newest first: `{ id, createdAt?, fields, endedAs?, at }`, where `at` is `{ step }`, `{ end }`, `{ line }` or `{ manual: <step> }` |
| `taskNotes` (query) | member | `task`, `paginationOpts` | a page of every note, oldest first, or null for no such task |
| `createTask` (mutation) | owner | `fields`, `event?` | `{ task }`, through the organization's own `createTask`, which checks the fields against the task schema; without `event`, the workflow's one task event, and with several an `EventNeeded` error naming them |
| `moveTaskTo` (mutation) | owner | `task`, `step` | `{ status: "moved", step }`, `{ status: "running", step }`, `{ status: "notFound" }` or `{ status: "refused", reason }` |

A page gives at most 100 tasks or notes, whatever it asks for. A task's place in the list is its place in the
workflow's tasks, so tasks made while a reader pages come before the pages already read. Notes page in the order
their records were made: a run's note where its run started, a note left on the task where it was left, each with the
`at` it was said at. So a run's note can come before a note left while that run went on, though its `at` is later. A
note left on the task later, and the note of a run that starts later, come after every page already read; the note of a
run still going while a page is read does not: it appears where that run started, which may be in a page already read.
The pages read the indexes every task already has, so 7.3.0 adds no index.

**A move** sets the next step of a task without an event, in one transaction:

- A task in a step now (a run going, a run interrupted, or a sub-workflow step waiting on its tasks) answers `running`
  with that step, and nothing changes or is scheduled.
- Otherwise the flow that brought the task in goes to the back of the queue in front of the step: its one line's, or,
  for a step with several lines into it, the step's **manual-entry queue** (`manual:<step>`). That queue is a place of
  the step, not a line, so the workflow's graph, version and registration don't change. The step takes from it in queue
  order with its lines, the longest waiting first. The move is noted on the task.
- The task starts there as it would arrive anew: its counts of limited lines start over, a retry delay and its failures
  in a row are dropped, and an end it had reached is left, so retention keeps it. A task in a manual-entry queue counts
  toward the in-progress limit, which never holds it back. Its other flows, which change events started, stay put.
- A withdrawn task, a sub-workflow's task whose parent was told it ended, and a task with no single flow that brought it
  in are refused, each with why. A task already waiting in front of the step stays where it is and answers `moved`.
- An unknown step is an `UnknownStep` error naming the workflow's steps.

Every reader knows the manual-entry queue: `counts` gives `manual: [{ step, tasks }]` only while one holds tasks,
`tasksAt` in front of a step and `tasks.find` at `inFrontOf` include it, `find` says `at: { manual }` of a task there,
the activity page shows it waiting in front of its step, and a laptop's wait, the launcher's wake and its machine demand
all see it to take. A worker older than 7.3.0 can't read `at: { manual }` from `Tasks.find`, so upgrade the workers of
workflows whose steps read other tasks before moving a task they may find.

## A run's transcript

A member reads a run's transcript through `workflowViewFunctions`' `transcript` action, which names the run and never
a file: `{ workflow, task, step, call, transcript, from?, sessionToken }`, where `call` is the run's try of the step, as
`stepRuns` and `task` give it, and `transcript` counts the run's `transcripts` from 0. It answers one of:

| `outcome` | When | With |
| --- | --- | --- |
| `text` | the file is UTF-8 text | `name`, `size` in bytes, `from`, `text`, and `next` while any is left |
| `notText` | the file's bytes aren't UTF-8 | `name`, `size` |
| `gone` | the file was stored and is deleted | `name` |
| `onWorker` | the run's worker kept the file in its own file store, such as `DirectoryFileStore` | `name` |

A part is at most `TRANSCRIPT_PART_BYTES` (2 MiB) of the file, from byte `from` (0 when left out), cut before the
character the limit would split; pass `next` as `from` for the next part. A `from` no part gave is an
`InvalidTranscriptPart` error. Convex storage reads a file only whole, so each part costs a read of the whole file: a
transcript up to 2 MiB comes in one call, and one at the 5,000,000 bytes a worker may store in three.

A run's record lists what its worker reported, so a reference there proves nothing. A file stored on the organization's
server is read only when its `workerFiles` row says that run stored it (a row from 8.6.0 or earlier names no run, and
then its workflow and task have to be the run's); every other
transcript, and a run or transcript that isn't there, is one `TranscriptNotFound` error that says nothing of what is
stored. Anyone but a member is refused with `WorkflowAccessRefused`, a worker's and a CI job's token included. The text
comes back in the answer: no link to the file is made.

The organization exports `transcript` and the internal `transcriptFile` query, which `transcript` alone calls, from its
`workflowView` module (`viewModule` in `WORKFLOW_VIEW_DEFAULTS`).

## A workflow page's reads

A workflow page shows the tasks running and waiting now, and, in its Finished view, figures over the tasks that finished
in the last hour, day and week. It gets them from two reads of the organization's `workflowViewFunctions`. Each takes
`workflow` and `sessionToken`.

| Read | Answers | How a page reads it |
| --- | --- | --- |
| `activityNow` | Each place's first 50 tasks running and waiting, how many when there are more, and the routing of the workflow's model groups (`ActivityNow`) | Follow it: it reads only the queues and the runs of the tasks steps run, so it costs the same however much history there is |
| `activityFinished` | The 1-hour, 24-hour and 7-day windows ending at `asOf` (`ActivityFinished`) | Read it once when the Finished view opens, and again at each five-minute mark while it shows and the page can be seen, with `asOf` at the end of that five-minute step. Never follow it: it reads the whole week, and a subscription reads the week again each time a task finishes. Read this way, a page left on Finished costs twelve reads an hour. |

`activityRuntimeOf({ asOf, now, maybeFinished })` puts the two answers together into the `ActivityRuntime` the diagram
draws, with the figures one `activityRuntime` answer has. Without a Finished answer, every window is null, which the
diagram shows as unavailable. `activityFinished` answers null for arrivals (`count`) and for the steps' and edges' own
completions (`completed`), which no page shows.

The diagram keeps that timing itself: give `mountActivity` and each `update` `maybeReadFinished`, a function that reads
`activityFinished` once, and give as `maybeRuntime` the followed `activityNow` answer put together with no Finished answer.

```ts
import { activityRuntimeOf } from "@jive-sh/workflow-platform"
import { ACTIVITY_DEFAULTS } from "@jive-sh/workflow-platform/dashboard/activity.ts"

client.onUpdate(api.workflowView.activityNow, { workflow, sessionToken }, (now) =>
  view.update({
    ...ACTIVITY_DEFAULTS,
    workflow: definition,
    maybeRuntime: Option.some(activityRuntimeOf({ asOf: Date.now(), now, maybeFinished: Option.none() })),
    maybeReadFinished: Option.some((asOf) => client.query(api.workflowView.activityFinished, { workflow, asOf, sessionToken })),
  }),
)
```

`activityRuntime`, the two in one answer, is deprecated. It stays for pages that still follow it, but it reads the week
again on every change to the workflow's tasks.

## What retention deletes

Once a day each workflow deletes the records it no longer keeps. What it keeps is its `retention`, which a step may set
for itself: `{ days, keepAtLeastRuns }`, 7 days and 10,000 runs where neither says.

- **A step run** goes once its task has ended and the run ended more than `days` ago, unless it is one of its step's
  newest `keepAtLeastRuns`. Its note stays on its task. **Its transcripts go with it**: the stored files are deleted, and
  nobody can read them again.
- **A turn task**, one a timer made, goes the same way once it has ended, with its flows, runs, notes and the runs'
  transcripts, unless it is one of the newest `keepAtLeastRuns` at its end state.
- **A task an item made** (a `task` or `request` event, a list, `createTask`, a feedback item) is the work's state, not its
  history, and is never deleted, nor are its files.
- `remove` deletes a workflow with all its tasks and runs, and the runs' transcripts.

The component deletes records but can't reach the organization's file storage, so it queues each deleted run's
transcripts with the run's workflow and task, and schedules the organization's `releaseFiles` mutation, which deletes
them in batches of 50, a transaction each. A run's record holds what its worker reported, so `releaseFiles` deletes a
stored file, with its `workerFiles` rows, only when those rows say the deleted run stored it, and the task, if it is still
there, doesn't name it among its own files. Every other reference leaves its file where it is. A deletion that releases
no transcript reads nothing for it and schedules nothing.

A transcript belongs to the one run that stored it. `POST /worker/files` records the run on the file's `workerFiles` row,
and `complete` and `fail` refuse a run whose measurements list a transcript stored on the organization's server that the
run didn't store, as they refuse a file stored for another task: `WorkerRefused`, "a file the run reports wasn't stored
for its task", before anything is written. So no two runs share a stored transcript, and deleting one run never takes
another's. The check reads one `workerFiles` row per stored transcript the run lists, and nothing for a transcript its
worker keeps. A row stored by 8.6.0 or earlier names no run: a run of its task may still report it, and `releaseFiles`
deletes it only once its task is gone with all its runs, since another run of the task could name it.

The organization exports `releaseFiles` from its `workflows` module, where `register` finds it. An organization that
doesn't export it yet keeps working: its workflows are registered without the hook, queue nothing, and keep the
transcripts of the runs they delete. A `releaseFiles` that fails is scheduled again by the next registration, which
every deploy makes.

The transcripts of runs deleted before 8.6.0 stay stored: nothing cleans them up. Nor do those stored by 8.6.0 or
earlier whose runs are deleted while their task stays. Nor are other files a task
no longer names deleted: the files of a deleted turn task, or one a later run replaced.

## Importing tasks into a paused workflow

Use `taskMigration` in deployment code for a one-time transfer. Register the destination paused, stop producers,
drain workers and pending writes, and check that the component belongs to this workflow alone. The mutation checks
the current registration, pause flag, running runs under every budget and outstanding component leases on each call,
including retries. Keep the workflow paused until you have checked the imported tasks and notes.

Read `components.review.tasks.migrationOwner` with `{ workflow: "review" }` from trusted deployment code after
registration. Pin its result in the deployment alongside the component reference. For example, in a temporary
Convex module with that result saved as `reviewOwner`:

```ts
import { taskMigration } from "@jive-sh/workflow-platform"
import { components } from "./_generated/api"
import { reviewOwner } from "./reviewOwner"

export const importReview = taskMigration(components.review, reviewOwner)
```

Call the internal mutation once per target task. Validate fields with the destination task codec and resolve required
references before starting. For example, this task is waiting on the line from the arrival event to the check step.

```ts
const task = await ctx.runMutation(internal.migration.importReview, {
  workflow: "review",
  key: "item-42",
  sourceId: "items:9007199254740993",
  sourceKeys: ["repairs:51"],
  fields: { title: "Check this item" },
  startedBy: "arrive",
  at: { line: "event.arrive>step.check" },
  createdAt: 1764547200000,
  enteredAt: 1764547200125.5,
  notes: [{ at: 1764547200125.5, ordinal: 0, note: "Ready for review" }],
})
```

- Keep source IDs as exact strings. Associate the returned native task ID with `sourceId` and each additional
  `sourceKeys` entry in your migration map. The target `key` defaults to `sourceId`. A single transaction records the
  original Convex snapshot, source bindings, task, arrival flow and notes. An identical retry returns the same ID
  even after live edits. Reusing a source ID or key with different input fails. Each snapshot must fit a Convex document.
- Use a task, request or list event for `startedBy`. For a list, `key` must match the string field named by the event.
  Existing list entries cannot be replaced. For a workflow end use `at: { end: "done" }`. An end with an outgoing
  line remains a queue. Only an end without an outgoing line sets `endedAs`.
- For an interrupted code or agent step use `at: { step: "check", from: "event.arrive>step.check" }`. This reserves
  one in-progress task without creating a run, worker, child or lease. After a separate resume, a worker can take the
  step once and retry from the specified line on failure. Carry over limited lines as `travelled: [{ line, times }]`,
  consecutive failures as `priorFailures` and a pending retry deadline as `notBefore` in Unix milliseconds. For child work supply the queue before the sub-workflow.
- Supply Unix milliseconds including fractions. Notes with equal timestamps use `ordinal`, defaulting to input order.
  Supply `by` only for a resolved writer with workflow, step and task. Keep other provenance in the source archive.
  Check `tasks.get`, `tasks.find`, `tasks.notes` and `places.tasksAt` before removing the temporary module. They give a
  task's newest 1,024 notes and runs, and say when they leave older ones out.

Keep the migration and component references out of public functions, worker routes and workflow hooks. The internal
mutation rejects authenticated user and worker identities. A deployment admin credential grants migration authority, including direct access to installed components.
Never distribute it to workers. Use a synced session scoped to the worker.

## Steps on compute workers (2.3.0)

A workflow names the resources it needs and declares each resource's provider, type and permissions.
The organization running it binds those names to instances from its connectors. A step can describe the
machine it needs using those names. The platform starts machines for waiting tasks within the workflow's
budgets and removes idle machines after their acquired runs finish, unless the workflow keeps them warm
([Keep machines warm](#keep-machines-warm-620)).

For example, this workflow runs its report step on a Bun image with a read-only source directory and a writable
output directory. The image must contain the workflow module and the platform worker at the paths the command uses.

```ts
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { Option, pipe, Schema } from "effect"

export const reports = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "reports",
  task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 2 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  resources: {
    machines: { provider: "compute", type: "worker", permissions: ["run"] },
    source: { provider: "compute", type: "filesystem", permissions: ["mount"] },
    output: { provider: "compute", type: "filesystem", permissions: ["mount"] },
  },
  steps: (step) => ({
    report: step.code({
      ...Workflow.STEP_DEFAULTS,
      access: { ...Workflow.NO_ACCESS, resources: ["machines", "source", "output"] },
      maybeMachine: Option.some({
        image: "registry.example.org/reports:1", module: "reports/workflows", most: 2,
        command: ["bun", "/work/node_modules/@jive-sh/workflow-platform/worker/compute-worker.ts"],
        cpus: 2, memoryGib: 4, network: { kind: "internet" }, timeoutSeconds: 600,
        filesystems: [
          { filesystem: "source", path: "/source", readOnly: true },
          { filesystem: "output", path: "/output" },
        ],
      }),
      endStates: ["done"],
      run: function* ({ fields }) { return pipe(Workflow.outcome("done"), Workflow.withNote(fields.title)) },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "report" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "report", endState: "done" }, to: { end: "done" } },
  ],
})
```

List one worker resource with `run` permission in the step's access and include each mounted filesystem
with `mount` permission. Use `filesystems: []` for no mounts. Omitting `readOnly` or setting it to `false` permits writes.
A mount can hold the step's bare git mirrors (`gitMirrors`, 6.8.0): see
[Repository affinity and git mirrors](#repository-affinity-and-git-mirrors-570-680).
The network can be `none`, `internet`, or `addresses` with an address list and optional ports. The worker needs
access to the organization's Convex and HTTP endpoints. A command that installs packages also needs registry access.
`machineCommand(packages)` builds a Bun install command for the workflow package's own versioned packages; the machine
installs the platform beside them at the version its organization's server runs
([Which platform a machine runs](#which-platform-a-machine-runs-630)), as whatever user the image runs as
([An image whose user isn't root](#an-image-whose-user-isnt-root-704)). The bundled worker has no `AgentRunner`. A step that declares that service needs a custom worker command
that provides it. For a model bound through a connector, the runner must implement `maybeForResource`. The graph
validator recognizes the bundled entry point and the generated install command. A custom wrapper is responsible
for providing the services its steps declare.

### Keep machines warm (6.2.0)

By default a machine exits once no task waits for it, and the next task waits for a new machine: in one live check a
2-second step started 69 seconds after its task arrived. A workflow can keep its machines warm instead, with `keepWarm`
beside its other settings:

```ts
export const reports = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "reports",
  keepWarm: { kind: "idle", seconds: 300 },
  // …the rest as above
})
```

| `keepWarm` | What the workflow's machines do |
| --- | --- |
| `{ kind: "never" }`, the default | Exit once no task waits for them, as before 6.2.0. The graph leaves the setting out, so a workflow that doesn't set it keeps its version. |
| `{ kind: "idle", seconds }` | Wait `seconds` after their last task for another one, then exit. Each task restarts the wait. |
| `{ kind: "always" }` | One machine of each step that declares one stays available, started even when no task is waiting. |

The setting covers every step of the workflow that declares a machine. A machine still runs only the step it was
started for.

What it costs: with `always`, each step that declares a machine has a machine running all day, every day, whether or
not a task comes, so you pay for that machine around the clock (on DigitalOcean, the droplet its `cpus` and
`memoryGib` pick). With `idle`, you pay for each machine's `seconds` of waiting after each task. While it waits, a
machine makes no calls on a timer: it is told when a task comes.

How a warm machine works:

- It has no fixed lifetime. The launcher asks the connector for a machine without `timeoutSeconds`, and the machine
  runs until it exits or is removed. Its step's `timeoutSeconds` limits each task instead: the worker stops a run that
  passes it and leaves the run to its lease, so the run fails as one whose machine passed its deadline does.
- Its session still ends. The launcher gives it a session that ends 30 minutes past one task's limit, and the machine
  renews it between tasks through the launcher's `renew`, about every 25 minutes. It takes a task only while its session
  covers the task's whole `timeoutSeconds`, and the organization's take check refuses one otherwise. The launcher
  refuses a renewal once the launch is draining or has ended, or once its assignment, binding, `keepWarm` or platform
  version has changed.
  A thread of the worker's own ends the worker process with exit code 1 once the session passes its deadline without a
  renewal, whatever the step is doing, and the connector then removes the machine.
- It waits without asking on a timer: it watches the launcher's `waiting`, a live query, and asks `take` once each time
  the answer shows a task its step could take.
- It never holds back other work. When another step's waiting task needs the room an idle warm machine holds in a
  budget or under `most`, the launcher drains the warm machine, and the task's machine starts once it is gone.
- Pauses, the spending hold, budgets, `most` and the checks before a machine is created apply to warm machines too,
  including the one `always` starts with no task waiting. A paused workflow keeps no machine warm, and `always` starts
  none for it.
- A warm machine is removed when its workflow is uninstalled, its binding or `keepWarm` changes, the organization
  upgrades the platform (6.3.0), or its session's deadline passes.

What the organization needs:

- Export `renew` and `waiting` from its launcher module, beside `wake`, `launch`, `worker`, `launched`, `claim` and
  `settle`. These two are public: a warm machine calls them with its own session, and they answer only that machine's
  launch.
- A connector that creates a machine without `timeoutSeconds` (`jive-connector-digitalocean` 0.7.0 and later). A
  connector may still cap a machine's total lifetime; a warm machine it stops is replaced like any other.
- A `getWorkerSessionToken` that gives the same token for the same launch and deadline, with no call outside the
  deployment: the launcher also calls it in `renew` and in `waiting`.

A droplet the platform can't remove: a warm machine removes itself when its launcher no longer may, as after an
uninstall or a move of its worker binding to another pool. If its whole system is dead at that same moment, so that its
own thread can't end it either, its launch ends as `expired with connector cleanup unconfirmed` and the droplet stays.
Find it in the DigitalOcean control panel by its `jive-worker-…` tag and delete it by hand.

### Which platform a machine runs (6.3.0)

A machine runs the platform version its organization's server runs, and a workflow package names only its own packages:

```ts
command: machineCommand(["convex@1.51.0", "effect@4.1.7", `${manifest.name}@${manifest.version}`]),
```

- The launcher puts the version it runs in each machine's environment as `JIVE_PLATFORM_VERSION`, read from the
  platform's own `package.json`, as its release stamped it (`6.3.0`, or `6.3.0-preview-<sha>` for a preview).
  `machineCommand` installs `@jive-sh/workflow-platform@$JIVE_PLATFORM_VERSION`.
- A `@jive-sh/workflow-platform@…` entry in the list is left out, so a package published before 6.3.0 that still names
  one installs its organization's version without a new release. Its graph changes once, when its organization upgrades
  to 6.3.0, because the install command does; after that, a platform upgrade changes no workflow's graph or version.
- Each launch records the platform version that started it. Upgrading the platform drains every machine started by the
  previous version, as a changed binding does: a machine finishes the run it holds, takes no other, a warm one is
  refused its next renewal, and the launcher starts machines of the new version for the waiting tasks.
- The compute worker checks at start that it runs the version in `JIVE_PLATFORM_VERSION`. When it doesn't, it takes no
  task and exits with code 1, saying for example `this compute worker can't start: it runs @jive-sh/workflow-platform
  6.3.0, but its organization's server runs 6.4.0`. An image with the worker already in it needs rebuilding at the new
  version after each platform upgrade, or its command can install the worker at start with `$JIVE_PLATFORM_VERSION`.
  Workers from before 6.3.0 don't check.

### A machine that ends before taking a task (6.3.0)

A machine whose worker fails before it takes any task (a wrong version, a package that doesn't install, a missing
variable) costs a machine and leaves its task waiting. The launcher keeps why, and stops starting such machines:

- It records `endedBeforeTask` on the launch and keeps the last 500 characters of the machine's output as the connector
  returned it, with every organization session token in it replaced by `[session token removed]`. The output stays on
  the launch row. Members read it on the workflow page's `machines` resource, through `machineLaunchUses` and the
  member-only `requirements` query, for example `failed (exit 1) before taking a task: this compute worker can't
  start: …`. No public function returns it.
- Once 3 machines of a step in a row, with the same fingerprint and platform version, end before taking a task, the
  launcher holds the step: it starts none of its machines, the one `keepWarm: { kind: "always" }` keeps included. An hour
  after the last one ended, it tries one machine, and only one at a time, however many tasks wait. The page says when:
  `… (3 in a row for step render, so its next machine starts no earlier than 2026-12-31T01:23:45.000Z, or once its
  package, image, binding or platform version changes)`.
- The hold ends when a machine of the step takes a task, when the next try exits cleanly, and at once when the step's
  fingerprint or the platform version changes, as a fixed release of the workflow package does.

### An image whose user isn't root (7.0.4)

A machine runs its image as the image's own user. `jive-connector-digitalocean` starts the container without `--user`
and with `--security-opt no-new-privileges`, so nothing in it can become root. `machineCommand` needs no root, so a step
can name an image whose default user isn't root, unchanged:

- On an image that runs as root, it installs into `/work`, as before.
- On any other, it installs into a new directory in the temporary directory (`$TMPDIR`, or `/tmp`), which `mktemp -d`
  makes so that only that user may read or write it (mode 700). Where that user's home can't be written, as for a user
  the image has no account for, Bun keeps its install cache in that directory too. The worker, the step and the step's
  checkouts all run as that user.
- The machine's session token reaches the worker on a descriptor, in no environment. No file the platform writes holds
  it, another user of the machine can read neither the worker nor the install directory, and git never gets it.
  Programs of the same user are kept out too: see [A step's programs and the machine's session](#a-steps-programs-and-the-machines-session-8100).
- An image without Bun stops before the install, saying `machineCommand: this image has no bun, which installs and runs
  the platform's worker: use an image with Bun`. An image without `sh` can't run the command at all: Docker says
  `exec: "sh": executable file not found in $PATH` and exits with 127. The launcher keeps the end of either on the launch
  (`endedBeforeTask`) and holds the step after three in a row.
- A step whose machine keeps git mirrors checks when it starts, before it takes a task, that the image has git and, unless
  the mount is read-only, that its user may write the mount. Otherwise it takes nothing and says, for example, `this
  compute worker can't start: its step keeps git mirrors (gitMirrors), but user 10001 may not write /mnt/mirrors, where
  the mirrors are kept (EACCES): …`. Who may write a share is set where the share is made, never by the image, so a share
  a non-root image mounts read-write has to be writable by that image's user. `withGit` can't install git as a user
  other than root: use an image that has git.
- The connector runs the image's own entrypoint, with the command as its arguments. An image whose entrypoint doesn't run
  the arguments it is given can't run `machineCommand`: Bun's `distroless` tags, for example, run everything with `bun`.
  Use an image whose entrypoint runs its arguments, as Docker's own images and most others do, or none.
- Each workflow that uses `machineCommand` gets a new graph and version once, when its organization upgrades to 7.0.4,
  because the install command's text changed, as at 6.3.0. Nothing else changes for an image that runs as root.

CI runs `machineCommand` in `oven/bun:1` as root, and in an image built on `oven/bun:1-alpine` whose default user is
10001, with no home, to see where each installs. In the second, it checks that another user reads neither the session
nor the install, that git mirrors work on a volume the user may write, and that they fail at once, naming the path, on a
volume or a repository folder the user may not write. It also runs the command on images without Bun and without `sh`.

### A step's programs and the machine's session (8.10.0)

A program a step starts runs as the same user as the worker, and on Linux a process may read the environment and the
memory of any other process of its own user. So the session reaches the worker in no environment, and the worker is
unreadable to every other process:

- `machineCommand` moves the session from `JIVE_ORG_SESSION_TOKEN` into a variable of its shell, which no program gets,
  before it installs anything. The install runs no package's install script (`bun add --ignore-scripts`), so no package
  code runs while the shell holds the session.
- The shell then starts the worker with `exec`, so the worker takes its place, with the session on descriptor 3, fed by
  a here-document through a pipe, and `JIVE_ORG_SESSION_FD=3` saying so. Neither the worker's environment nor the one
  Bun gives every program it starts holds the session.
- Before it reads the session, the worker makes itself unreadable to every other process, with Linux's
  `prctl(PR_SET_DUMPABLE, 0)` ([prctl(2)](https://man7.org/linux/man-pages/man2/prctl.2.html)). It then reads the
  descriptor to its end and closes it.
- git and `flock`, which the worker starts itself, get its environment without any `JIVE_` variable.

What this protects:

- A program a step starts, such as a build, gets no session in its environment, and can't read the worker's environment
  (`/proc/<pid>/environ`) or its memory (`/proc/<pid>/mem`). The worker still reads its own, so measurements, heartbeats
  and the session watchdog work as before. It writes no core dump.
- This holds for a worker that runs as root in its container, as on `oven/bun` images: root reads it only with the
  `CAP_SYS_PTRACE` capability, which Docker doesn't give a container unless asked, and `jive-connector-digitalocean` never
  asks for it. Even then, the worker's environment holds no session.
- A machine where the call fails takes no task and ends saying why, for example `this compute worker can't start:
  prctl(PR_SET_DUMPABLE, 0) failed, returning -1, so other processes of its user could read its environment and memory,
  its session among them`. The launcher keeps that line on the launch (`endedBeforeTask`).

What it doesn't protect:

- A program that has `CAP_SYS_PTRACE`, such as one in a container started with `--cap-add SYS_PTRACE` or `--privileged`,
  or root on the machine outside the container.
- Code that runs inside the worker: the workflow's own module, the packages it imports, and the step's code. It holds
  what the worker holds.
- What a step hands over itself: a value it passes to a program in its arguments, its environment or a file, such as a
  result of a resource call.
- A worker started another way than by `machineCommand`, such as an image that starts it with its own command: it takes
  the session from `JIVE_ORG_SESSION_TOKEN`, where the programs it starts with Bun's default environment get it too. The
  worker still makes itself unreadable, and git and `flock` still get no `JIVE_` variable.
- Other systems than Linux: the worker does nothing there.

A package whose install script a step needs, such as one that downloads a binary, can get it two ways: on an image that
has the package installed with its script already run, or from the step, whose programs get no session, for example
with `bun pm trust <package>`, which runs that package's scripts. Neither the platform nor the `jive-agentic-workflow-*`
packages need an install script on a machine: of what they install, only esbuild, which `convex` depends on, has one
that Bun runs by default, and the worker never uses esbuild.

A platform without `worker/session-descriptor.ts` reads the session only from `JIVE_ORG_SESSION_TOKEN`, so
`machineCommand` hands it over on a descriptor only to a platform that has that file, and puts it back in
`JIVE_ORG_SESSION_TOKEN` for any other. A worker started by a command that names no descriptor takes the session from
`JIVE_ORG_SESSION_TOKEN`. The command's text is part of each step's machine, so each workflow that uses `machineCommand`
gets a new graph and version once, when its organization upgrades to this release: the launcher drains the machines
started for the old one, each finishing the run it holds, and starts machines of the new one for the tasks that wait.
No task is lost.

CI runs `machineCommand` with this repository installed as the platform, beside a package whose install script would
write what it found of the session, on the runner and in `oven/bun:1` as root. A step starts programs that try to read
the session. CI checks that they find it neither in their own environment nor in the worker's, nor in its memory, that
root with `CAP_SYS_PTRACE` finds no session in process 1's environment, that the install script never runs, and that a
machine whose call fails takes no task. It checks that dash, busybox's ash as a user other than root, and bash feed the
session's descriptor through a pipe.

### Bind the launcher in the organization

Bind `machines` to a pool and each filesystem to its `<pool>/<name>` ID on the same connection, for example
`computeDigitalOcean:<connection>`. The workflow names no connection, credential or provider function.
The optional `machine.module` defaults to `<registered package name>/workflows`. Supply it explicitly for
an unpackaged workflow. Set `machine.most` to preserve a lower resource cap. All machine declarations on one
worker resource must agree on that cap. Without a cap the workflow budgets apply. The provider receives neither field.

The organization supplies installed workflows and components, active bindings, a spending check and a launch-scoped
session provider to `computeLauncherFunctions` (or `computeHostLauncherFunctions`, which adds `prepareCompute`,
`requireActiveCompute` gating, and bound-worker capability resolution). Spread `computeLauncherTables`
(`computePreparation`, `computeSchedules`, `computeLaunches`) into the app schema. Export
`wake`, `launch`, `worker`, `launched`, `claim`, `settle`, `reportTaken`, `report`, `removed` and `sweep` (plus `prepare` when using
`computeHostLauncherFunctions` or `prepareCompute`) as internal functions from the same module, and `renew` and
`waiting` beside them as public ones: warm machines call those two with their own session. Pass `connector`, the
contract the installed compute connector has (below), and `resources.findConnectionsOfAccount`.

For organization-server compute host integration, the package also exports:

- `computeHostLauncherFunctions`: wraps `computeLauncherFunctions` with single-connector mount validation,
  `requireActiveCompute` gating, the check that a step's machine may run on its current binding (from workflow
  declarations and bindings), and `prepareCompute`.
- `prepareCompute`, `requireActiveCompute`, and `migrateLegacyVolumeBindings`: prepare and activate a compute
  installation in `computePreparation`, optionally migrating legacy `volume` rows in `resourceBindings` to
  `filesystem`, and scheduling the recurring wake atomically on activation.
- `computeFunctions`, `workerReportPath`, and `COMPUTE_PROVIDER`: the single-use `workerReport` HTTP action a worker's
  machine posts its result to, and the path to route it at. Nothing else of the compute connector is exposed here: the
  launcher alone starts, reads and removes workflows' machines, and people and jobs reach the connector through the
  organization's own connector API (7.0.0).
- `findLiveLaunch`, `isLiveComputeLaunch`, `machineLaunchUses`, `findLatestMachineLaunchUse`, `workflowHolder`,
  `validComputeInstance`, and `parseComputeFilesystemId`: live launch verification, failed-launch inspection, and compute resource ID validation.

After binding the resources and registering the graphs, call the platform helper in the mutation that
activates the installation. For an app with `computeLauncher.ts`, the call is

```ts
import { activateComputeScheduler } from "@jive-sh/workflow-platform"

// Inside the activation mutation
await activateComputeScheduler(ctx, { module: "computeLauncher" })
```

The helper records one scheduled wake per module in `computeSchedules`. Repeated activation keeps a
pending wake and replaces a canceled or failed one. Every minute the internal `computeLauncher:wake`
mutation schedules the next wake and, in the same transaction, a `computeLauncher:launch` turn that claims only:

- each workflow with a machine starting or running, which the claim refreshes, reads and removes;
- each workflow with a step on a machine once a task waits for one of those steps (ready, due for its retry, or
  interrupted) and the organization bound a worker resource for them, so a new task still gets its machine on the
  next wake;
- every five minutes, each workflow that keeps a machine warm with `keepWarm: { kind: "always" }` and has none, since
  raising its budget, lifting its pause or binding its machines enqueues nothing. Its machine starts at most about six
  minutes after that, or about eleven when the wake that would have checked runs late.

A wake with nothing to claim schedules no turn, and costs only index reads that find nothing (`worker.hasMachineWork`
in the workflow's component). A claim of a workflow with no machine starting or running stops at its registration summary,
before its graph is read, when no machine step has room in its budget. If the wake can't decide, its turn claims every workflow, as `launch` with no
arguments does. A stale generation cannot schedule another turn. Empty queues and failed turns leave the next wake in
place, and the next wake, a minute later, claims again. Remove the app's previous cron for `computeLauncher:launch` when
switching to this scheduler.

The launcher resolves `resources.requirementsFor(ctx, workflow)` and asks the organization
`resources.mayRunMachine(ctx, { workflow, step, resource, permission: "run", binding })` for each step with a machine.
The binding comes from the named requirement. The organization checks the active installation, step access, declared
permission and current binding, and answers false to start no machine for that step.

The launcher calls the compute connector mounted at `mount` itself, through its three bound actions, which only it may
call: the organization's connector API refuses them to people and jobs. Install a connector that exposes all three
before enabling the launcher. The connector decides nothing about who calls: it keeps the `owner` a machine was created
with and answers a get or remove only for the same one, and it checks what its connection's account reaches.

| Operation | Arguments |
| --- | --- |
| `workers.createBound` | `{ connection, organization, id, owner, spec }` where `id` and `spec.pool` equal the bound pool, `owner` is `workflowHolder(workflow)`, and each of `spec.filesystems` carries the `immutableId` its binding stores |
| `workers.getBound` | `{ connection, organization, id, owner, worker }` from the launch's own row, where `worker` is the full `<pool>/<name>` ID |
| `workers.removeBound` | The same arguments as `getBound` for the same worker |

A step's machine starts only when every filesystem it mounts is bound with an immutable ID: the machine mounts the share
that was bound, never another given the same name since.

A claim writes the reservation and schedules dispatch in one transaction. Its row records the original organization,
connection, pool, worker ID, the machine's owner (`holder`) and the handles of the connector's read and removal actions.
The assignment records the workflow module and resolved machine, including filesystem IDs; the immutable IDs are read
from the bindings again just before creation, so the row keeps the shape 6.13.1 wrote. At dispatch,
`getWorkerSessionToken({ organization, worker, workflow, expiresAt })` returns a synced session restricted to that
launch. The launcher passes it in `JIVE_ORG_SESSION_TOKEN` and never stores it on the receipt.

For grouped steps, supply `resources.modelChoiceAvailable(ctx, workflow, group, bound)`. Return true
when an authorized choice has capacity for its exact model.
Older definitions use `resources.findAvailableModel(ctx, names, bound)`, an `Option` of the binding.
Immediately before provider creation the launcher rechecks the installation, assignment, spending hold and
model availability. The engine checks the current queue, pause state, budgets and run limits in that same
transaction. It counts dispatched machines first, then matches reservations to waiting work in queue order.
If a managed worker has taken the last task, the launcher ends the unused reservation without calling the provider.
Model selection at launch reserves no account. The authenticated take must still select and claim the account
transactionally.

Each transaction schedules up to 32 starts and 32 refreshes. When there are more active workers, the launcher
refreshes them in worker ID order before admitting new starts. Each continuation runs from a durable scheduled
function and reads the current reservations and budgets again before starting machines. When a previous batch
loses reservations, the next wake retries from current demand. If a claim and its refresh retry both fail,
`launch` reports that workflow and continues with the others. The launcher releases due retries in pages
of 32 before selecting work and resumes worker cleanup after the last page. An index keeps future retries
out of the ready queue. Managed workers can take due tasks in their original arrival order without waiting
for the launcher. When a long mix of future and due retries obscures the oldest eligible task, the poll
returns no task and schedules the remaining pages. The next poll can use the updated queue.

The launcher keeps machines with acquired runs and matches idle machines to currently admissible tasks.
A future retry cannot keep an idle machine in the only slot needed by another step. Surplus machines drain
in batches and still count against capacity until cleanup or expiry.

The platform counts running steps and pending machines against the corresponding CPU or agent budget. Pauses,
retry delays, run limits and the machine cap still apply. A step takes one budget unit regardless of its CPU size.
The worker calls the organization's authenticated `take`, file and result functions. Verify the session against
the organization's synced sessions. Return `{ status: "allowed", session: { worker, workflow } }` only for a
machine session restricted to that launch until its deadline. The platform checks the launch and reserves
`compute:` device IDs for these machines. Never give a machine a person's session.

Before taking any task for that device, read the installed definition, registration and current bindings in the
same mutation. Use the pool scope from the trusted installation.

```ts
const allowed = await computeTakeAllowed({
  db: ctx.db, device: args.worker, steps: args.steps, maybeWorkerScopedPool,
  definition: workflow.definition,
  maybeRegistered: Option.fromNullOr(await ctx.runQuery(workflow.component.workflows.get, { workflow: name })),
  requirements: await resources.requirementsFor(ctx, name),
})
if (!allowed) return null
```

The check rejects expired, ended, draining and unassigned workers. It compares the original assignment with
the registered and installed step, its access, package and resolved resources. Changing a filesystem binding or its
provider's immutable share ID blocks new takes immediately. A worker can still heartbeat and finish its own acquired run
before the launcher drains it. The original token deadline still applies. The worker reads `JIVE_COMPUTE_STEP`
and `JIVE_COMPUTE_RESOURCE` from its environment.

### Read results and drain machines

A later turn checks the scheduled action before looking up the worker. If dispatch was interrupted,
the launcher checks the original worker ID before any further action. It never retries an ambiguous create.
The terminal result and exit code survive removal retries. `worker({ worker })` can read the connector's
output until ten minutes after the original deadline.

Before each read and again before removal, the launcher reads the launch's own row, and nothing else decides: the row
must be of this installation (`mount`), organization and pool scope, have a receipt naming the connector's own read and
removal actions, and hold its workflow's owner, `workflowHolder(workflow)`. It sends that row's connection, pool,
worker ID and owner, never another binding's, so a sibling resource bound to the same pool is never used for it. A row of
a person's machine, of another organization, pool or connector, or holding another workflow's owner, is never read or
removed. A machine whose binding, capability or declaration changed, and one whose workflow the organization removed, is
still read and removed: a removal the launcher misses is a machine that keeps costing money. A workflow no longer
installed has each of its machines drained at once.

If the connector refuses access, the launcher stops provider calls for that worker and records
`cleanupUnconfirmed: true`. The connector owns cleanup on worker report or deadline.
The reservation still counts until token expiry so an acquired run can finish. At expiry the launcher ends
the reservation and retains any terminal result and exit code. Without a terminal result it records
`expired with connector cleanup unconfirmed`. Expiry alone never confirms deletion. A transport failure
during removal leaves the worker draining for a later retry.

Use `launched({ worker })` to read a historical record. A record without a receipt never authorizes a
provider call, including a result lookup. An unexpected active record without a receipt blocks new starts
for that workflow until the old installation records its end.

### Machines of the stateless machine contract (8.0.0)

A connector of `jive-resource-provider-compute` 0.8.0's machine contract keeps nothing of a machine: the launch row keeps
its whole run. Tell the launcher which contract the connector at `mount` has, since Convex's component reference answers
every function name and can't be asked:

```ts
computeLauncherFunctions({ ...launcher, connector: { contract: "machine", system: "digitalocean" } })
// or, for a connector that keeps each machine's run itself:
computeLauncherFunctions({ ...launcher, connector: { contract: "bound" } })
```

A launch keeps the contract it was started with: one started through the bound operations is read and removed through
them to its end, whatever `connector` says now, and its report still goes to its connector.

1. The claim writes the launch with a receipt naming `getMachine`, `destroyMachine` and this deployment's address
   (`CONVEX_CLOUD_URL`), which with the organization and the worker id names the label the connector puts on every
   resource of the machine.
2. The start draws a one-time report secret, and the transaction that dispatches the create keeps only its sha256
   (`reportSecretHash`) and when the create was sent (`dispatchedAt`). It calls `workers.createMachine` with
   `{ connection, organization, id, worker, deployment, spec }`, the spec carrying `report: { url, secret }`, where `url` is
   the organization's `workerReportPath(system)`. A create whose answer is lost is no answer: the next refresh asks
   `getMachine`, which finds the machine by its label, and an empty listing is trusted only `CREATE_SETTLE_MS` (5 minutes)
   after the create was sent.
3. Each wake refreshes a live launch with `getMachine`: `running` moves the launch to running; a machine `stopped` without
   a report, a drained launch and one past its deadline are given their result and removed. A launch with no `account`
   (its create lost its answer) records the one `getMachine` answers, and only then writes for it.
4. The machine posts its report to `computeFunctions(...).workerReport` with `{ worker, secret, exitCode, timedOut,
   outputBase64 }`. The route first asks the launcher's `reportTaken` whether the report would be taken, and stores nothing
   when it wouldn't. Otherwise it stores the output, with session tokens removed, as a file (deleted again if `report`
   refuses or fails), and the launcher's `report` takes
   it once, only with the secret whose hash the launch keeps, only while the launch has no result, and `timedOut` only
   for a machine created with a timeout. Any first result clears the hash, so no report is taken after it. Taking it
   starts the removal at once. The file is kept 7 days (`MACHINE_OUTPUT_KEPT_MS`).
5. Removal calls `destroyMachine` through the launch's connection, then each of
   `resources.findConnectionsOfAccount(ctx, { account, pool })`, the organization's active connections to the cloud account
   `createMachine` answered (kept on the launch as `account`) that reach the pool, until one answers `gone`: the launch then records
   `machineGoneAt`. Otherwise it records what was left (`removalFailure`, shown with the failed machine to members) and
   tries again after 1, 2, 4 … minutes, at most an hour, without end. The launch ends either way, so a stuck removal
   costs its own reads and no claim of its workflow.
6. Every wake deletes expired output files, at most 32 at a time, so they never pile up; an empty range reads no launch.
   Each hour it also asks `listMachines` for each pool of a machine confirmed gone that day: a machine listed again is
   removed again. One with no launch is only listed, never destroyed.

The launcher never calls a connector's `workers.update`: a machine is drained and another started (compute 0.8.0 drops
in-place update). Nothing here depends on a connector's own tables: a launch of the bound contract uses them through
`getBound`, `removeBound` and `reports:report` until it ends, and the connector drains them in its own later release.

### Limit a test deployment to one pool

Use the connector's trusted component setting `WORKER_SCOPED_POOL` for a pool-scoped deployment. Forward the
same value as `maybeWorkerScopedPool` to both `computeLauncherFunctions` and `computeTakeAllowed` from the app.
Never read it from a task or worker request. For `jive-compute-test`, bind only that exact pool and filesystem IDs
such as `jive-compute-test/source`. The launcher leaves foreign rows untouched and defers new starts for a workflow
with active rows outside its scope. Those rows remain visible through `launched({ active: true })`.
Drain them in the deployment that owns the pool before switching.

### Upgrade an existing launcher

1. Fence the old launcher against new starts. Leave heartbeat and completion enabled for runs that workers
   already own. Drain the old workers and standalone diagnostics under the old installation.
2. Verify zero unfinished launch actions, zero active old launches and zero remaining workers at the connector,
   including retired resources. Preserve the records, connector mount, session authorization, filesystem IDs and worker routes.
3. Add `permissions: ["run"]` to the named worker declaration. Bind it to the intended pool and verify the three
   bound actions. Replace the old launcher exports, remove its cron and register the graphs before activating
   the platform scheduler. Never run the two launchers together.
4. Check the first turn against waiting tasks and existing limits. Use `launched({ active: true })` to inspect
   current reservations. A step without a machine declaration remains available to managed workers.
   Before removing a workflow component, require zero active runs and zero starting or running rows for it.
   A missing component cannot prove quiescence.

## Repository affinity and git mirrors (5.7.0, 6.8.0)

A step that works on a git repository names the branch it starts from with `affinityBranch` (`{ repo, branch }`). Its
machine can keep a bare mirror of that repository on a volume, so a task fetches only the commits that are new since the
last task, instead of cloning the whole repository, and gets its own clean checkout of the branch's newest commit.

### On a machine the launcher starts (6.8.0)

Name the mount that holds the mirrors in `gitMirrors`, and list the repository as a resource the step reads:

```ts
resources: {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
  mirrors: { provider: "compute", type: "filesystem", permissions: ["mount"] },
  source: { provider: "git-host", type: "repository", permissions: ["read"] },
},
steps: (step) => ({
  build: step.code({
    ...Workflow.STEP_DEFAULTS,
    maybeAffinityBranch: Option.some({ repo: "jive-sh/workflow-platform", branch: "main" }),
    access: { ...Workflow.NO_ACCESS, resources: ["machines", "mirrors", "source"] },
    maybeMachine: Option.some({
      image: "oven/bun:1.4.4", module: "build-workflow/workflows",
      command: withGit(machineCommand([`${manifest.name}@${manifest.version}`])), // the image has no git: see below
      cpus: 2, memoryGib: 4, network: { kind: "internet" }, timeoutSeconds: 1800,
      filesystems: [{ filesystem: "mirrors", path: "/mnt/mirrors" }],
      gitMirrors: "mirrors",
    }),
    endStates: ["done"],
    *run(input) {
      const checkout = Option.getOrThrow(input.maybeGitCheckout);
      // checkout.worktreePath is this task's own clean checkout of checkout.commit
      return Workflow.outcome("done");
    },
  }),
}),
```

The organization binds `mirrors` to a share and `source` to the repository, as it binds any resource. Then each task of
the step:

1. **Is handed out only for a repository bound to its step.** The organization's server checks, when it hands the task
   out, that the task's repository (the task's own `affinityBranch`, or else the step's) is the one bound to a git-host
   repository resource the step lists, ignoring case. When it isn't, the run fails with why, for example `step build
   may fetch only a repository bound to source; acme/other is bound to none of them`, and the task follows its step's
   retry rules. The worker checks again before it fetches.
2. **Learns where the repository is from its connector.** The worker calls the bound resource's `repositories.get` as
   the run, and fetches from the `url` it answers. The platform names no git host itself. This release fetches only a
   public repository: a run whose repository is private fails with why. Reading a private one needs a short-lived token
   from the connector, which comes in a later release.
3. **Brings the mirror up to the branch.** It makes `/mnt/mirrors/<repo>.git` with `git clone --bare` the first time,
   and runs `git fetch` of the branch every time after. Fetching only adds objects and moves the branch's ref, so tasks
   already running are not disturbed.
4. **Gets a checkout of its own.** The checkout is a `git clone --shared` of the mirror on the machine's own disk (the
   system's temporary directory), at the exact commit fetched. It borrows the mirror's objects and writes nothing to the
   volume. Its `origin` is the repository, never the mirror. It is deleted when the run ends, however it ends.

A machine without `gitMirrors`, and a step or task without a branch, work as before 6.8.0. A `gitMirrors` that names no
mount of the same machine, or a step with `gitMirrors` that lists no git-host repository it may read, is refused when
the workflow is registered. `gitMirrors` is left out of the graph when it isn't set, so existing workflows keep their
graph and version, and the launcher never sends it to the connector.

**The machine's image needs `git` and `flock`,** and the common Bun images have no git. A machine on an image without
git takes no task, and says so when it starts (7.0.4); a run that writes a mirror on an image without `flock` fails,
saying so. None of [Bun's own images](https://github.com/oven-sh/bun/tree/main/dockerhub) adds
git: `oven/bun:1` and `oven/bun:<version>` are built on `debian:trixie` with only `ca-certificates` and Bun added, the
`slim` tags on `debian:trixie-slim`, the `alpine` tags on `alpine` with only `libgcc` and `libstdc++`, and the
`distroless` tags have no shell, so `machineCommand` can't run on them at all. Either use an image of your own that has
git, or wrap the command in `withGit` (6.10.0), as the example does:

```ts
import { machineCommand, withGit } from "@jive-sh/workflow-platform";

command: withGit(machineCommand([`${manifest.name}@${manifest.version}`])),
```

`withGit` puts one step (`INSTALL_GIT`) before the command's script, and leaves the script's last statement alone, so
the graph validator still finds the platform's worker. It takes only a command of the form `sh -c <script>`, which
`machineCommand` makes, and throws for any other. When the machine starts, the step:

- does nothing on an image that has git, whatever user it runs as;
- installs git with `apt-get` on a Debian or Ubuntu image, and with `apk` on an Alpine one. Every `oven/bun` image runs as
  root, which both need;
- on an image without git that doesn't run as root, stops the machine before the worker starts, printing
  `withGit: this image has no git, and it runs as user <uid>, so git can't be installed`. The launcher keeps the end of
  that output on the launch (`endedBeforeTask`), and holds the step after three such machines in a row, as for any
  machine that ends before taking a task;
- does the same, saying so, on an image with neither `apt-get` nor `apk`.

It costs one package download when each machine starts, not per task: a warm machine keeps it. CI runs `oven/bun:1` and
`oven/bun:1-alpine` with it to print `git --version` and find `flock`, `oven/bun:1` as user 1000 to see it refuse, and
an image that has git as user 1000 to see it do nothing.

git is never given the worker's `JIVE_` variables, its session token among them, so nothing of the session reaches git,
the volume or the checkout.

### Several machines on one volume

Every write to a mirror (the first clone, a fetch, replacing a damaged mirror) holds an exclusive `flock` on
`<repo>.git.lock` beside it, for the whole write. Checkouts write nothing, so they take no lock.

- **A write waits at most 5 minutes for the lock** (`maybeLockTimeoutMs`). After that, its run fails, saying that another
  writer held the lock, and its task is tried again. A transfer that stays under 1,000 bytes a second for 60 seconds is
  abandoned (`http.lowSpeedLimit`, `http.lowSpeedTime`), so a stalled fetch can't hold the lock for long.
- **A writer that dies releases the lock.** On one machine, the lock ends with the process. On an NFS share, Linux takes
  `flock` as a byte-range lock on the whole file ([flock(2)](https://man7.org/linux/man-pages/man2/flock.2.html)), and
  the server releases a dead client's locks once its lease expires
  ([RFC 8881 §8.4.1](https://www.rfc-editor.org/rfc/rfc8881#section-8.4.1)). The next writer removes any lock file git
  itself left in the mirror (`packed-refs.lock`, `refs/…/<branch>.lock`).
- **A mirror is replaced only on proof that it is damaged (6.9.1).** Running checkouts borrow its objects, so a writer
  reads the mirror's own files first: no `HEAD`, `objects` or `refs`, a `HEAD` git cannot read, or a repository that
  isn't bare, proves damage, and the writer clones it again. When it can't tell (reading the files fails, git fails to
  start, or git refuses a mirror whose files look whole, as on a short NFS outage), the mirror is kept as it is and the
  run fails, saying `could not tell whether … holds a mirror`, so its task is tried again.
- **A failed fetch is blamed on the remote first (6.9.1).** Before checking the whole mirror with
  `git fsck --connectivity-only`, which on a large mirror over NFS could outlast the other writers' wait for the lock, the
  writer asks the repository where the branch is (`git ls-remote`). When the repository doesn't answer, or has no such
  branch, the run fails saying so, and the mirror is neither checked nor touched. Only when the repository has the branch
  is the mirror checked, and replaced if the check fails.
- **Not yet proved on a DigitalOcean share.** CI proves the lock between processes on one disk. That it excludes two
  droplets on one share, and that the share releases the lock of a droplet killed while it writes, rest on those
  specifications until the live run on a droplet confirms them
  ([issue 60](https://github.com/jive-sh/workflow-platform/issues/60)).
- **5.7.0's checkouts were `git worktree`s of the mirror.** A worktree's record lives in the mirror, and `git worktree
  prune` on one machine deleted the records of checkouts on another machine's disk. 6.8.0 makes none. A mirror made by
  5.7.0 keeps working; its old records are unused.
- **Machines of different users on one share (7.0.4).** A mirror's folders belong to the user whose machine made them,
  so a machine whose image runs as another user may not be able to write them. Its run then fails at once, naming the
  path, for example `flock: can't open '/mnt/mirrors/jive-sh/example.git.lock': Permission denied`. Before 7.0.4,
  busybox's `flock`, which Alpine images have, exits with the same code for that as for a lock another writer holds, and
  the run waited out the lock's 5 minutes before failing as if another writer held it. Give the machines that write one
  share images that run as the same user.

### A read-only mount

Mount the volume with `readOnly: true` and nothing on it is written: no clone, no fetch, no lock. The worker reads where
the branch is from the repository (`git ls-remote`) and checks the task out from the mirror when the mirror holds that
commit. Otherwise the run fails, saying which, and what makes the mirror current:

- `the volume holds no mirror of <repo> …`: no machine has made one yet. Let a step whose machine mounts the volume
  read-write run first, or mount it read-write here.
- `the mirror is older than <branch>: it holds <branch> at <commit>, and <branch> is at <commit>. …`: the branch moved
  since a read-write machine last fetched it. The task is tried again, and passes once one has.

### What fills the volume, and how to keep it

A mirror never collects garbage (`gc.auto=0`, `maintenance.auto=false`): git warns that a `--shared` clone "will become
corrupt" if its source loses objects it borrows ([git-clone](https://git-scm.com/docs/git-clone)). So the volume only
grows:

- **every object ever fetched**, the history of every branch that tasks named, objects of commits force-pushed away
  included;
- **one pack or a set of loose objects per fetch**, so many small fetches leave many small files, which a `git gc`
  would combine;
- **a staging directory `<repo>.git.init-<id>`** for each first clone a machine was killed in the middle of, and an
  empty `<repo>.git.lock` per mirror.

**To see how full it is,** run `df -h /mnt/mirrors` on a machine that mounts it, which shows the share's size and what is
used. `git -C /mnt/mirrors/<repo>.git count-objects -vH` shows one mirror's size and how many loose objects it holds. A
DigitalOcean share is at least 50 GiB, and the platform never resizes one.

**To compact or reset a mirror safely,** stop everything that borrows from it first: a task's checkout reads the
mirror's objects while its run lasts, and removing them breaks it.

1. Pause every workflow whose steps mount the volume, and wait until none of their runs is running.
2. On a machine that mounts the volume read-write, take the mirror's lock for the change, for example
   `flock -x /mnt/mirrors/<repo>.git.lock git -C /mnt/mirrors/<repo>.git gc` to compact it, or
   `flock -x /mnt/mirrors/<repo>.git.lock rm -rf /mnt/mirrors/<repo>.git` to remove it. The next task makes it again
   from the repository.
3. Delete any `<repo>.git.init-<id>` directory left beside it, and resume the workflows.

What the volume costs: a DigitalOcean Standard share costs $0.15 per GiB per month, billed by its size, with a 50 GiB
minimum, so $7.50 a month ([NFS pricing](https://docs.digitalocean.com/products/nfs/details/pricing/)). Uninstalling a
workflow removes its machines, not the share: the share keeps its mirrors and its cost until an owner removes it
(`removeFilesystem`).

### On a worker you run yourself (5.7.0)

A worker on your own machine keeps mirrors when you give it a workspace as `maybeGitWorkspace`. Its runs fetch from the
address `resolveRemoteUrl` gives for a repository's name; a step whose machine names `gitMirrors` fetches only from its
bound repository, as above:

```ts
import { Option } from "effect";
import { createGitMirrorWorkspace, GIT_MIRROR_WORKSPACE_DEFAULTS, WORKER_DEFAULTS, workOnce } from "@jive-sh/workflow-platform/worker";

const gitWorkspace = createGitMirrorWorkspace({
  ...GIT_MIRROR_WORKSPACE_DEFAULTS,
  mirrorsRoot: "/mnt/repos",
  worktreesRoot: "/var/jive/runs", // where each task's own checkout is made
  resolveRemoteUrl: (repo) => `git@github.com:${repo}.git`,
});

yield* workOnce({ ...WORKER_DEFAULTS, worker: "warm-vm-1", workflows: [workflow], leaseMs: 120_000, maybeGitWorkspace: Option.some(gitWorkspace) });
```

A task's `affinityBranch` (`tasks.create` / `workflows.createTask`) replaces its step's. Invalid repository segments,
path traversal (`..`), leading dashes and unsafe git ref names are refused when the workflow is registered and when the
task is created. `formatAffinityKey` turns a branch into the plain key `<repo>#<branch>` (at most 128 ASCII characters),
which a workpool can match against the keys its machines hold warm (`warmKeys()`, `consumeWarmKeysUpdate()`, at most 32
a machine). Choosing a machine by what it holds is [issue 42](https://github.com/jive-sh/workflow-platform/issues/42).

6.8.0 changes `GitMirrorWorkspaceOptions`: `maybeStaleLockMs` is gone, since no lock is taken over by its age;
`maybeReadOnly` and `maybeMirrorLocks` are new, and `GIT_MIRROR_WORKSPACE_DEFAULTS` sets both. `acquireCheckoutFrom` takes the
remote address directly.

## A step's resources (1.12.0)

A workflow declares each resource with what its steps do with it, in its provider's own permission words, and a step
lists the resources it uses and the `Resources` service:

```ts
resources: { source: { provider: "git-host", type: "repository", permissions: ["read"] } },
// in a code or agent step:
access: { ...Workflow.NO_ACCESS, services: [Resources.Resources], resources: ["source"] },
run: function* () {
  const resources = yield* Resources.Resources
  const answer = yield* resources.call({ resource: "source", module: "repositories", function: "get", args: { id } })
  // ...
},
```

1. The organization binds the resource to one instance of one of its connections, and its deploy stores the immutable id
   that resource's connector knows it by.
2. `call` sends the resource's name, the provider's resource function (`module` and `function`) and its own
   arguments to the organization's `resourceCall` as the run's (`IWorkflowPlatformClient.resourceCalls`). A resource
   the step's access doesn't list is refused before anything is sent.
3. The organization's server checks that the run is the worker's and is live, that the step lists the resource, that it
   is bound, that the operation needs a permission the workflow declares, and that every id the call names is the bound
   instance. Then it calls the connector with `{ connection, organization, id, ...args }`, where `id` (and every other
   argument that names the bound instance) is the resource's immutable id, or its instance for a type that has none.
4. The connector opens its sealed credential, does the work, and answers. It checks nothing of who calls (7.0.0): every
   check is step 3's. The answer, a `{ status: "refused", reason }` included, is the step's to read, typically through
   its provider's typed client.

A call fails in one of two ways (6.11.0), so a step can tell a refusal that will repeat from an organization it can't
reach:

- **`ResourceCallRefused`**: the call was refused for what it asks, before any connector was reached, and will be
  refused again. `refusal` holds the refuser's `tag` and `message`. The worker refuses a resource outside the step's
  access, one bound to the worker's own connection, and an operation the selected model doesn't do
  (`OutsideStepAccess`). The organization's server refuses arguments over `MAX_FIELDS_BYTES` (`WorkerRequestTooLarge`),
  and a run or session that isn't the worker's (`RunNotYours`, `WorkerRefused`).
- **`ResourceCallFailed`**: the call got no answer. The organization couldn't be reached, or its server or the
  connector failed (a 5xx, a rate limit, an unexpected error, a connector's own error). The same call may be answered
  when it is made again.

A step that reports an outage as `OutsideServiceUnavailable`, which is no try, does so for `ResourceCallFailed` only. A
`ResourceCallRefused` it doesn't handle fails the run as a try, which counts toward `retries.limit`:

```ts
const answer = yield* pipe(
  Effect.gen(() => resources.call({ resource: "source", module: "repositories", function: "get", args: { id } })),
  Effect.catchTag("ResourceCallFailed", (failed) =>
    Effect.fail(new OutsideServiceUnavailable({ service: "organization", reason: failed.message, retryAt: Option.none() })),
  ),
)
```

Before 6.11.0 both were `ResourceCallFailed`, so a step that took every `ResourceCallFailed` as an outage retried a
refused call without end. A step that handles only `ResourceCallFailed` still compiles, since a step's code may fail
with anything. A refused call now fails its run as a try. The server's refusal of a call outside the binding is no
failure: it is the answer `{ status: "refused", reason }` of step 4.

A binding carries the resource's immutable id (`immutableId` on `bindResource`), and every call reaches the resource
by it (7.0.0): a repository renamed since the deploy is still the one reached, and one that took its old name never is.
A resource type has an immutable id where its provider's resource has an `immutableId` field (`requiresImmutableId`, read
from the providers in `boundCalls`; the platform names no provider itself), as a git-host repository does. A binding of
such a type that stores none counts as unbound, with a reason that says to deploy, so the workflow starts nothing and a
run's call on it is refused until the organization's deploy reads the id from the connector and binds it again. A type
whose provider pins a permission the workflow declares to an immutable id (`pinnedPermissions`, `pinnedPermissionsOf`) may
store one too, as a filesystem's `mount` stores its DigitalOcean share; such a compute id is taken only on a DigitalOcean
connection. A binding of any other type that gives an id is refused (`ResourcePinInvalid`).

Before 7.0.0 the platform granted each workflow its declared permissions at the connector on every bind, and the
connector checked the grant on every call. It now writes no grant and sends no `caller`: a connector of
`jive-abstract-connector` 0.34 or earlier refuses its calls for their arguments, as a 7.0.0 connector refuses a 6.x
platform's, since Convex refuses arguments a function doesn't declare. An organization takes 7.0.0 together with its
connectors and `jive-abstract-organization` in one deploy. The bindings it stored keep their shape, so going back to 6.13.1
is deploying the previous commit, whose deploy binds every resource again and writes the grants again.

A deploy binds all of one workflow's resources in one `bindResources` call (`{ workflow, bindings }`, 6.12.0), one
transaction (`OrganizationResources.bindAll`). Each binding is checked as `bindResource` checks it. Then the immutable ids
on each connection a binding names are checked once, from the workflow's bindings as they will be once every one of these
is written, so a binding stored before, which this deploy replaces, never refuses it. The finished bindings are refused
where two of one resource store different ids, or one stores an id and the other none (`ResourcePinConflict`), or where
one the deploy leaves alone stores an id its type can't carry (`ResourcePinInvalid`), and a resource named twice is
refused (`ResourceBoundTwice`). Any refusal leaves every row as it was. `bindResource` binds one resource at a time, as
before, for deployers older than `bindResources`.

An owner's `bind`, which the app calls, reads no immutable id. For a resource that carries one, binding it again to the
same instance on the same connection keeps the id it is stored with. Binding it anywhere else, or where it is stored
without an id, is refused (`ResourcePinRequired`), naming the deploy as the way to bind it (6.12.0).

### Agent models and Decision models

Declare `modelGroups` alongside `resources` in `Workflow.make`. Each choice pairs a workflow resource with an exact
model ID. The organization binds each resource to a connector account. Two accounts can offer the same model, and
different steps can share a group. Put the most preferred choice first.

```ts
import type { ModelGroups } from "@jive-sh/workflow-platform"

const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const
const resources = {
  primary: generation,
  backup: generation,
  evaluator: { provider: "classifier", type: "classifier", permissions: ["classify"] },
} as const

const modelGroups = {
  writing: {
    kind: "agent",
    title: "Drafting",
    choices: [
      { resource: "primary", model: "claude-opus-4-6" },
      { resource: "backup", model: "claude-opus-4-6" },
    ],
  },
  checking: { kind: "decision", choices: [{ resource: "evaluator", model: "jev" }] },
} as const satisfies ModelGroups<typeof resources>
```

Use the model IDs and permission names supported by the installed connectors. Pass these same `modelGroups` to
`Workflow.stepsWithModelsOf(taskSchema, modelGroups)` when exporting steps separately. On `step.agent`, specify
`modelGroup: "writing"`. On `step.decision`, a code step that asks a classifier, specify `modelGroup: "checking"` and its `activity`.
`step.code` takes no group. The builder adds the selected group's resources to the step's
explicit access. Continue declaring the services the step uses, such as `AgentRunner` or `Resources`.

An empty group, a missing selection, an unknown group or a group of the wrong kind fails type checking.
`Workflow.make` checks dynamic declarations too. Compilers can call `modelGroupDeclarationProblems` before
constructing the workflow to report errors against individual steps and groups. Graphs saved before groups
were introduced retain their existing resource order.

The organization checks bindings before selecting the first available resource and model in order, and asks each
model's connector for its room by the model's id, without naming the workflow (7.0.0).
If no choice is available, the task stays in its queue. A successful claim records `modelChoice` on the step run.
The worker receives that choice through `StepInput.maybeModelChoice`. Changing priorities affects new claims and leaves
previous run records intact. The organization's spending limit still applies to new agent runs.

The worker needs an `AgentRunner.maybeForResource` adapter for the installed generative connector. The adapter uses the
run's scoped resource client for inference and returns the usual transcript and spend. Classifier resources serve
classification steps through their own connector.

An agent step can also list a classifier beside its group, one of a decision group's resources (8.4.0). The
organization's `workerModelResources` alone says whose it is. One it declares the worker's must be offered by that worker,
exactly once, and its run never reaches a connector for it. One it doesn't is the organization's. The organization must
bind it to the model a decision group chooses for it, and that model's connector must say it has room, or the step
isn't given out. The run then reaches it through `Resources`, with the model it is bound to, only to classify and
only while the run is live. Whichever writer the run took, it takes no account of the classifier's.

A step whose writer is a worker's own and whose classifier is the organization's goes only to a worker that states a
platform version from 8.4.0 on. A worker states it in `take`'s `packageVersions` under the key
`@jive-sh/workflow-platform`, beside its workflows' versions. `ConvexWorkflowPlatformClient` does that for a signed-in
machine's take. It leaves the key out of a run's refresh (`reportOnly`), and a server from 8.4.0 leaves the key out of
`reportModels`' workflows. A worker that states no version, as one before 8.4.0 doesn't, is never given such a step:
it would refuse the run, and that would use one of the task's tries. The task waits for a worker that can run it. A
server before 8.4.0 reads only the versions of the workflows a take's steps name, so it takes such a worker's take as
before, and gives out no such step.

A worker whose organization has no `resourceCall` refuses to start for a step that lists `Resources`.
A step can use the same resource client on a managed worker or on a machine the platform starts.
The worker keeps task files through the organization's authenticated file routes for that run.

[`jive-agentic-workflow-compute-check`](https://github.com/jive-sh/jive-agentic-workflow-compute-check) provides a workflow
an organization installs to prove that path. Each request's one step
runs on a machine the launcher starts, writes a file through the organization and reads it back, keeps `machine.json`
(the machine's worker id, CPUs, memory and Bun version) on its task, and ends `checked`.

The worker loop's options take the same narrowing: `maybeSteps` limits a worker to some steps, and `maybeFileStoreOf` gives each
run its own file store. `maybeRunTimeout` stops a run that passes it and leaves the run to its lease; a warm machine sets
it to its step's `timeoutSeconds`. `workWhileWarm` is a warm machine's loop, which `compute-worker.ts` runs for a
workflow whose `keepWarm` isn't `never`.

## The organization's spending limit (1.13.0)

Each workflow's budgets limit how many of its steps run at once. The spending limit is one number for the whole
organization, across every workflow: while the newest good reading of what the organization has spent is at or past
it, no agent step of any workflow is given out, and code steps go on. `SpendingLimit` is the rule:

- `judgeSpending({ limit, reading, failedSince })` says whether it holds. A reading and the limit are in one unit.
  Nothing is held with no limit set or no good reading yet. A read that fails never lifts a hold, because the newest
  good reading still decides.
- `spendingHoldReason` gives the reason in words, and `isValidSpendingLimit` accepts a finite number, 0 or more.
- `spendingLimitStateValidator` is the shape a page reads.

The organization keeps the limit and its readings and holds agent steps back in its `take`
(`jive-abstract-organization` 0.15.0). A step already running when the limit is reached runs to its end. What a
reading measures, and what records it, is not built yet: [MIGRATION.md](MIGRATION.md) P14 says what is open.

## Organization workflow host modules

An organization's Convex deployment can build the functions over its workflows, its workflow dashboard views, proposals,
spending-limit and pause state, and resource/model binding layers directly on `@jive-sh/workflow-platform` without any
circular dependency on `jive-abstract-organization`:

- **Installation & overview:** `installWorkflows`, `refuseWorkflowListsThatDiffer`, `installedByName`,
  `installedWorkflowsOf`, `readInstalledOverview`, `findPackage`, `WORKFLOW_FUNCTIONS_MODULE`, and `workflowInstallation`
  (`WorkflowInstallation`, `WorkflowModel`), what every function over the workflows reads: their declarations,
  resources, models, and `checkedFields`, which refuses task fields the workflow's task schema refuses (`encodedTaskFields`).
- **Workflow functions (`src/workflows/functions.ts`):** `workflowFunctions` (`WORKFLOW_FUNCTIONS_DEFAULTS`,
  `WorkflowFunctionsInput`) makes every Convex function the app exports from its `workflows` module. A member may call
  `list`, `requirements` and `checkNeeds`; an owner may call `bind` and `unbind`; everything else is internal: registering
  (`register`, `registerOne`, `remove`), giving out and ending work (`take`, `waiting`, `reportModels`, `complete`, `fail`,
  `heartbeat`, `findTasks`, `claimKey`, `createTask`, `requeueTask`, `setTaskFields`, `moveToFront`, `timerTurnDue`,
  `admitPoolWork`), carrying tasks between workflows (`startSubWorkflowTasks`, `subWorkflowTaskEnded`,
  `sweepSubWorkflowTasks`), step timing telemetry (`emitStepTelemetry`), deleting the transcripts of deleted runs
  (`releaseFiles`, see [What retention deletes](#what-retention-deletes)), resources (`bindResources`, `bindResource`,
  `unbindResource`, `moveBindings`, `unboundResources`, `resourceRequirements`, `resourceOfRun`, `callResource`), and
  readings (`counts`, `modelGroups`, `installedWorkflows`, `tasksAt`, `stepStats`, `stepRuns`,
  `workflow`, `task`, `budgets`, `spendingLimit`, `recordSpendingReading`, `prune`). The organization supplies who a person
  is (`authorizePerson: AuthorizeWorkflowPerson`), its connectors (`inventory: WorkflowConnectorInventory`), the resource
  providers a run's call is checked against (`boundCalls: BoundCallProviders`), its own rule for which connector
  function any caller may reach (`findResourceFunction`, answering a `ConnectorResourceFunction`), an optional
  fail-open step telemetry sink (`maybeEmitStepTelemetry: Option.Option<EmitStepTelemetry>`), and optional first-party
  worker pool admission settings (`maybeWorkerPoolEnqueue: Option.Option<WorkerFunctionReference<"mutation">>` defaulting
  to `Option.none()`, and `runnerGroupBindings: ReadonlyArray<BoundRunnerGroup>` defaulting to `[]`). `register` registers
  every workflow, each in a transaction of its own: one whose registration is refused (by the organization's own
  `registerOne` guard or by its component) keeps its old registration and stops no other, and once every other workflow
  is registered, `register` fails with `WorkflowRegistrationRefused`, naming each refused workflow with its refusal's tag
  and message.
- **Step wait-time & execution-time telemetry (`src/workflows/telemetry.ts`):** When `maybeEmitStepTelemetry` is
  configured and the app exports `emitStepTelemetry` from its `workflows` module, `register` attaches the optional
  `emitStepTelemetry` action hook to each workflow component. On every step lifecycle transition (claim/start,
  sub-workflow entry, external/human input resume from a resumable end state, withdrawal while waiting, completion,
  failure, outside failure, lease expiry, and withdrawal during a run), the component schedules `emitStepTelemetry`
  asynchronously with zero extra database reads on idle polls. `buildStepTelemetryMetrics` translates each event into a
  vendor-agnostic `observability.metric` `ingestBatch` payload under namespace `workflows` (`WORKFLOW_TELEMETRY_NAMESPACE`):
  - `workflow.step.wait_duration` (`ms`, histogram) & `workflow.step.waits` (`1`, counter): wait time before active
    execution starts or input arrives, tagged with `organization`, `workflow`, `step_id`, `wait_kind`
    (`queue` | `input` | `retry`), `outcome` (`started` | `resumed` | `withdrawn`), and bounded optional `step_kind`,
    `worker_kind` (`compute` | `managed`), `device` (ephemeral `compute:*` IDs collapsed to `"compute"`), `model`, and
    `input_event`. Retry wait is measured from the prior failed run's `endedAt` so retries never double-count initial
    queue wait.
  - `workflow.step.duration` (`ms`, histogram) & `workflow.step.runs` (`1`, counter): active step execution duration
    from start/claim to terminal outcome, tagged with `organization`, `workflow`, `step_id`, `step_kind`, `outcome`
    (`completed` | `failed` | `outside_failed` | `lease_expired` | `withdrawn`), `attempt_kind` (`initial` | `retry`),
    and bounded optional `end_state`, `worker_kind`, `device`, and `model`.
  - Emission always fails open: sink or observability errors are caught and never fail or block workflow execution.
- **Admission & spending-limit storage:** `workflowAdmissionTables`, `workflowsPaused`, `writeWorkflowPause`,
  `spendingLimitTables`, `spendingReadArgs`, `readSpendingLimit`, `setSpendingLimit`, `recordSpendingReading`.
- **Member views & owner controls:** `workflowViewFunctions` (`WORKFLOW_VIEW_DEFAULTS`) exposes `list`, `workflow`,
  `activityNow`, `activityFinished`, `activityRuntime` (deprecated, see [A workflow page's reads](#a-workflow-pages-reads)),
  `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`, `tasks`, `taskNotes`, the `transcript` action and its internal
  `transcriptFile` query (see [A run's transcript](#a-runs-transcript)), `workflowPause`,
  `spendingLimit`, and owner-only `setWorkflowPause`, `setRunLimit`, `setBudgets`, `setSpendingLimit`, `createTask` and
  `moveTaskTo` (7.3.0, see [A workflow's tasks, by hand](#a-workflows-tasks-by-hand-730)), decoupled from organization
  authentication via `authorizePerson: AuthorizeWorkflowPerson`. Each public function requires `sessionToken: string`.
  The internal `modelGroups({ workflow, sessionToken })` query uses only the account returned by the authorizer.
- **Workflow proposals:** `proposalFunctions` requires a session for `list` and `get`. The deployment writes through
  the internal `put` and `remove` mutations.
- **Worker access:** Pass the derived organization session as `sessionToken` on every Convex call. For
  `workerHttp`, send `X-Jive-Session-Token: jive_org_...` or `Authorization: Bearer jive_org_...`. An explicit
  session header takes precedence. Set `maybeAuthorizeSession` to `Option.some(authorize)` in the settings for
  `workerFunctions` and `workerHttp`. The default denies access. The authorizer checks the synced session and
  local permissions for the requested organization and purpose (`work` or `intake`). Supply the same authorizer
  as `maybeAuthorizeWorkerSession` for worker comments. For people, `authorizePerson(ctx, { ownerOnly, sessionToken })`
  checks membership and any required management permission. Return the verified account for comments and model reports.
- **Waiting between takes (6.9.0):** a signed-in person's machine, such as a laptop serving workflows through skill-sync,
  needn't ask `take` on a timer. It subscribes to the worker query `waiting({ sessionToken, steps })`, naming the
  steps it serves as it names them to `take`, at most 200:
  - The answer lists each named step that could hand out a task now, with the flows at the head of its queues:
    `[{ workflow, step, heads }]`. A step qualifies when its workflow isn't paused, a task waits at it, and its budget
    has room. The answer holds no task's fields, files or notes.
  - It asks each workflow's component once for all the steps named of it (`worker.takeableSteps`), so every read is
    indexed and bounded. With them it sends what its installed graph says of them (the graph's hash, each step's budget
    and queues), so while that is the graph registered the component reads the workflow's registration summary instead
    of its row and graph, and a write to the row that changes neither pause nor budgets (a timer's generation, a
    retention pass) doesn't run it again; otherwise it reads the row once per run. Convex re-runs it only when one of
    those reads changes, and it reads only what could change the answer (6.12.2). A paused workflow, or a step whose budget is 0,
    has none of its queues read. A budget's running runs are read only while a task waits at one of its steps. So a
    task arriving, a run freeing a budget a task waits on, a resume or a raised budget runs it again at once. A run
    ending while no task waits, a lease renewed, a skipped timer turn or a model report renewed doesn't. Before 6.12.2
    it read the workflow's row once for each step and re-ran whenever any run of a budget it served ended.
  - The machine calls `take` once for each answer that lists a step. `take` still decides everything else (budgets,
    pauses, the spending hold, model accounts, versions). A machine that gets nothing from it asks again no sooner
    than a minute later while the answer stays the same.
  - The session check runs only when the query does. Convex doesn't re-run a subscription as time passes, so a waiting
    machine subscribes again at least every 10 minutes, and an expired session is refused then. A revoked one is
    refused at once.
  - It refuses a token that may not serve one of the named workflows, a machine the launcher started (which watches its
    launch), and an organization without `workflows.maybeWaiting`.
  - While it waits, the machine keeps its model offers in the activity view with `reportModels({ sessionToken,
    packageVersions, modelOffers })`. This is the same report `take` carries, admitted the same way, and it answers
    `{ renewInMs }`: two minutes, which keeps the three-minute report from expiring. A renewal reads the workflow's
    registration summary, never its row and graph: it keeps the report only where the package version reported is the
    one registered and the summary's graph hash is the installed graph's. `take` still checks both on the row.
  - Upgrading from 6.8: `WorkflowReferences.maybeWaiting` and `maybeReportModels` are required, so an organization
    that offers neither sets both to `Option.none()`. Its machines then keep asking `take` on their own timer.
- **Retracting feedback (5.4.0):** `workerHttp`'s `retractFeedback` serves `POST /worker/feedback/retract` with
  `{ "item": "<id>" }`, beside `POST /worker/feedback`, under the same intake session credential. The internal
  `retractFeedback` works in one transaction:
  - It finds the task by the credential's device and the item, so only the device that added an item retracts it.
  - It refuses a task that ended at one of `maybeFeedback`'s `maybeRetraction.keepWhenEndedAs`.
  - Otherwise it withdraws the task to `maybeRetraction.endState`, through `workflows.maybeWithdrawTask`, which calls
    the component's `tasks.withdraw`.
  - Answers: 200 `retracted`, `retractedWhenStepEnds` or `alreadyRetracted`; 404 `notFound`; 409 `ended`, `inStep`,
    or `notRetractableYet` when the registered version has no such final end.
  - `retracted` and `retractedWhenStepEnds` list `changesThatStay`: each step already run for the task that declares
    an `action` effect, with its title, the workflow's words for what stays, and its newest run's note.
  - An organization with no `maybeRetraction` or no `maybeWithdrawTask` answers 404 with a refusal and no outcome.
    The organization mounts the route with
    `router.route({ path: "/worker/feedback/retract", method: "POST", handler: routes.retractFeedback })`.
  - Upgrading from 5.3: `FeedbackSettings.maybeRetraction` and `WorkflowReferences.maybeWithdrawTask` are required,
    so an organization that doesn't retract feedback sets both to `Option.none()`.
  - The note on a withdrawn task names the device that retracted it, by its name and ID.
- **Reading what became of feedback (7.2.0):** `workerHttp`'s `feedbackStatus` serves `GET /worker/feedback?item=<id>`
  under the same intake session credential and checks as adding and retracting one, and writes nothing. The internal
  `feedbackStatus` query finds the task as `retractFeedback` does, by the credential's device and the item, then reads
  it through `workflows.maybeTaskStatus` (`workflowFunctions`' `taskStatus`, which calls the component's
  `tasks.status`):
  - `tasks.status` reads the task's row, its workflow's registered graph and the one flow each task-creating event
    started for it: never its step runs, so it reads as many rows however long the task's history is.
  - Answers 200 with `queued` and the step it waits for, `inStep` with the step and `since`, `ended` with `endedAs`,
    `at` and the task's `fields` (what an end means, such as what `installed` installed, is in the workflow's own
    fields), or `retracted` with `at`, each with `task`. 404 `notFound` for an item this device never added, whoever
    else added one by that name, which reads nothing of any task; a request naming no item is 400.
  - An organization with no `maybeTaskStatus` answers 404 with a refusal and no outcome. The organization mounts the
    route with `router.route({ path: "/worker/feedback", method: "GET", handler: routes.feedbackStatus })` and exports
    `feedbackStatus` from its workers module.
  - Upgrading from 7.1: `WorkflowReferences.maybeTaskStatus` is required, so an organization that doesn't tell feedback
    status sets it to `Option.none()`.
- **First-party worker pool (`component/workerPool.ts`, `src/worker-pool/`):**
  - Direct engine-owned worker coordination with explicit caller identity (`owner` and `deviceId`, derived server-side from
    the authenticated organization or launch-bound session — never trusted from client arguments).
  - Component operations (`component.workerPool.*`):
    - `register`: registers or updates `(owner, deviceId)` in a `runnerGroup` with optional explicit `steps`, `maxConcurrency`,
      bounded `warmKeys` (up to `MAX_POOL_WARM_KEYS = 32`), and heartbeat `ttlMs` (default 180s for ~60s cadence), immediately
      dispatching eligible queued tasks. Refuses hijacking an active `deviceId` owned by another owner (`DeviceOwnedByOther`).
    - `heartbeat`: isolated per-device heartbeat touching only `workerPoolHeartbeats` (1 indexed read + 1 patch when `warmKeys`
      is omitted), giving 50+ concurrent idle workers zero OCC retries against each other or active pool/task writes.
    - `drain`: marks the worker draining so active runs finish while no new tasks are assigned.
    - `unregister`: safely removes the worker and returns assigned/claimed tasks to the queue in bounded reads
      (`MAX_UNREGISTER_TASKS = 64`), refusing cleanly with `UnregisterTooManyTasks` if an active device exceeds the bound.
    - `assignedTasks`: reactive per-device live query indexed by `(assignedOwner, assignedDeviceId, status)` — strictly scoped
      to the authenticated caller's `(owner, deviceId)`, eliminating 5s polling and cross-device thundering-herd races.
    - `enqueueTask`, `claimTask`, `completeTask`, `failTask`, `getWorker`: O(1) indexed matching via `workerPoolWarmKeys`
      (`by_group_key_available_assigned`) and `workerPoolEligibility` (`by_group_step_available_assigned`) with zero Convex
      table scans (`lint-scans` clean) and no `take(16)`/`take(32)` stranding; 20-second automatic claim-timeout failover
      (`DEFAULT_CLAIM_TIMEOUT_MS = 20_000` via scheduled `expireClaim`); soft `warmKeys` preference with a 60-second FIFO
      starvation guard (`WARM_AFFINITY_STARVATION_GUARD_MS = 60_000`); and per-device scheduled + on-demand stale worker expiry
      (`expireWorker`).
  - Organization factory hook: `workerPoolFunctions({ ...WORKER_POOL_DEFAULTS, organization, maybeAuthorizeSession, maybeWorkerWorkflows, pool })`
    exposes `register`, `heartbeat`, `drain`, `unregister`, `assignedTasks`, `claimTask`, `completeTask`, `failTask`, and internal
    `enqueueTask` using the same session/launch-bound auth hooks as `workerFunctions` (zero `POST /worker/token`).
  - Engine-to-pool admission (`src/workflows/pool-admission.ts`, `workflowFunctions`): pass
    `maybeWorkerPoolEnqueue: Option.some(makeFunctionReference<"mutation">("workerPool:enqueueTask"))` and
    `runnerGroupBindings` (from `bindWorkflowRunnerGroups` / `bindRunnerGroup`) into `workflowFunctions(...)` and export
    `admitPoolWork` from the app's `workflows` module. `register` attaches an `admitPoolWork` `FunctionHandle` only to
    workflows with bound steps (preserving zero overhead for unbound workflows and `Option.none()`). The engine keeps
    one authoritative queue and admits runnable bound tasks in bounded batches (`POOL_ADMISSION_BATCH = 16`, indexed
    queries with zero scans) across `createTask`, `deliverResourceEvent`, `startTimerTurn`, step completion, `moveTaskTo`,
    `requeue`, `moveToFront`, `setTaskFields`, `setBudgets`, `setRunLimit`, unpause (`setWorkflowPause(false)`),
    spending-hold clearance (`recordSpendingReading` and `setSpendingLimit`), and scheduled retry wakeups (`notBefore`
    delays are never enqueued early). `enqueueTask` deduplicates active `(workflow, taskId, step)` pool tasks in O(1)
    via `by_workflow_task_step_status` so repeated admission checks never create duplicate pool tasks, while preserving
    task/step `affinityKey` (`<repo>#<branch>`).
  - Reactive worker pool client and loop (`worker/pool-client.ts`, `worker/pool-worker.ts`, `worker/compute-worker.ts`):
    - `ConvexWorkerPoolClient` / `organizationWorkerPoolClient` (`WorkerPoolClient` service) calls `workerPoolFunctions`
      directly with an existing organization or launch-bound `sessionToken` (`jive_org_...`, zero `POST /worker/token`),
      subscribing reactively to `workerPool:assignedTasks` via `ConvexClient.onUpdate` with zero 5s HTTP polling.
    - `runPoolWorker` / `workInPool` (and `runComputePoolWorker` when `JIVE_WORKER_POOL_MODULE` and `JIVE_RUNNER_GROUP` are
      set on a compute machine) registers on startup with `(runnerGroup, image, steps, maxConcurrency, warmKeys)`, runs
      isolated ~60s heartbeats omitting unchanged `warmKeys`, claims assigned tasks immediately inside the 20s claim
      timeout, executes up to `maxConcurrency`, reports `completeTask` / `failTask` (with `PoolTaskRequeue` for requeues),
      and performs graceful shutdown (`drain` -> finish in-flight runs -> `unregister`). Existing `take` / `complete` /
      `watch` (`workOnce`, `workUntilIdle`, `workForever`, `workWhileWarm`) paths remain unchanged.
- **Typed Runner Groups (`src/runner-groups.ts`) & `Workflow.make` literal image extraction:**
  - Pure, import-free TypeScript contract (`defineRunnerGroup`, `RUNNER_GROUP_DEFAULTS`, `bindRunnerGroup`,
    `bindWorkflowRunnerGroups`, `RunnerGroupDeclaration`, `WorkflowStepImages`, `WorkflowStepImagesOf`,
    `CompatibleRunnerGroup`, `IsExactLiteralImage`) so `src/index.ts` compile-time checking never pulls runtime step code
    into `convex.config.ts`.
  - `MachineSpec<Image>`, `machineSpec`, `Workflow.machine`, `StepBuilder`, and `Workflow.make` preserve literal container
    image types on machine-declaring steps (`code`, `agent`, `decision`, `inputsChanged`, `syncList`) while excluding
    non-machine steps. `WorkflowStepImagesOf<typeof workflow>` and `Workflow.stepImagesOf(workflow)` (`workflowStepImagesOf`)
    extract the typed `WorkflowStepImages` map directly from a `Workflow.make` definition so `bindWorkflowRunnerGroups`
    checks compiled workflow step images against org-declared runner groups (`RunnerGroupImageMismatch` on mismatch or
    widened `string`, failing closed at runtime).
- **Workflow comments (`src/comments`):** `commentTables` (`workflowComments`, `workflowCommentReactions`),
  `workflowVersionValidator`, `commentAuthorValidator`, `reactorValidator`, `WORKFLOW_COMMENTS_SERVICE`,
  `WORKFLOW_COMMENTS_DEFAULTS`, `COMMENT_TASK_EVENT`, and `workflowCommentFunctions` (`list`, `add`, `react`, `edit`,
  `commentGet`, `commentReact`, `commentReply`, `commentEdit`), decoupled from organization authentication via
  `authorizePerson: AuthorizeWorkflowAccount` and `maybeAuthorizeWorkerSession: Option.Option<AuthorizeWorkerSession>`.
- **Resource declarations, bindings, models & bound calls:** `resourceTables` (sharing `computePreparation` with
  `computeLauncherTables`, plus `modelRunClaims`, `workerModelReports`, `resourceBindings`), `WorkflowDeclarations`,
  `OrganizationResources`, `OrganizationModels`, `isGeneration`, `isClassifier`, `StepRunUses`, `findNewest`, `permittedOffers`, `deviceResources`,
  `groupsOf`, `boundCallResolver`, `findBoundArguments`, `canonicalBindingId`, `pinnedPermissionsOf`, `requiresImmutableId`,
  `connectorIdOf`, `isSafeBoundId`, `ModelTarget`, and
  `validDigitalOceanShareId` (which `bindResource` no longer applies since 6.12.1: kept for callers outside the platform).

## Developing it

`bun run typecheck` checks `src`, `component` and `worker` (`tsconfig.json`), and `dashboard` with the DOM
(`dashboard/tsconfig.json`). The build emits only `src`.
`bun run jive:cicd:audit` runs `jive-library cicd audit`, `jive-backend-convex lint-scans` (the shared Convex query-scan
rules from `jive-abstract-backend-convex`), and `bun scripts/check-package.ts`.
`bun run test` runs every test. The end-to-end tests run in an organization package against a local anonymous Convex
deployment.

`test/wire` plays every kind of run against the component on an in-memory Convex and compares each reply and each stored
document with `transcript.json`, which 4.3.0 wrote. Organizations hold those documents, and workers of other versions read
those replies, so a difference there needs a migration. `WRITE_TRANSCRIPT=true bun test test/wire` writes the file again.
