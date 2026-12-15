import { Context, Effect, Option, pipe } from "effect"
import type { FunctionHandle } from "convex/server"
import {
  type Budgets,
  errorKept,
  nothingUsed,
  noSpend,
  type NoteWriter,
  type OutsideFailure,
  type ParentRef,
  type SkippedOther,
  type StepMeasurements,
  type TaskFile,
  type TaskNote,
  type Travelled,
  versionOf,
  type WorkflowGraph,
  type WorkforceHooks,
  type WorkflowPackage,
} from "../src/graph"
import { MACHINE_BATCH } from "../src/compute/machine"
import { internal } from "./_generated/api"
import { notesOf } from "./notes"

/** How often a registered workflow's retention pass runs (`retention.ts`). */
export const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000
import type { Doc, Id, TableNames } from "./_generated/dataModel"
import type { MutationCtx } from "./_generated/server"

export type WorkflowRow = Doc<"workflows">
export type TaskRow = Doc<"tasks">
export type FlowRow = Doc<"flows">
export type StepRunRow = Doc<"stepRuns">
export type BudgetName = StepRunRow["budget"]
export type SubWorkflowTaskRow = Doc<"subWorkflowTasks">

/**
 * The component's tables, as the state transitions the engine makes. The one place Convex's promise API is
 * crossed; everything above it is Effect.
 */
export interface IWorkflowStore {
  readonly now: number
  readonly pendingRetryOrder: boolean
  getWorkflow(name: string): Effect.fn.Return<Option.Option<WorkflowRow>>
  insertWorkflow(input: {
    readonly graph: WorkflowGraph
    readonly hooks: Option.Option<WorkforceHooks>
    readonly package: Option.Option<WorkflowPackage>
  }): Effect.fn.Return<WorkflowRow>
  /** Replaces the graph, hooks and package; a registration naming no package leaves the workflow with none. */
  replaceGraph(input: {
    readonly workflow: WorkflowRow
    readonly graph: WorkflowGraph
    readonly hooks: Option.Option<WorkforceHooks>
    readonly package: Option.Option<WorkflowPackage>
  }): Effect.fn.Return<WorkflowRow>
  setBudgets(input: { readonly workflow: WorkflowRow; readonly budgets: Budgets }): Effect.fn.Return<void>
  setRunLimit(input: { readonly workflow: WorkflowRow; readonly limit: number | null }): Effect.fn.Return<void>
  setPaused(input: { readonly workflow: WorkflowRow; readonly paused: boolean }): Effect.fn.Return<void>
  startTimers(input: { readonly workflow: WorkflowRow }): Effect.fn.Return<void>
  /** Schedules a timer's next tick in its workflow's current generation, writing nothing, so a tick never contends with a call on its workflow. */
  rescheduleTimer(input: { readonly workflow: WorkflowRow; readonly event: string; readonly everyMs: number }): Effect.fn.Return<void>
  /** Schedules a timer's turn at once, as a mutation apart from its tick (`Engine.timerTurn`), in the workflow's current generation. */
  scheduleTimerTurn(input: { readonly workflow: WorkflowRow; readonly event: string }): Effect.fn.Return<void>

  /** Keeps why a timer's turn started no task, counting the turns skipped in a row. */
  recordSkippedTimerTurn(input: { readonly workflow: string; readonly event: string; readonly reason: string }): Effect.fn.Return<void>
  /** Clears a timer event's skipped turns, once one of its turns starts a task. */
  clearSkippedTimerTurns(input: { readonly workflow: string; readonly event: string }): Effect.fn.Return<void>

  getTask(id: Id<"tasks">): Effect.fn.Return<Option.Option<TaskRow>>
  insertTask(input: {
    readonly workflow: string
    readonly fields: unknown
    readonly files: ReadonlyArray<TaskFile>
    readonly parent: Option.Option<ParentRef>
    readonly listedAs: Option.Option<{ readonly event: string; readonly key: string }>
  }): Effect.fn.Return<TaskRow>
  /** Marks a list task whose item left the list after it ended, or clears the mark when its item comes back. */
  setLeftWhileEnded(input: { readonly task: Id<"tasks">; readonly left: boolean }): Effect.fn.Return<void>
  /** Every task a list event made, whatever became of it. */
  listedTasksOf(input: { readonly workflow: string; readonly event: string }): Effect.fn.Return<ReadonlyArray<TaskRow>>
  /** The task listed under `key` on a list event, if any. */
  listedTaskOf(input: { readonly workflow: string; readonly event: string; readonly key: string }): Effect.fn.Return<Option.Option<TaskRow>>
  /** Up to `limit` tasks listed on a list event, by key, after `afterKey`. */
  listedTasksAfter(input: { readonly workflow: string; readonly event: string; readonly afterKey: string; readonly limit: number }): Effect.fn.Return<ReadonlyArray<TaskRow>>
  setTaskData(input: { readonly task: Id<"tasks">; readonly fields: unknown; readonly files: ReadonlyArray<TaskFile> }): Effect.fn.Return<void>
  markTaskEnded(input: { readonly task: Id<"tasks">; readonly endState: string }): Effect.fn.Return<void>
  /** The task left the end state it had ended in: a change event resumed it. */
  markTaskResumed(task: Id<"tasks">): Effect.fn.Return<void>
  insertSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly workflow: string }): Effect.fn.Return<void>
  /** Schedules the next batch of a sub-workflow step's entries, as a mutation of its own (`Engine.continueSubWorkflowEntries`). */
  scheduleSubWorkflowEntries(input: { readonly flow: Id<"flows">; readonly from: number }): Effect.fn.Return<void>
  /** Schedules the next positions of a list sync, as a mutation of its own (`Engine.continueListSync`). */
  scheduleListSync(input: { readonly workflow: string; readonly event: string; readonly step: string; readonly task: Id<"tasks">; readonly listed: ReadonlyArray<unknown>; readonly from: number; readonly afterKey?: string | undefined }): Effect.fn.Return<void>
  setSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly task: string }): Effect.fn.Return<void>
  markSubWorkflowTaskEnded(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly endState: string }): Effect.fn.Return<void>
  subWorkflowTasksOf(flow: Id<"flows">): Effect.fn.Return<ReadonlyArray<SubWorkflowTaskRow>>
  /** Forgets the sub-workflow tasks a flow waited on, once it leaves their step, so its next sub-workflow step starts with none. */
  clearSubWorkflowTasks(flow: Id<"flows">): Effect.fn.Return<void>
  /** Runs a workforce hook right after this transaction commits, so another workflow component is never entered mid-transaction. */
  scheduleHook(input: { readonly hook: string; readonly args: Record<string, unknown> }): Effect.fn.Return<void>

  insertFlow(input: { readonly workflow: string; readonly task: Id<"tasks">; readonly startedBy: string; readonly place: string }): Effect.fn.Return<FlowRow>
  getFlow(id: Id<"flows">): Effect.fn.Return<Option.Option<FlowRow>>
  /**
   * Moves a flow to a place. `notBefore` keeps workers from taking it until then; any other move clears it. `travelled`,
   * when given, replaces its counts of limited lines travelled; otherwise they stay.
   */
  moveFlow(input: { readonly flow: Id<"flows">; readonly place: string; readonly enteredAt: number; readonly notBefore?: number; readonly travelled?: Travelled }): Effect.fn.Return<FlowRow>
  releaseDueRetries(input: { readonly workflow: string; readonly upTo: number }): Effect.fn.Return<boolean>
  interruptedAt(input: { readonly workflow: string; readonly step: string; readonly upTo: number; readonly startedBy: ReadonlySet<string> }): Effect.fn.Return<ReadonlyArray<FlowRow>>
  /** If restricted to current arrivals, skip retained flows whose start event no longer brings in tasks. */
  headOf(input: { readonly workflow: string; readonly place: string; readonly startedBy?: ReadonlySet<string> }): Effect.fn.Return<Option.Option<FlowRow>>
  /** The first `upTo` flows waiting at a place that a worker may take now, oldest first. */
  headsOf(input: { readonly workflow: string; readonly place: string; readonly upTo: number; readonly retriesReleased?: boolean; readonly startedBy?: ReadonlySet<string> }): Effect.fn.Return<ReadonlyArray<FlowRow>>
  /** The flow that has waited longest at a place, whatever its retry delay. */
  firstAt(input: { readonly workflow: string; readonly place: string }): Effect.fn.Return<Option.Option<FlowRow>>
  /** A redirected flow keeps its creation time, which would put an older task ahead of peers on a clock tie. */
  queueTailTime(input: { readonly workflow: string; readonly place: string }): Effect.fn.Return<number>
  /** Whether a flow one event started waits at a place, whatever its retry delay. */
  isWaitingStartedBy(input: { readonly workflow: string; readonly place: string; readonly startedBy: string }): Effect.fn.Return<boolean>
  /** Every flow at a place. */
  flowsAt(input: { readonly workflow: string; readonly place: string }): Effect.fn.Return<ReadonlyArray<FlowRow>>
  flowsOfTaskStartedBy(input: { readonly task: Id<"tasks">; readonly startedBy: string }): Effect.fn.Return<ReadonlyArray<FlowRow>>
  flowsOfTask(task: Id<"tasks">): Effect.fn.Return<ReadonlyArray<FlowRow>>
  flowsOfWorkflow(workflow: string): Effect.fn.Return<ReadonlyArray<FlowRow>>

  workerBusy(input: { readonly workflow: string; readonly worker: string }): Effect.fn.Return<boolean>
  runningInBudget(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }): Effect.fn.Return<ReadonlyArray<StepRunRow>>
  /** Counts running step runs up to `upTo`, so a full budget is known without reading every run. */
  countRunning(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }): Effect.fn.Return<number>
  insertStepRun(input: {
    readonly flow: FlowRow
    readonly step: string
    readonly version: string
    readonly budget: BudgetName
    readonly worker: Option.Option<string>
    readonly leaseMs: Option.Option<number>
  }): Effect.fn.Return<StepRunRow>
  getStepRun(id: Id<"stepRuns">): Effect.fn.Return<Option.Option<StepRunRow>>
  runningStepRunOf(flow: Id<"flows">): Effect.fn.Return<Option.Option<StepRunRow>>
  /** Writes to other tasks the run made that were not applied, each with why. */
  recordSkippedOthers(input: { readonly run: Id<"stepRuns">; readonly skipped: ReadonlyArray<SkippedOther> }): Effect.fn.Return<void>
  finishStepRun(input: {
    readonly run: Id<"stepRuns">
    readonly status: "ended" | "failed"
    readonly endState: Option.Option<string>
    readonly error: Option.Option<string>
    readonly measurements: Option.Option<StepMeasurements>
    readonly note: Option.Option<string>
    /** Set on a failed run an outside service failed: it is no try (`Engine.fail`). */
    readonly outside: Option.Option<OutsideFailure>
  }): Effect.fn.Return<void>
  extendLease(input: { readonly run: Id<"stepRuns">; readonly leaseMs: number }): Effect.fn.Return<void>
  leaseExpiryOf(run: Id<"stepRuns">): Effect.fn.Return<Option.Option<number>>
  scheduleLeaseCheck(input: { readonly run: Id<"stepRuns">; readonly at: number }): Effect.fn.Return<void>
  stepRunsOfTask(task: Id<"tasks">): Effect.fn.Return<ReadonlyArray<StepRunRow>>
  /** Keeps a note about a task that no step wrote, such as why a call sent it back. */
  insertTaskNote(input: { readonly task: Id<"tasks">; readonly note: string; readonly by?: NoteWriter }): Effect.fn.Return<void>
  /** Everything said about a task, oldest first: its step runs' notes and the notes calls left. */
  notesOfTask(task: TaskRow): Effect.fn.Return<ReadonlyArray<TaskNote>>
  /**
   * The inputs fingerprint an inputs gate settled last: the newest finished run of the step whose task ended in one of
   * `settledBy`, across all its tasks.
   */
  lastFingerprintOf(input: { readonly workflow: string; readonly step: string; readonly settledBy: ReadonlyArray<string> }): Effect.fn.Return<Option.Option<string>>
  /** Deletes a workflow with every task, flow and step record it has; its timer ticks stop when they find it gone. */
  deleteWorkflow(workflow: WorkflowRow): Effect.fn.Return<void>
}

export class WorkflowStore extends Context.Service<WorkflowStore, IWorkflowStore>()("WorkflowStore") {}

export class ConvexWorkflowStore implements IWorkflowStore {
  /** Convex fixes the clock for the whole mutation, so every place a task enters in it shares this time. */
  readonly now = Date.now()
  pendingRetryOrder = false

  constructor(private readonly ctx: MutationCtx) {}

  /** Reads back a row this transaction just wrote; its absence would be a Convex defect, not an expected error. */
  private reload<Table extends TableNames>(id: Id<Table>, what: string) {
    return pipe(
      Effect.promise(() => this.ctx.db.get(id)),
      Effect.flatMap((row) => (row === null ? Effect.die(new Error(`${what} ${id} vanished inside its own transaction`)) : Effect.succeed(row))),
    )
  }

  *getWorkflow(name: string) {
    const row = yield* Effect.promise(() => this.ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", name)).unique())
    return Option.fromNullishOr(row)
  }

  *insertWorkflow(input: { readonly graph: WorkflowGraph; readonly hooks: Option.Option<WorkforceHooks>; readonly package: Option.Option<WorkflowPackage> }) {
    const id = yield* Effect.promise(() =>
      this.ctx.db.insert("workflows", {
        name: input.graph.name,
        graph: input.graph,
        budgets: input.graph.budgets,
        timerGeneration: 0,
        version: versionOf(input.graph),
        ...(Option.isSome(input.hooks) ? { hooks: input.hooks.value } : {}),
        ...(Option.isSome(input.package) ? { package: input.package.value } : {}),
      }),
    )
    return yield* this.reload(id, "workflow")
  }

  *replaceGraph(input: {
    readonly workflow: WorkflowRow
    readonly graph: WorkflowGraph
    readonly hooks: Option.Option<WorkforceHooks>
    readonly package: Option.Option<WorkflowPackage>
  }) {
    const hooks = Option.getOrUndefined(input.hooks)
    const workflowPackage = Option.getOrUndefined(input.package)
    const version = versionOf(input.graph)
    // Patching a field to undefined removes it: a workflow registered outside a workforce keeps no hooks, and one whose
    // registration names no package keeps none, never the one an earlier registration named.
    yield* Effect.promise(() => this.ctx.db.patch(input.workflow._id, { graph: input.graph, hooks, version, package: workflowPackage }))
    const { hooks: _replacedHooks, package: _replacedPackage, ...rest } = input.workflow
    const replaced: WorkflowRow = {
      ...rest,
      graph: input.graph,
      version,
      ...(hooks !== undefined ? { hooks } : {}),
      ...(workflowPackage !== undefined ? { package: workflowPackage } : {}),
    }
    return replaced
  }

  *setBudgets(input: { readonly workflow: WorkflowRow; readonly budgets: Budgets }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.workflow._id, { budgets: input.budgets }))
  }

  *setRunLimit(input: { readonly workflow: WorkflowRow; readonly limit: number | null }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.workflow._id, { runLimit: input.limit ?? undefined }))
  }

  *setPaused(input: { readonly workflow: WorkflowRow; readonly paused: boolean }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.workflow._id, { paused: input.paused || undefined }))
  }

  *startTimers(input: { readonly workflow: WorkflowRow }) {
    // A new generation: every tick still scheduled under the last one stops when it fires (`Engine.timerFired`).
    const timerGeneration = Math.max(this.now, input.workflow.timerGeneration + 1)
    for (const event of input.workflow.graph.events) {
      if (event.kind !== "timer") continue
      yield* Effect.promise(() =>
        this.ctx.scheduler.runAfter(event.everyMs, internal.events.timerTick, { workflow: input.workflow.name, event: event.id, generation: timerGeneration }),
      )
    }
    if (input.workflow.pruning !== undefined) yield* Effect.promise(() => this.ctx.scheduler.cancel(input.workflow.pruning!))
    const pruning = yield* Effect.promise(() => this.ctx.scheduler.runAfter(PRUNE_EVERY_MS, internal.retention.scheduledPass, { workflow: input.workflow.name }))
    yield* Effect.promise(() => this.ctx.db.patch(input.workflow._id, { timerGeneration, pruning }))
  }

  *rescheduleTimer(input: { readonly workflow: WorkflowRow; readonly event: string; readonly everyMs: number }) {
    yield* Effect.promise(() =>
      this.ctx.scheduler.runAfter(input.everyMs, internal.events.timerTick, { workflow: input.workflow.name, event: input.event, generation: input.workflow.timerGeneration }),
    )
  }

  *scheduleTimerTurn(input: { readonly workflow: WorkflowRow; readonly event: string }) {
    yield* Effect.promise(() =>
      this.ctx.scheduler.runAfter(0, internal.events.timerTurn, { workflow: input.workflow.name, event: input.event, generation: input.workflow.timerGeneration }),
    )
  }

  private *skippedTurnOf(input: { readonly workflow: string; readonly event: string }) {
    return yield* Effect.promise(() =>
      this.ctx.db.query("skippedTimerTurns").withIndex("by_workflow_event", (q) => q.eq("workflow", input.workflow).eq("event", input.event)).unique(),
    )
  }

  *recordSkippedTimerTurn(input: { readonly workflow: string; readonly event: string; readonly reason: string }) {
    const row = yield* this.skippedTurnOf(input)
    const at = Date.now()
    if (row === null) yield* Effect.promise(() => this.ctx.db.insert("skippedTimerTurns", { ...input, at, skipped: 1 }))
    else yield* Effect.promise(() => this.ctx.db.patch(row._id, { reason: input.reason, at, skipped: row.skipped + 1 }))
  }

  *clearSkippedTimerTurns(input: { readonly workflow: string; readonly event: string }) {
    const row = yield* this.skippedTurnOf(input)
    if (row !== null) yield* Effect.promise(() => this.ctx.db.delete(row._id))
  }

  *getTask(id: Id<"tasks">) {
    return Option.fromNullishOr(yield* Effect.promise(() => this.ctx.db.get(id)))
  }

  *insertTask(input: {
    readonly workflow: string
    readonly fields: unknown
    readonly files: ReadonlyArray<TaskFile>
    readonly parent: Option.Option<ParentRef>
    readonly listedAs: Option.Option<{ readonly event: string; readonly key: string }>
  }) {
    const id = yield* Effect.promise(() =>
      this.ctx.db.insert("tasks", {
        workflow: input.workflow,
        fields: input.fields,
        files: [...input.files],
        ...(Option.isSome(input.parent) ? { parent: input.parent.value } : {}),
        ...(Option.isSome(input.listedAs) ? { listedAs: { ...input.listedAs.value } } : {}),
      }),
    )
    return yield* this.reload(id, "task")
  }

  *setLeftWhileEnded(input: { readonly task: Id<"tasks">; readonly left: boolean }) {
    const task = yield* Effect.promise(() => this.ctx.db.get(input.task))
    if (task?.listedAs === undefined) return
    yield* Effect.promise(() =>
      this.ctx.db.patch(input.task, { listedAs: { event: task.listedAs!.event, key: task.listedAs!.key, ...(input.left ? { leftWhileEnded: true } : {}) } }),
    )
  }

  *listedTaskOf(input: { readonly workflow: string; readonly event: string; readonly key: string }) {
    const row = yield* Effect.promise(() =>
      this.ctx.db.query("tasks").withIndex("by_listed", (q) => q.eq("workflow", input.workflow).eq("listedAs.event", input.event).eq("listedAs.key", input.key)).first(),
    )
    return Option.fromNullishOr(row)
  }

  *listedTasksAfter(input: { readonly workflow: string; readonly event: string; readonly afterKey: string; readonly limit: number }) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("tasks")
        .withIndex("by_listed", (q) => q.eq("workflow", input.workflow).eq("listedAs.event", input.event).gt("listedAs.key", input.afterKey))
        .take(input.limit),
    )
  }

  *listedTasksOf(input: { readonly workflow: string; readonly event: string }) {
    return yield* Effect.promise(() =>
      this.ctx.db.query("tasks").withIndex("by_listed", (q) => q.eq("workflow", input.workflow).eq("listedAs.event", input.event)).collect(),
    )
  }

  *setTaskData(input: { readonly task: Id<"tasks">; readonly fields: unknown; readonly files: ReadonlyArray<TaskFile> }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.task, { fields: input.fields, files: [...input.files] }))
  }

  *markTaskEnded(input: { readonly task: Id<"tasks">; readonly endState: string }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.task, { endedAs: input.endState }))
  }

  *markTaskResumed(task: Id<"tasks">) {
    yield* Effect.promise(() => this.ctx.db.patch(task, { endedAs: undefined }))
  }

  *scheduleListSync(input: { readonly workflow: string; readonly event: string; readonly step: string; readonly task: Id<"tasks">; readonly listed: ReadonlyArray<unknown>; readonly from: number; readonly afterKey?: string | undefined }) {
    yield* Effect.promise(() => this.ctx.scheduler.runAfter(0, internal.tasks.continueListSync, { workflow: input.workflow, event: input.event, step: input.step, task: input.task, listed: [...input.listed], from: input.from, ...(input.afterKey === undefined ? {} : { afterKey: input.afterKey }) }))
  }

  *scheduleSubWorkflowEntries(input: { readonly flow: Id<"flows">; readonly from: number }) {
    yield* Effect.promise(() => this.ctx.scheduler.runAfter(0, internal.tasks.continueSubWorkflowEntries, input))
  }

  *insertSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly workflow: string }) {
    yield* Effect.promise(() => this.ctx.db.insert("subWorkflowTasks", input))
  }

  private *subWorkflowTaskFor(input: { readonly flow: Id<"flows">; readonly entryIndex: number }) {
    const row = yield* Effect.promise(() =>
      this.ctx.db.query("subWorkflowTasks").withIndex("by_flow_entry", (q) => q.eq("flow", input.flow).eq("entryIndex", input.entryIndex)).unique(),
    )
    if (row === null) return yield* Effect.die(new Error(`flow ${input.flow} waits on no sub-workflow task for entry ${input.entryIndex}`))
    return row
  }

  *setSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly task: string }) {
    const row = yield* this.subWorkflowTaskFor(input)
    yield* Effect.promise(() => this.ctx.db.patch(row._id, { task: input.task }))
  }

  *markSubWorkflowTaskEnded(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly endState: string }) {
    const row = yield* this.subWorkflowTaskFor(input)
    yield* Effect.promise(() => this.ctx.db.patch(row._id, { endedAs: input.endState }))
  }

  *subWorkflowTasksOf(flow: Id<"flows">) {
    return yield* Effect.promise(() => this.ctx.db.query("subWorkflowTasks").withIndex("by_flow_entry", (q) => q.eq("flow", flow)).collect())
  }

  *clearSubWorkflowTasks(flow: Id<"flows">) {
    for (const row of yield* this.subWorkflowTasksOf(flow)) yield* Effect.promise(() => this.ctx.db.delete(row._id))
  }

  *scheduleHook(input: { readonly hook: string; readonly args: Record<string, unknown> }) {
    // A hook is a function handle the workforce created at registration; Convex stores it as a plain string.
    const handle = input.hook as FunctionHandle<"mutation">
    yield* Effect.promise(() => this.ctx.scheduler.runAfter(0, handle, input.args))
  }

  *insertFlow(input: { readonly workflow: string; readonly task: Id<"tasks">; readonly startedBy: string; readonly place: string }) {
    const id = yield* Effect.promise(() => this.ctx.db.insert("flows", { ...input, enteredAt: this.now }))
    return yield* this.reload(id, "flow")
  }

  *getFlow(id: Id<"flows">) {
    return Option.fromNullishOr(yield* Effect.promise(() => this.ctx.db.get(id)))
  }

  *moveFlow(input: { readonly flow: Id<"flows">; readonly place: string; readonly enteredAt: number; readonly notBefore?: number; readonly travelled?: Travelled }) {
    const travelled = input.travelled === undefined ? {} : { travelled: [...input.travelled], priorFailures: undefined }
    yield* Effect.promise(() => this.ctx.db.patch(input.flow, { place: input.place, enteredAt: input.enteredAt, resumeFrom: undefined, notBefore: input.notBefore, ...travelled }))
    return yield* this.reload(input.flow, "flow")
  }

  /** Restore due retries to the ready index without changing their original position in the queue. */
  *releaseDueRetries(input: { readonly workflow: string; readonly upTo: number }) {
    return yield* Effect.promise(async () => {
      const page = await this.ctx.db.query("flows").withIndex("by_workflow_retry", (q) =>
        q.eq("workflow", input.workflow).gt("notBefore", undefined).lte("notBefore", this.now)).take(input.upTo + 1)
      for (const flow of page.slice(0, input.upTo)) await this.ctx.db.patch(flow._id, { notBefore: undefined })
      return page.length > input.upTo
    })
  }

  *interruptedAt(input: { readonly workflow: string; readonly step: string; readonly upTo: number; readonly startedBy: ReadonlySet<string> }) {
    return yield* Effect.promise(async () => {
      // Taking a checkpoint clears resumeFrom in the same transaction that creates the run.
      const queue = this.ctx.db.query("flows").withIndex("by_resume", (q) => q.eq("workflow", input.workflow).eq("resumeFrom.step", input.step))
      const ready: FlowRow[] = []
      for await (const candidate of queue) {
        if (!input.startedBy.has(candidate.startedBy)) continue
        if (candidate.notBefore !== undefined && candidate.notBefore > this.now) continue
        ready.push(candidate)
        if (ready.length >= input.upTo) break
      }
      return ready
    })
  }

  *headOf(input: { readonly workflow: string; readonly place: string; readonly startedBy?: ReadonlySet<string> }) {
    const heads = yield* this.headsOf({ ...input, upTo: 1 })
    return Option.fromNullishOr(heads[0])
  }

  *headsOf(input: { readonly workflow: string; readonly place: string; readonly upTo: number; readonly retriesReleased?: boolean; readonly startedBy?: ReadonlySet<string> }) {
    return yield* Effect.promise(async () => {
      const startedBy = input.startedBy
      if (startedBy?.size === 0) return []
      const readyQueue = this.ctx.db.query("flows").withIndex("by_workflow_place_retry", (q) => q.eq("workflow", input.workflow)
        .eq("place", input.place).eq("notBefore", undefined))
      // Restrict the query before taking a page so retired arrivals cannot hide current ones.
      const current = (queue: typeof readyQueue) => startedBy === undefined ? queue
        : queue.filter((q) => q.or(...Array.from(startedBy, (event) => q.eq(q.field("startedBy"), event))))
      const ready = await current(readyQueue).take(input.upTo)
      if (input.retriesReleased) return ready
      // Retry time and queue order are independent. Merge a small backlog directly.
      const due = await current(this.ctx.db.query("flows").withIndex("by_workflow_place_retry", (q) => q.eq("workflow", input.workflow)
        .eq("place", input.place).gt("notBefore", undefined).lte("notBefore", this.now))).take(MACHINE_BATCH + 1)
      if (!due.length) return ready
      if (due.length <= MACHINE_BATCH) {
        return ready.concat(due).sort((a, b) => a.enteredAt - b.enteredAt || a._creationTime - b._creationTime).slice(0, input.upTo)
      }
      // A large due queue normally has a complete, immediately usable prefix.
      const prefix = await current(this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) =>
        q.eq("workflow", input.workflow).eq("place", input.place))).take(input.upTo + MACHINE_BATCH)
      const eligible = prefix.filter((flow) => flow.notBefore === undefined || flow.notBefore <= this.now)
      if (eligible.length >= input.upTo || prefix.length < input.upTo + MACHINE_BATCH) return eligible.slice(0, input.upTo)
      // A long mix of future and due rows can hide the true oldest task. Reindex
      // in durable pages before choosing across steps, even on managed-only hosts.
      if (!this.pendingRetryOrder) await this.ctx.scheduler.runAfter(0, internal.worker.releaseRetries, { workflow: input.workflow })
      this.pendingRetryOrder = true
      return []
    })
  }

  *firstAt(input: { readonly workflow: string; readonly place: string }) {
    return Option.fromNullishOr(
      yield* Effect.promise(() =>
        this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place)).first(),
      ),
    )
  }

  *queueTailTime(input: { readonly workflow: string; readonly place: string }) {
    const last = yield* Effect.promise(() =>
      this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place)).order("desc").first(),
    )
    return last === null ? this.now : Math.max(this.now, last.enteredAt + 1)
  }

  *isWaitingStartedBy(input: { readonly workflow: string; readonly place: string; readonly startedBy: string }) {
    return yield* Effect.promise(async () => {
      const queue = this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place))
      for await (const flow of queue) if (flow.startedBy === input.startedBy) return true
      return false
    })
  }

  *flowsAt(input: { readonly workflow: string; readonly place: string }) {
    return yield* Effect.promise(() =>
      this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place)).collect(),
    )
  }

  *flowsOfTaskStartedBy(input: { readonly task: Id<"tasks">; readonly startedBy: string }) {
    return yield* Effect.promise(() =>
      this.ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", input.task).eq("startedBy", input.startedBy)).collect(),
    )
  }

  *flowsOfTask(task: Id<"tasks">) {
    return yield* Effect.promise(() => this.ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task)).collect())
  }

  *flowsOfWorkflow(workflow: string) {
    return yield* Effect.promise(() =>
      this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow)).collect(),
    )
  }

  *workerBusy(input: { readonly workflow: string; readonly worker: string }) {
    const row = yield* Effect.promise(() => this.ctx.db.query("stepRuns")
      .withIndex("by_workflow_worker_status", (q) => q.eq("workflow", input.workflow).eq("worker", input.worker).eq("status", "running"))
      .first())
    return row !== null
  }

  *runningInBudget(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }) {
    return yield* Effect.promise(() => this.ctx.db.query("stepRuns")
      .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", input.workflow).eq("budget", input.budget).eq("status", "running"))
      .take(input.upTo))
  }

  *countRunning(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }) {
    const running = yield* Effect.promise(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", input.workflow).eq("budget", input.budget).eq("status", "running"))
        .take(input.upTo),
    )
    return running.length
  }

  *insertStepRun(input: {
    readonly flow: FlowRow
    readonly step: string
    readonly version: string
    readonly budget: BudgetName
    readonly worker: Option.Option<string>
    readonly leaseMs: Option.Option<number>
    }) {
    const earlier = yield* Effect.promise(() => this.ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", input.flow.task)).collect())
    const id = yield* Effect.promise(() =>
      this.ctx.db.insert("stepRuns", {
        workflow: input.flow.workflow,
        task: input.flow.task,
        flow: input.flow._id,
        step: input.step,
        budget: input.budget,
        status: "running",
        startedAt: this.now,
        takenFrom: { place: input.flow.resumeFrom?.place ?? input.flow.place, enteredAt: input.flow.enteredAt },
        version: input.version,
        call: earlier.filter((run) => run.step === input.step).length + 1,
        spend: noSpend,
        used: nothingUsed,
        files: [],
        transcripts: [],
        ...(Option.isSome(input.worker) ? { worker: input.worker.value } : {}),
      }),
    )
    if (Option.isSome(input.leaseMs)) {
      const expiresAt = this.now + input.leaseMs.value
      yield* Effect.promise(() => this.ctx.db.insert("leases", { run: id, expiresAt, heartbeatAt: this.now }))
    }
    return yield* this.reload(id, "step run")
  }

  *getStepRun(id: Id<"stepRuns">) {
    return Option.fromNullishOr(yield* Effect.promise(() => this.ctx.db.get(id)))
  }

  *runningStepRunOf(flow: Id<"flows">) {
    const run = yield* Effect.promise(() =>
      this.ctx.db.query("stepRuns").withIndex("by_flow_status", (q) => q.eq("flow", flow).eq("status", "running")).unique(),
    )
    return Option.fromNullishOr(run)
  }

  *recordSkippedOthers(input: { readonly run: Id<"stepRuns">; readonly skipped: ReadonlyArray<SkippedOther> }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.run, { skippedOthers: [...input.skipped] }))
  }

  *finishStepRun(input: {
    readonly run: Id<"stepRuns">
    readonly status: "ended" | "failed"
    readonly endState: Option.Option<string>
    readonly error: Option.Option<string>
    readonly measurements: Option.Option<StepMeasurements>
    readonly note: Option.Option<string>
    readonly outside: Option.Option<OutsideFailure>
    }) {
    yield* Effect.promise(() =>
      this.ctx.db.patch(input.run, {
        status: input.status,
        endedAt: this.now,
        ...(Option.isSome(input.endState) ? { endState: input.endState.value } : {}),
        ...(Option.isSome(input.error) ? { error: errorKept(input.error.value) } : {}),
        ...(Option.isSome(input.note) ? { note: input.note.value } : {}),
        ...(Option.isSome(input.outside) ? { outside: input.outside.value } : {}),
        ...(Option.isSome(input.measurements)
          ? {
              spend: input.measurements.value.spend,
              used: input.measurements.value.used,
              files: input.measurements.value.files,
              transcripts: input.measurements.value.transcripts,
              ...(input.measurements.value.fingerprint !== undefined ? { fingerprint: input.measurements.value.fingerprint } : {}),
              ...(input.measurements.value.agent !== undefined ? { agent: input.measurements.value.agent } : {}),
            }
          : {}),
      }),
    )
    const lease = yield* this.leaseOf(input.run)
    if (lease !== null) yield* Effect.promise(() => this.ctx.db.delete(lease._id))
  }

  private *leaseOf(run: Id<"stepRuns">) {
    return yield* Effect.promise(() => this.ctx.db.query("leases").withIndex("by_run", (q) => q.eq("run", run)).unique())
  }

  *leaseExpiryOf(run: Id<"stepRuns">) {
    const lease = yield* this.leaseOf(run)
    return Option.map(Option.fromNullishOr(lease), (row) => row.expiresAt)
  }

  *extendLease(input: { readonly run: Id<"stepRuns">; readonly leaseMs: number }) {
    const lease = yield* this.leaseOf(input.run)
    if (lease !== null) yield* Effect.promise(() => this.ctx.db.patch(lease._id, { expiresAt: this.now + input.leaseMs, heartbeatAt: this.now }))
  }

  *scheduleLeaseCheck(input: { readonly run: Id<"stepRuns">; readonly at: number }) {
    yield* Effect.promise(() => this.ctx.scheduler.runAt(input.at, internal.worker.expireLease, { run: input.run }))
  }

  *stepRunsOfTask(task: Id<"tasks">) {
    return yield* Effect.promise(() => this.ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task)).collect())
  }

  *insertTaskNote(input: { readonly task: Id<"tasks">; readonly note: string; readonly by?: NoteWriter }) {
    yield* Effect.promise(() => this.ctx.db.insert("taskNotes", { task: input.task, note: input.note, at: this.now, ...(input.by !== undefined ? { by: { ...input.by } } : {}) }))
  }

  *lastFingerprintOf(input: { readonly workflow: string; readonly step: string; readonly settledBy: ReadonlyArray<string> }) {
    const fingerprint = yield* Effect.promise(async () => {
      const runs = this.ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_step_started", (q) => q.eq("workflow", input.workflow).eq("step", input.step))
        .order("desc")
      for await (const run of runs) {
        if (run.status !== "ended" || run.fingerprint === undefined) continue
        const task = await this.ctx.db.get(run.task)
        if (task?.endedAs !== undefined && input.settledBy.includes(task.endedAs)) return run.fingerprint
      }
      return null
    })
    return Option.fromNullishOr(fingerprint)
  }

  *notesOfTask(task: TaskRow) {
    const runs = yield* this.stepRunsOfTask(task._id)
    const left = yield* Effect.promise(() => this.ctx.db.query("taskNotes").withIndex("by_task", (q) => q.eq("task", task._id)).collect())
    return notesOf({ task, runs, left })
  }

  *deleteWorkflow(workflow: WorkflowRow) {
    if (workflow.pruning !== undefined) yield* Effect.promise(() => this.ctx.scheduler.cancel(workflow.pruning!))
    const name = workflow.name
    const runs = yield* Effect.promise(() => this.ctx.db.query("stepRuns").withIndex("by_workflow_budget_status", (q) => q.eq("workflow", name)).collect())
    const flows = yield* Effect.promise(() => this.ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", name)).collect())
    const tasks = yield* Effect.promise(() => this.ctx.db.query("tasks").withIndex("by_workflow", (q) => q.eq("workflow", name)).collect())
    for (const run of runs) {
      const lease = yield* this.leaseOf(run._id)
      if (lease !== null) yield* Effect.promise(() => this.ctx.db.delete(lease._id))
    }
    for (const flow of flows) yield* this.clearSubWorkflowTasks(flow._id)
    for (const task of tasks) {
      for (const note of yield* Effect.promise(() => this.ctx.db.query("taskNotes").withIndex("by_task", (q) => q.eq("task", task._id)).collect())) {
        yield* Effect.promise(() => this.ctx.db.delete(note._id))
      }
    }
    const imports = yield* Effect.promise(() => this.ctx.db.query("taskImports").withIndex("by_key", (q) => q.eq("workflow", name)).collect())
    const sources = yield* Effect.promise(() => this.ctx.db.query("importSources").withIndex("by_source", (q) => q.eq("workflow", name)).collect())
    const skipped = yield* Effect.promise(() => this.ctx.db.query("skippedTimerTurns").withIndex("by_workflow_event", (q) => q.eq("workflow", name)).collect())
    for (const row of [...runs, ...flows, ...tasks, ...skipped, ...imports, ...sources]) yield* Effect.promise(() => this.ctx.db.delete(row._id))
    yield* Effect.promise(() => this.ctx.db.delete(workflow._id))
  }
}
