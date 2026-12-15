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

It ships its source, and three entry points:

| Import | Holds |
| --- | --- |
| `@jive-sh/workflow-platform` | Defining workflows (`Workflow.make`, `TaskSchema.make`), the step services (`AgentRunner`, `FileStore`, `ProgramBuild`, `Tasks`, `WorkflowComments`) and the graph types |
| `@jive-sh/workflow-platform/component/convex.config.js` | The Convex component a workforce installs once per workflow (`app.use(workflowPlatform, { name })`) |
| `@jive-sh/workflow-platform/worker/index.js` | The worker loop (`workOnce`, `workUntilIdle`, `workForever`) and its Convex client |
| `@jive-sh/workflow-platform/dashboard/index.js` | The workflow views: a workflow's diagram with tasks, time, tokens or cost on every step and queue, a pie of it by step, and a panel of each step's tasks, access, stats and runs with their transcripts ([dashboard/README.md](dashboard/README.md); 1.2.0; 1.4.1 fits each diagram to its width at a readable scale; 1.10.0 draws any workflow from its graph, pinches and pans on a phone, compares a proposed version with the current one, and reports each tapped element's key for comments) |

Write `.js` in the import: TypeScript and Convex's bundler both resolve it to the shipped `.ts`. Convex's codegen
writes `@jive-sh/workflow-platform/component/_generated/component.js` into an app installing the component, for the
component's API types.

## A workflow

```ts
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { Schema } from "effect"

export const review = Workflow.make({
  name: "review",
  task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.String, good: Schema.Boolean }) }),
  endStates: ["approved", "rejected"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({
    check: step.code({
      endStates: ["ok", "bad"],
      run: function* (task) {
        return { endState: task.fields.good ? ("ok" as const) : ("bad" as const) }
      },
    }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "check" } },
    { from: { step: "check", endState: "ok" }, to: { end: "approved" } },
    { from: { step: "check", endState: "bad" }, to: { end: "rejected" } },
  ],
})
```

A package that builds its steps as values of their own, to export them (as a compiled diagram binds its elements to
them), gets the same builder outside a workflow from `Workflow.stepsOf(taskSchema)` (1.1.0).

A step's `access` lists what its code may use: services (the platform's or an organization's) and the workflows whose
tasks it may read and write. Nothing listed grants nothing, a `run` that uses anything else fails to compile, and the
worker gives a run only what its step lists.

A workflow carries the npm package it comes from (1.11.0): `Workflow.make({ package: { name, version, repository } })`,
which the definition holds as `package` (an `Option`, none when not given). A workflow package's build writes it from
the package's own `package.json` and git remote (`jive-abstract-agentic-workflow` 0.4.0), so no one writes it by hand.
It stays out of the graph, so a release of the package that leaves the diagram as it was keeps the workflow's
`version`. The component's `workflows.register` takes it as `package` and keeps it on the workflow, `workflows.get`
returns it, and a registration naming none leaves the workflow with none rather than the package an earlier one named.

## What a workflow can do

- **Events:** a task, a request, a change to a field (which can resume a task waiting at an end state), a timer, and a
  declared item list kept in step by `step.syncList`. A workflow may have any number of them, of any kinds. A timer's
  turn task is what the schema decodes from the fields the timer names (`{ kind: "timer", everyMs, fields }`, as
  stored), or from `{}` when it names none; so a workflow whose items arrive with required fields names its turn's
  values on the timer and its schema keeps refusing an item without them (2.1.0). A named field the schema lacks, or a
  required one left out, refuses the workflow at registration. A timer's turn starts a task only when it can make
  progress: not while the workflow is paused, its first step's budget is full, or an earlier turn of the same timer
  still waits to be taken (2.1.0; before, a timer no worker took from added a waiting turn every period, 659 of them on
  one 5-minute timer). A turn that starts none is kept as skipped with why (`events.skippedTimerTurns`).
- **Description (2.1.0):** `description` in `Workflow.make`, the words its diagram's process documentation holds, goes
  into the graph as `description`; the workflow views show it at the top, above the diagram, unless the host passes
  `showDescription: false` because its own page shows it (2.2.0).
- **Steps:** code, an agent, a sub-workflow (`step.workflow`, or `step.each` with `collect`), an inputs gate
  (`step.inputsChanged`), retries with a delay and a give-up end state, notes on a task that later steps read, and
  writes to other tasks (`StepOutcome.others`) in the same transaction as the step's own result. A note written that
  way carries its writer as `by: { workflow, step, task }` (1.1.0; 1.0.0 put the writer in the note's words).
- **Bounded loops (1.9.0):** a line out of a step's end state can carry a `limit: { times, giveUp }`, such as a loop
  back to an earlier step: after a task's flow has travelled it `times` times, the step's next end in that state leaves
  through `giveUp`, another of the step's end states, with why as a task note, and the run records `giveUp` as its end
  state. The count starts over when a change event resumes the flow. The dashboard shows the limit under the line's
  name.
- **Sub-workflows (1.3.0):** a child at an end state one of its change events resumes is parked, not done. Its
  parent's step waits on, at no budget cost, and that end is no end of the step, so a parent line out of it is refused.
  `tasksAt` says where each parked child waits, in words (`inside`). `step.workflow({ workflow, returns })` copies
  the named child fields onto the parent as the step ends. To redo a child after its final end, send the parent back
  into its step, from another workflow's step with `others: [{ workflow, taskId, requeue: { event }, note }]`; a child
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
  lock across steps), and retention of records (7 days and the newest 10,000 runs by default).
- **Records:** every step run's worker, times, end state, error, spend (tokens by kind, requests, cost, compiles),
  CPU and memory, files and agent transcripts, read through the workforce's `stepStats`, `stepRuns`, `tasksAt`,
  `counts` and `task` queries.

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
  Check `tasks.get`, `tasks.find`, `tasks.notes` and `places.tasksAt` before removing the temporary module.

Keep the migration and component references out of public functions, worker routes and workflow hooks. The internal
mutation rejects authenticated user and worker identities. A deployment admin credential grants migration authority, including direct access to installed components.
Never distribute it to workers. Use scoped worker tokens.

## Steps on compute workers (1.6.0)

A workflow runs steps on machines its organization starts for it by declaring a compute worker resource and listing it
in those steps' access:

```ts
resources: { machines: { provider: "compute", type: "worker" } },
// in a code or agent step:
access: { resources: ["machines"] },
```

`computeResourcesOf(graph)` names each such resource with the steps that use it; a step may use at most one. The
organization binds the resource to its compute connection, and its launcher (`jive-abstract-organization`) starts
machines for the tasks queued in front of those steps. Each machine runs `worker/compute-worker.ts`, which reads its
environment (`ComputeWorkerEnvironment`: the organization's addresses, the worker functions' module, the worker's own
token and id, the workflow, the module exporting it and the compute resource), takes only those steps' tasks with that
token, keeps each run's files through the organization's `/worker/files` routes, and exits once none is left, so the
machine is removed. A step on the machine reaches what it declares in one of two ways:

- **A resource** (a repository, a model, a store) through the API of the connector the organization bound it to, with
  `Resources` (below). The credential stays with the connector.
- **What the machine itself holds**, such as a toolchain on the organization's image (Wine and a compiler, emsdk), which
  the step runs directly. Setup a step needs once per machine (a Wine prefix per compiler) it keeps on the machine's
  disk, so the next run on that machine reuses it.

A worker checks only the steps it takes: one of its steps listing a service the machine lacks (an `AgentRunner`, a
`ProgramBuild`) stops it at start (`WorkerLacksService`), while a step on another compute resource is not its concern
(1.12.0).

## A step's resources (1.12.0)

A workflow declares each resource with what its steps do with it, in its provider's own permission words, and a step
lists the resources it uses and the `Resources` service:

```ts
resources: { source: { provider: "git-host", type: "repository", permissions: ["read"] } },
// in a code or agent step:
access: { services: [Resources.Resources], resources: ["source"] },
run: function* () {
  const resources = yield* Resources.Resources
  const answer = yield* resources.call({ resource: "source", module: "repositories", function: "get", args: { id } })
  // ...
},
```

1. Binding the resource (`jive-abstract-organization`) grants the workflow, as the holder `workflow:<name>`, exactly
   the declared permissions on the bound instance at the connector.
2. `call` sends the resource's name, the provider's resource function (`module` and `function`) and its own
   arguments to the organization's `resourceCall` as the run's (`IWorkflowPlatformClient.resourceCalls`). A resource
   the step's access doesn't list is refused before anything is sent.
3. The organization's server checks that the run is the worker's, that the step lists the resource and that it is
   bound, then runs the connector's function on the bound connection as `workflow:<name>`.
4. The connector checks the grant, opens its sealed credential, does the work, and answers. The answer, a
   `{ status: "refused", reason }` included, is the step's to read, typically through its provider's typed client.

### Model account priority

An agent step that uses `AgentRunner` can list its generative resources in preferred order alongside the other
resources it needs. Each name has an ordinary workflow declaration with provider `agentic`, type
`generative-inference` and the connector's generation permission. Bind each declaration to an installed connection
and resource ID in the organization. For example, a step listing `["primary", "repository", "backup"]` tries
`primary` then `backup` when those two declarations provide generation.

The organization selects an account before starting the run. When all accounts are busy or exhausted the step stays
on its queue, and the dashboard shows it as blocked. Workers continue polling. A run keeps its selected account
across its inference calls, and the organization's spending limit still applies to new agent runs.

The worker needs an `AgentRunner.forResource` adapter for the installed generative connector. The adapter uses the
run's scoped resource client for inference and returns the usual transcript and spend. Classifier resources serve
classification steps through their own connector.

A worker whose organization has no `resourceCall` refuses to start for a step that lists `Resources`. A compute worker
resource declares no permissions: the organization's launcher grants its machines itself.

[`jive-agentic-workflow-compute-check`](https://github.com/jive-sh/jive-agentic-workflow-compute-check) provides a workflow
an organization installs to prove that path. Each request's one step
runs on a machine the launcher starts, writes a file through the organization and reads it back, keeps `machine.json`
(the machine's worker id, CPUs, memory and Bun version) on its task, and ends `checked`.

The worker loop's options take the same narrowing: `steps` limits a worker to some steps, and `fileStoreOf` gives each
run its own file store.

`2.0.0` removes the bundled `worker/compute-check` module. Install `jive-agentic-workflow-compute-check` in the
organization and on its compute machines, and import its `/workflows` export before upgrading the platform.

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

## Developing it

`bun run typecheck` checks `src`, `component` and `worker` (`tsconfig.check.json`), and `dashboard` with the DOM
(`tsconfig.dashboard.json`); `tsconfig.json` is the library abstract's one line, which its build uses for `src`.
`bun run test` runs the unit tests of `src`, `worker` and `dashboard`. The end-to-end tests run in an organization
package against a local anonymous Convex deployment.
