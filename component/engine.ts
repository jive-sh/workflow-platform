import { compareValues, convexToJson, type Value } from "convex/values"
import { Effect, Option } from "effect"
import { MACHINE_BATCH } from "../src/compute/machine"
import type { Reservation, Capacity } from "../src/compute/bindings"
import {
  budgetOfStepKind,
  type Budgets,
  createsTasks,
  computeResourcesOf,
  everySubWorkflowTaskEnded,
  endStateOfPlace,
  entryStepOfEvent,
  type GraphLine,
  type GraphStep,
  inputPlacesOf,
  inputQueuesOf,
  lineFrom,
  lineOutOfStep,
  type LineStart,
  manualEntryQueue,
  type NoteWriter,
  type OutsideFailure,
  placeAtEndOf,
  placeAtStartOf,
  problemsOf,
  stepOfPlace,
  type SkippedOther,
  type StepMeasurements,
  type TaskFile,
  type TaskNote,
  type WorkflowGraph,
} from "../src/graph"
import type { Id } from "./_generated/dataModel"
import {
  type EngineError,
  InvalidGraph,
  InvalidTaskFields,
  StepNotFound,
  StepRunNotRunning,
  TaskInProgress,
  TaskMoveRefused,
  TaskNotFound,
  UnknownEndState,
  UnknownEvent,
  WorkflowNotRegistered,
} from "./errors"
import { type FlowRow, type TaskRow, type WorkflowRow, WorkflowStore } from "./store"
import type { ParentRef, WorkforceHooks, WorkflowPackage } from "../src/graph"
import { admissionPlaces, arrivalEventsOf, inProgressTasks, runLimitsOf } from "./admission"

/**
 * The workflow engine: every decision about where a task goes next. Code and agent steps are run by workers, which
 * take a task through `take` and report through `complete` or `fail`; sub-workflow steps run here, inside Convex.
 */

type Run<A> = Effect.fn.Return<A, EngineError, WorkflowStore>

const stepPlace = (step: string) => `step:${step}`

const workflowNamed = function* (name: string): Run<WorkflowRow> {
  const store = yield* WorkflowStore
  const maybeWorkflow = yield* store.getWorkflow(name)
  if (Option.isNone(maybeWorkflow)) return yield* Effect.fail(new WorkflowNotRegistered({ workflow: name }))
  return maybeWorkflow.value
}

const stepNamed = function* (input: { readonly workflow: WorkflowRow; readonly step: string }): Run<GraphStep> {
  const step = input.workflow.graph.steps.find((candidate) => candidate.id === input.step)
  if (step === undefined) return yield* Effect.fail(new StepNotFound({ workflow: input.workflow.name, step: input.step }))
  return step
}

const taskWithId = function* (id: Id<"tasks">): Run<TaskRow> {
  const store = yield* WorkflowStore
  const maybeTask = yield* store.getTask(id)
  if (Option.isNone(maybeTask)) return yield* Effect.fail(new TaskNotFound({ task: id }))
  return maybeTask.value
}

const flowWithId = function* (id: Id<"flows">): Run<FlowRow> {
  const store = yield* WorkflowStore
  const maybeFlow = yield* store.getFlow(id)
  if (Option.isNone(maybeFlow)) return yield* Effect.die(new Error(`flow ${id} is referenced but missing`))
  return maybeFlow.value
}

const lineOutOf = function* (input: { readonly workflow: WorkflowRow; readonly start: LineStart }): Run<GraphLine> {
  const maybeLine = lineFrom(input.workflow.graph, input.start)
  if (Option.isNone(maybeLine)) {
    return yield* Effect.fail(new InvalidGraph({ workflow: input.workflow.name, problems: [`no line leaves ${JSON.stringify(input.start)}`] }))
  }
  return maybeLine.value
}

/** How deep a step looks past tasks its workflow's in-progress limit holds back for the first it may start. */
const ADMISSION_DEPTH = 50

interface Admission {
  readonly places: ReturnType<typeof admissionPlaces>
  /** Only the machine planner reserves room, in memory for one claim. A worker still takes its own lease. */
  hasRoomFor(input: { readonly task: Id<"tasks">; readonly reserve?: boolean }): Run<boolean>
}

/**
 * Which flows waiting in front of a step may go in, by the workflow's in-progress limit (`inProgress` in `graph.ts`): a
 * flow on a line an event started may start its task only while fewer than `limit` tasks (of its `per` value) are past
 * such a line and not ended. Any other flow's task is in progress already. Absent a limit, every flow may.
 */
const admissionOf = function* (workflow: WorkflowRow): Run<Option.Option<Admission>> {
  const store = yield* WorkflowStore
  const { limit, per } = runLimitsOf(workflow)
  if (limit === null && per === null) return Option.none()
  const places = admissionPlaces(workflow.graph)
  const flows: FlowRow[] = []
  for (const place of places.progressPlaces) flows.push(...(yield* store.flowsAt({ workflow: workflow.name, place })))
  const active = inProgressTasks(places, flows)
  const keyOf = function* (task: Id<"tasks">, field: string): Run<string> {
    const row = yield* taskWithId(task)
    // No serialized Convex value is empty, including null and the empty string.
    if (row.fields === null || !Object.hasOwn(row.fields, field)) return ""
    return JSON.stringify(convexToJson(row.fields[field]))
  }
  const counts = new Map<string, number>()
  if (per !== null) for (const task of active) {
    const key = yield* keyOf(task, per.field)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return Option.some<Admission>({
    places,
    *hasRoomFor({ task, reserve }): Run<boolean> {
      if (limit !== null && active.size >= limit) return false
      if (per !== null) {
        const key = yield* keyOf(task, per.field)
        const count = counts.get(key) ?? 0
        if (count >= per.limit) return false
        if (reserve) counts.set(key, count + 1)
      }
      if (reserve) active.add(task)
      return true
    },
  })
}

/**
 * The head of the queue in front of a step: the task that has waited longest across every line into it, among those
 * its workflow's in-progress limit lets start.
 */
const headInFrontOf = function* (input: { readonly workflow: WorkflowRow; readonly step: string }): Run<Option.Option<FlowRow>> {
  const store = yield* WorkflowStore
  const maybeAdmits = yield* admissionOf(input.workflow)
  const manual = manualEntryQueue(input.step)
  // Only current arrivals can finish their tasks in afterArriving. Declared lines can also carry change flows.
  const startedBy = Option.isSome(maybeAdmits) ? maybeAdmits.value.places.arrivalEvents : arrivalEventsOf(input.workflow.graph)
  const interrupted = yield* store.interruptedAt({ workflow: input.workflow.name, step: input.step, upTo: 1, startedBy })
  let maybeOldest = Option.fromNullishOr(interrupted[0])
  for (const place of inputPlacesOf(input.workflow.graph, input.step)) {
    let maybeHead: Option.Option<FlowRow> = Option.none()
    if (place === manual.place) {
      maybeHead = yield* store.headOf({ workflow: input.workflow.name, place, startedBy })
    } else if (Option.isNone(maybeAdmits) || !maybeAdmits.value.places.arrivalPlaces.has(place)) maybeHead = yield* store.headOf({ workflow: input.workflow.name, place })
    else {
      for (const candidate of yield* store.headsOf({ workflow: input.workflow.name, place, upTo: ADMISSION_DEPTH })) {
        if (!(yield* maybeAdmits.value.hasRoomFor({ task: candidate.task }))) continue
        maybeHead = Option.some(candidate)
        break
      }
    }
    if (Option.isNone(maybeHead)) continue
    const head = maybeHead.value
    if (
      Option.isNone(maybeOldest) ||
      head.enteredAt < maybeOldest.value.enteredAt ||
      (head.enteredAt === maybeOldest.value.enteredAt && head._creationTime < maybeOldest.value._creationTime)
    ) {
      maybeOldest = maybeHead
    }
  }
  return maybeOldest
}

const startFlow = function* (input: { readonly workflow: WorkflowRow; readonly task: TaskRow; readonly event: string }): Run<void> {
  const store = yield* WorkflowStore
  const line = yield* lineOutOf({ workflow: input.workflow, start: { event: input.event } })
  const flow = yield* store.insertFlow({ workflow: input.workflow.name, task: input.task._id, startedBy: input.event, place: placeAtEndOf(line) })
  yield* afterArriving({ workflow: input.workflow, flow })
}

/**
 * A flow that reached an end state no step consumes has ended. When it is the flow that brought its task in and the
 * task belongs to a parent's sub-workflow step, the parent hears of it.
 */
const afterArriving = function* (input: { readonly workflow: WorkflowRow; readonly flow: FlowRow }): Run<void> {
  const store = yield* WorkflowStore
  const maybeEndState = endStateOfPlace(input.flow.place)
  if (Option.isNone(maybeEndState)) return
  const endState = maybeEndState.value
  if (Option.isSome(lineFrom(input.workflow.graph, { end: endState }))) return
  const startedBy = input.workflow.graph.events.find((event) => event.id === input.flow.startedBy)
  if (startedBy === undefined || !createsTasks(startedBy)) return
  yield* store.markTaskEnded({ task: input.flow.task, endState })
  const task = yield* taskWithId(input.flow.task)
  if (task.parent === undefined) return
  const hooks = yield* workforceHooksOf(input.workflow)
  yield* store.scheduleHook({
    hook: hooks.subWorkflowTaskEnded,
    args: { parent: task.parent, task: task._id, workflow: input.workflow.name, endState, fields: task.fields },
  })
}

/** The workforce mutations that carry tasks between workflows; a workflow gets them when a workforce registers it. */
const workforceHooksOf = function* (workflow: WorkflowRow): Run<WorkforceHooks> {
  if (workflow.hooks === undefined) {
    return yield* Effect.fail(new InvalidGraph({ workflow: workflow.name, problems: ["it has sub-workflow tasks but was not registered by a workforce"] }))
  }
  return workflow.hooks
}

/**
 * A task this workflow's sub-workflow step created in another workflow has ended there (the workforce relays it). Its
 * fields are collected when the step asks for them; once every such task of the step has ended, the step ends.
 */
export const subWorkflowTaskEnded = function* (input: {
  readonly flow: Id<"flows">
  readonly entryIndex: number
  readonly endState: string
  readonly fields: unknown
  /** The sub-workflow task that ended, and its workflow. */
  readonly task: string
  readonly workflow: string
}): Run<void> {
  const store = yield* WorkflowStore
  const maybeParentFlow = yield* store.getFlow(input.flow)
  // A child re-opened after its parent's step took its end, such as one requeued after it matched, is no longer that
  // step's: its parent has moved on (a send-back requeues the parent instead), so its end is kept on the parent as a note.
  const entry = Option.isNone(maybeParentFlow) ? undefined : (yield* store.subWorkflowTasksOf(maybeParentFlow.value._id)).find((row) => row.entryIndex === input.entryIndex)
  if (Option.isNone(maybeParentFlow) || entry === undefined || entry.task !== input.task) {
    const parentTask = Option.isNone(maybeParentFlow) ? Option.none() : yield* store.getTask(maybeParentFlow.value.task)
    if (Option.isSome(parentTask)) {
      yield* store.insertTaskNote({ task: parentTask.value._id, note: `${input.workflow} task ${input.task} ended again, "${input.endState}", after this task had moved on` })
    }
    return
  }
  const parentFlow = maybeParentFlow.value
  const parentWorkflow = yield* workflowNamed(parentFlow.workflow)
  const maybeStep = stepOfPlace(parentFlow.place)
  if (Option.isNone(maybeStep)) return yield* Effect.die(new Error(`flow ${parentFlow._id} waits on sub-workflow tasks but is at ${parentFlow.place}`))
  const step = yield* stepNamed({ workflow: parentWorkflow, step: maybeStep.value })
  const subWorkflow = step.workflow
  if (subWorkflow === undefined) return yield* Effect.die(new Error(`step ${step.id} has sub-workflow tasks but no sub-workflow`))
  yield* store.markSubWorkflowTaskEnded({ flow: parentFlow._id, entryIndex: input.entryIndex, endState: input.endState })

  if (subWorkflow.collect !== undefined && subWorkflow.collect.endState === input.endState) {
    const parentTask = yield* taskWithId(parentFlow.task)
    const into = subWorkflow.collect.into
    const collected: ReadonlyArray<unknown> = Array.isArray(parentTask.fields[into]) ? parentTask.fields[into] : []
    yield* changeTask({
      workflow: parentWorkflow,
      task: parentTask,
      fields: { ...parentTask.fields, [into]: [...collected, input.fields] },
      files: parentTask.files,
    })
  }

  const subWorkflowTasks = yield* store.subWorkflowTasksOf(parentFlow._id)
  if (subWorkflowTasks.some((subWorkflowTask) => subWorkflowTask.endedAs === undefined)) return
  // Entries are started in batches (`fanOut`): the step ends only once every one has been started and has ended.
  const expected = entriesOf({ step, task: yield* taskWithId(parentFlow.task) })?.length ?? subWorkflowTasks.length
  if (subWorkflowTasks.length < expected) return
  // The child's fields its parent asked for come back onto the parent as the step ends, starting its change events.
  const returned = subWorkflow.returns ?? []
  if (subWorkflow.each === undefined && returned.length > 0 && typeof input.fields === "object" && input.fields !== null) {
    const childFields = input.fields as Record<string, unknown>
    const parentTask = yield* taskWithId(parentFlow.task)
    const fields = { ...parentTask.fields, ...Object.fromEntries(returned.filter((field) => field in childFields).map((field) => [field, childFields[field]])) }
    yield* changeTask({ workflow: parentWorkflow, task: parentTask, fields, files: parentTask.files })
  }
  const endState = subWorkflow.each !== undefined ? everySubWorkflowTaskEnded : input.endState
  yield* leaveStep({ workflow: parentWorkflow, flow: parentFlow, step, endState, measurements: Option.none(), note: Option.none() })
  yield* advance(parentWorkflow.name)
}

/** The workforce created the sub-workflow task for one entry; recorded so the parent can show its sub-workflow tasks. */
export const recordSubWorkflowTask = function* (input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly task: string }): Run<void> {
  const store = yield* WorkflowStore
  yield* store.setSubWorkflowTask(input)
}

const leaveStep = function* (input: {
  readonly workflow: WorkflowRow
  readonly flow: FlowRow
  readonly step: GraphStep
  readonly endState: string
  readonly measurements: Option.Option<StepMeasurements>
  /** What the step said about the task, kept on its run. */
  readonly note: Option.Option<string>
}): Run<void> {
  const store = yield* WorkflowStore
  if (!input.step.endStates.includes(input.endState)) {
    return yield* Effect.fail(new UnknownEndState({ workflow: input.workflow.name, step: input.step.id, endState: input.endState }))
  }
  const maybeRun = yield* store.runningStepRunOf(input.flow._id)
  // A limited line the flow has travelled as often as it may sends it out through the limit's giveUp instead.
  const maybeRoute = lineOutOfStep({ graph: input.workflow.graph, step: input.step.id, endState: input.endState, travelled: input.flow.travelled ?? [] })
  if (Option.isNone(maybeRoute)) {
    return yield* Effect.fail(new InvalidGraph({ workflow: input.workflow.name, problems: [`no line leaves end state ${input.endState} of step ${input.step.id}, or its limit's giveUp`] }))
  }
  const route = maybeRoute.value
  if (Option.isSome(route.limitReached)) {
    yield* store.insertTaskNote({
      task: input.flow.task,
      note: `${input.step.id} ended "${input.endState}" after the line out of it was travelled ${route.limitReached.value.limit?.times} times, its limit, so it left through "${route.endState}"`,
    })
  }
  if (Option.isSome(maybeRun)) {
    yield* store.finishStepRun({
      run: maybeRun.value._id,
      status: "ended",
      endState: Option.some(route.endState),
      error: Option.none(),
      measurements: input.measurements,
      note: input.note,
      outside: Option.none(),
    })
  }
  if (input.step.workflow !== undefined) yield* store.clearSubWorkflowTasks(input.flow._id)
  const moved = yield* store.moveFlow({ flow: input.flow._id, place: placeAtEndOf(route.line), enteredAt: store.now, travelled: route.travelled })
  yield* afterArriving({ workflow: input.workflow, flow: moved })
}

/**
 * Writes a task's fields and files, then starts a flow from every change event watching a field that changed. A change
 * event already waiting on its first line for this task is not started twice: that flow will see the latest fields. A
 * change event that resumes an end state moves the task's flows waiting there onto its line instead, and starts none
 * when no flow waits there.
 */
const changeTask = function* (input: { readonly workflow: WorkflowRow; readonly task: TaskRow; readonly fields: Record<string, unknown>; readonly files: ReadonlyArray<TaskFile> }): Run<void> {
  const store = yield* WorkflowStore
  const changed = new Set(
    [...new Set([...Object.keys(input.task.fields), ...Object.keys(input.fields)])].filter(
      (field) => compareValues(input.task.fields[field], input.fields[field] as Value | undefined) !== 0,
    ),
  )
  yield* store.setTaskData({ task: input.task._id, fields: input.fields, files: input.files })
  const task: TaskRow = { ...input.task, fields: input.fields, files: [...input.files] }
  for (const event of input.workflow.graph.events) {
    if (event.kind !== "change" || !changed.has(event.field)) continue
    if (event.resumes !== undefined) {
      const waiting = (yield* store.flowsOfTask(task._id)).filter((flow) => flow.place === `end:${event.resumes}`)
      if (waiting.length === 0) continue
      const line = yield* lineOutOf({ workflow: input.workflow, start: { event: event.id } })
      yield* store.markTaskResumed(task._id)
      for (const flow of waiting) {
        // A resumed flow starts its limited lines' counts over: what it waited for has changed.
        const moved = yield* store.moveFlow({ flow: flow._id, place: placeAtEndOf(line), enteredAt: store.now, travelled: [] })
        yield* afterArriving({ workflow: input.workflow, flow: moved })
      }
      continue
    }
    const flows = yield* store.flowsOfTaskStartedBy({ task: task._id, startedBy: event.id })
    if (flows.some((flow) => flow.place.startsWith("line:"))) continue
    yield* startFlow({ workflow: input.workflow, task, event: event.id })
  }
}

/** Moves every task waiting in front of a sub-workflow step into it, creating its sub-workflow tasks. */
export const advance = function* (workflowName: string): Run<void> {
  const workflow = yield* workflowNamed(workflowName)
  if (workflow.paused === true) return
  for (const step of workflow.graph.steps) {
    if (step.workflow === undefined) continue
    while (true) {
      const maybeHead = yield* headInFrontOf({ workflow, step: step.id })
      if (Option.isNone(maybeHead)) break
      yield* enterSubWorkflowStep({ workflow, step, flow: maybeHead.value })
    }
  }
}

const enterSubWorkflowStep = function* (input: { readonly workflow: WorkflowRow; readonly step: GraphStep; readonly flow: FlowRow }): Run<void> {
  const store = yield* WorkflowStore
  const subWorkflow = input.step.workflow
  if (subWorkflow === undefined) return
  yield* store.insertStepRun({ flow: input.flow, step: input.step.id, version: input.workflow.version, budget: "none", worker: Option.none(), leaseMs: Option.none() })
  const flow = yield* store.moveFlow({ flow: input.flow._id, place: stepPlace(input.step.id), enteredAt: store.now })
  const task = yield* taskWithId(flow.task)

  const entries = entriesOf({ step: input.step, task })
  if (entries === null) {
    return yield* Effect.fail(new InvalidTaskFields({ task: task._id, problem: `field ${subWorkflow.each} is not a list` }))
  }
  if (entries.length === 0) {
    return yield* leaveStep({ workflow: input.workflow, flow, step: input.step, endState: everySubWorkflowTaskEnded, measurements: Option.none(), note: Option.none() })
  }
  yield* fanOut({ workflow: input.workflow, step: input.step, flow, task, entries, from: 0 })
}

/**
 * How many sub-workflow tasks one transaction starts: a parent listing every function of a game (2,779 on 2026-11-29)
 * would pass Convex's one-second limit writing them all in one.
 */
export const SUB_WORKFLOW_ENTRIES_PER_TRANSACTION = 25

/** The entries a sub-workflow step starts tasks for: each item of its list field, or the task itself. Pure. */
const entriesOf = (input: { readonly step: GraphStep; readonly task: TaskRow }): ReadonlyArray<{ readonly fields: unknown; readonly files: ReadonlyArray<TaskFile> }> | null => {
  const each = input.step.workflow?.each
  if (each === undefined) return [{ fields: input.task.fields, files: input.task.files }]
  const list: unknown = input.task.fields[each]
  return Array.isArray(list) ? list.map((entry: unknown) => ({ fields: entry, files: [] })) : null
}

/**
 * Records and starts the sub-workflow tasks of entries `from` to `from + SUB_WORKFLOW_ENTRIES_PER_TRANSACTION`, each
 * batch scheduling the workforce's hook for exactly its own entries, so an entry's record exists before its task is
 * reported, and the next batch as a mutation of its own. An entry already recorded is skipped, so a batch run twice
 * starts nothing twice.
 */
const fanOut = function* (input: {
  readonly workflow: WorkflowRow
  readonly step: GraphStep
  readonly flow: FlowRow
  readonly task: TaskRow
  readonly entries: ReadonlyArray<{ readonly fields: unknown; readonly files: ReadonlyArray<TaskFile> }>
  readonly from: number
}): Run<void> {
  const store = yield* WorkflowStore
  const subWorkflow = input.step.workflow
  if (subWorkflow === undefined) return
  const hooks = yield* workforceHooksOf(input.workflow)
  const recorded = new Set((yield* store.subWorkflowTasksOf(input.flow._id)).map((row) => row.entryIndex))
  const until = Math.min(input.entries.length, input.from + SUB_WORKFLOW_ENTRIES_PER_TRANSACTION)
  const batch: Array<{ entryIndex: number; fields: unknown; files: Array<TaskFile> }> = []
  for (let entryIndex = input.from; entryIndex < until; entryIndex++) {
    if (recorded.has(entryIndex)) continue
    yield* store.insertSubWorkflowTask({ flow: input.flow._id, entryIndex, workflow: subWorkflow.name })
    batch.push({ entryIndex, fields: input.entries[entryIndex]!.fields, files: [...input.entries[entryIndex]!.files] })
  }
  if (batch.length > 0) {
    yield* store.scheduleHook({
      hook: hooks.startSubWorkflowTasks,
      args: { parent: { workflow: input.workflow.name, step: input.step.id, task: input.task._id, flow: input.flow._id }, workflow: subWorkflow.name, entries: batch },
    })
  }
  if (until < input.entries.length) yield* store.scheduleSubWorkflowEntries({ flow: input.flow._id, from: until })
}

/** The next batch of a sub-workflow step's entries (`fanOut`), unless the flow has left the step since. */
export const continueSubWorkflowEntries = function* (input: { readonly flow: Id<"flows">; readonly from: number }): Run<void> {
  const store = yield* WorkflowStore
  const maybeFlow = yield* store.getFlow(input.flow)
  if (Option.isNone(maybeFlow)) return
  const flow = maybeFlow.value
  const maybeStep = stepOfPlace(flow.place)
  if (Option.isNone(maybeStep)) return
  const workflow = yield* workflowNamed(flow.workflow)
  const step = yield* stepNamed({ workflow, step: maybeStep.value })
  if (step.workflow === undefined) return
  const task = yield* taskWithId(flow.task)
  const entries = entriesOf({ step, task })
  if (entries === null) return
  yield* fanOut({ workflow, step, flow, task, entries, from: input.from })
}

/** What one sweep of a workflow's sub-workflow steps sent again. */
export interface SubWorkflowSweep {
  /** Entries whose workforce hook was scheduled but never made their task, scheduled again. */
  readonly restarted: number
  /** Flows whose next batch of entries was never recorded, their fan-out continued from the first missing entry. */
  readonly continued: number
}

/**
 * THE SWEEPER of sub-workflow steps. A scheduled mutation over its time limit is not retried, so a workforce hook that
 * timed out never makes its entries' tasks, and a lost next batch never records the entries after it: the parent waits
 * in the step for ever (354 of 2,779 children lost on a bench under load, 2026-11-30). For every flow that has waited in
 * a sub-workflow step at least `olderThanMs`, this schedules the hook again for each recorded entry with no task that
 * old, and continues the fan-out where no entry was recorded for that long. Nothing is made twice: the workforce makes
 * an entry's task only while its record still has none, in the same transaction that records it, so a hook scheduled
 * again while the first is still queued makes nothing the second time. At most `upTo` entries per sweep.
 */
export const sweepSubWorkflowSteps = function* (input: { readonly workflow: string; readonly olderThanMs: number; readonly upTo: number }): Run<SubWorkflowSweep> {
  const store = yield* WorkflowStore
  const workflow = yield* workflowNamed(input.workflow)
  const before = store.now - input.olderThanMs
  let restarted = 0
  let continued = 0
  for (const step of workflow.graph.steps) {
    const subWorkflow = step.workflow
    if (subWorkflow === undefined) continue
    for (const flow of yield* store.flowsAt({ workflow: workflow.name, place: stepPlace(step.id) })) {
      if (restarted >= input.upTo) return { restarted, continued }
      if (flow.enteredAt > before) continue
      const task = yield* taskWithId(flow.task)
      const entries = entriesOf({ step, task })
      if (entries === null) continue
      const rows = yield* store.subWorkflowTasksOf(flow._id)
      const stuck = rows.filter((row) => row.task === undefined && row._creationTime <= before).slice(0, input.upTo - restarted)
      const hooks = yield* workforceHooksOf(workflow)
      for (let from = 0; from < stuck.length; from += SUB_WORKFLOW_ENTRIES_PER_TRANSACTION) {
        const batch = stuck.slice(from, from + SUB_WORKFLOW_ENTRIES_PER_TRANSACTION).flatMap((row) => {
          const entry = entries[row.entryIndex]
          return entry === undefined ? [] : [{ entryIndex: row.entryIndex, fields: entry.fields, files: [...entry.files] }]
        })
        if (batch.length === 0) continue
        yield* store.scheduleHook({
          hook: hooks.startSubWorkflowTasks,
          args: { parent: { workflow: workflow.name, step: step.id, task: task._id, flow: flow._id }, workflow: subWorkflow.name, entries: batch },
        })
        restarted += batch.length
      }
      // The fan-out records entries in order, a batch at a time, so the entries after the last recorded one wait on a
      // batch that is either queued (a record made within the window) or lost.
      const recorded = new Set(rows.map((row) => row.entryIndex))
      const firstMissing = entries.findIndex((_, entryIndex) => !recorded.has(entryIndex))
      const newest = rows.reduce((latest, row) => Math.max(latest, row._creationTime), flow.enteredAt)
      if (firstMissing !== -1 && newest <= before) {
        yield* store.scheduleSubWorkflowEntries({ flow: flow._id, from: firstMissing })
        continued += 1
      }
    }
  }
  return { restarted, continued }
}

export const register = function* (input: {
  readonly graph: WorkflowGraph
  readonly paused?: boolean
  readonly hooks: Option.Option<WorkforceHooks>
  readonly package: Option.Option<WorkflowPackage>
}): Run<void> {
  const store = yield* WorkflowStore
  const graph = input.graph
  const problems = problemsOf(graph)
  if (problems.length > 0) return yield* Effect.fail(new InvalidGraph({ workflow: graph.name, problems }))
  const maybeExisting = yield* store.getWorkflow(graph.name)
  const workflow = Option.isSome(maybeExisting)
    ? yield* store.replaceGraph({ workflow: maybeExisting.value, graph, hooks: input.hooks, package: input.package })
    : yield* store.insertWorkflow({ graph, hooks: input.hooks, package: input.package })
  if (input.paused !== undefined) yield* store.setPaused({ workflow, paused: input.paused })
  yield* store.startTimers({ workflow })
  yield* advance(graph.name)
}

export const setBudgets = function* (input: { readonly workflow: string; readonly budgets: Budgets }): Run<void> {
  const store = yield* WorkflowStore
  const workflow = yield* workflowNamed(input.workflow)
  yield* store.setBudgets({ workflow, budgets: input.budgets })
}

export const setRunLimit = function* (input: { readonly workflow: string; readonly limit: number | null }): Run<void> {
  const store = yield* WorkflowStore
  const workflow = yield* workflowNamed(input.workflow)
  yield* store.setRunLimit({ workflow, limit: input.limit })
  yield* advance(input.workflow)
}

type NewTask = {
  readonly fields: unknown
  readonly files: ReadonlyArray<TaskFile>
  /** Set when a sub-workflow step of another workflow made this task. */
  readonly parent: Option.Option<ParentRef>
}

const startTaskAtEvent = function* (input: NewTask & { readonly workflow: WorkflowRow; readonly event: string }): Run<Id<"tasks">> {
  const store = yield* WorkflowStore
  const task = yield* store.insertTask({ workflow: input.workflow.name, fields: input.fields, files: input.files, parent: input.parent, listedAs: Option.none() })
  yield* startFlow({ workflow: input.workflow, task, event: input.event })
  yield* advance(input.workflow.name)
  return task._id
}

export const createTask = function* (input: NewTask & {
  readonly workflow: string
  readonly event: Option.Option<string>
}): Run<Id<"tasks">> {
  const workflow = yield* workflowNamed(input.workflow)
  const maybeEventId = input.event
  const event = Option.isSome(maybeEventId)
    ? workflow.graph.events.find((candidate) => candidate.id === maybeEventId.value && createsTasks(candidate))
    : workflow.graph.events.find((candidate) => candidate.kind === "task")
  if (event === undefined || event.kind === "list") {
    return yield* Effect.fail(new UnknownEvent({ workflow: input.workflow, event: Option.getOrElse(input.event, () => "task") }))
  }
  return yield* startTaskAtEvent({ ...input, workflow, event: event.id })
}

export const timerFired = function* (input: { readonly workflow: string; readonly event: string; readonly generation?: number | undefined }): Run<void> {
  const store = yield* WorkflowStore
  // A tick of a workflow since removed, or of a registration since replaced, ends its line of ticks here.
  const maybeWorkflow = yield* store.getWorkflow(input.workflow)
  if (Option.isNone(maybeWorkflow) || maybeWorkflow.value.timerGeneration !== input.generation) return
  const workflow = maybeWorkflow.value
  const event = workflow.graph.events.find((candidate) => candidate.id === input.event)
  if (event === undefined || event.kind !== "timer") return
  // The next tick and this turn in two mutations: a turn over its time limit was rolled back with the next tick in it,
  // and the timer never fired again (2026-11-29, every 15-minute timer of the live system after a backend restart).
  yield* store.rescheduleTimer({ workflow, event: event.id, everyMs: event.everyMs })
  yield* store.scheduleTimerTurn({ workflow, event: event.id })
}

type TimerTurn = { readonly workflow: string; readonly event: string; readonly generation?: number | undefined }

/** The workflow and timer event of a turn, unless the workflow was removed or its registration replaced since. */
const currentTimer = function* (input: TimerTurn): Run<Option.Option<{ readonly workflow: WorkflowRow; readonly event: string; readonly fields: unknown }>> {
  const store = yield* WorkflowStore
  const maybeWorkflow = yield* store.getWorkflow(input.workflow)
  if (Option.isNone(maybeWorkflow) || maybeWorkflow.value.timerGeneration !== input.generation) return Option.none()
  const event = maybeWorkflow.value.graph.events.find((candidate) => candidate.id === input.event)
  if (event === undefined || event.kind !== "timer") return Option.none()
  return Option.some({ workflow: maybeWorkflow.value, event: event.id, fields: event.fields })
}

/**
 * Why a timer turn could make no progress now: its workflow is paused, an earlier turn of the same timer still waits to
 * be taken (a turn's task is the same every time, so a second one waiting behind it would only repeat its work), or its
 * first step would have to wait for its workflow budget.
 */
const whyTimerTurnCannotProgress = function* (input: { readonly workflow: WorkflowRow; readonly event: string }): Run<Option.Option<string>> {
  const store = yield* WorkflowStore
  if (input.workflow.paused === true) return Option.some("new work is stopped by the organization")
  const step = entryStepOfEvent(input.workflow.graph, input.event)
  if (step === undefined) return Option.none()
  const line = Option.getOrUndefined(lineFrom(input.workflow.graph, { event: input.event }))
  if (line !== undefined) {
    for (const place of [placeAtEndOf(line), manualEntryQueue(step.id).place]) {
      if (yield* store.isWaitingStartedBy({ workflow: input.workflow.name, place, startedBy: input.event })) {
        return Option.some(`an earlier turn still waits to be taken by ${step.id}`)
      }
    }
  }
  const budget = budgetOfStepKind(step.kind)
  if (budget === "none") return Option.none()
  const limit = input.workflow.budgets[budget]
  const running = limit === 0 ? 0 : yield* store.countRunning({ workflow: input.workflow.name, budget, upTo: limit })
  return running < limit ? Option.none() : Option.some(`${step.id} uses ${running} of its ${budget} budget of ${limit}`)
}

/** Starts a timer's turn task with the event's fields, and clears the event's skipped turns. */
const startTimerTask = function* (input: { readonly workflow: WorkflowRow; readonly event: string; readonly fields: unknown }): Run<void> {
  const store = yield* WorkflowStore
  yield* store.clearSkippedTimerTurns({ workflow: input.workflow.name, event: input.event })
  yield* startTaskAtEvent({ ...input, files: [], parent: Option.none() })
}

/**
 * A timer's turn (`timerFired`), unless its registration was replaced since. A RUN STARTS ONLY WHEN IT CAN MAKE PROGRESS:
 * a turn no step could take now, by the workflow's budgets, starts no task and is kept as skipped, with why. Otherwise
 * a workflow its workforce registered asks the workforce first (`timerTurnDue`), which starts the task through
 * `startTimerTurn` or refuses it through `refuseTimerTurn`. A standalone timer can start when it declares no resources.
 */
export const timerTurn = function* (input: TimerTurn): Run<void> {
  const store = yield* WorkflowStore
  const maybeTimer = yield* currentTimer(input)
  if (Option.isNone(maybeTimer)) return
  const timer = maybeTimer.value
  const blocked = yield* whyTimerTurnCannotProgress(timer)
  if (Option.isSome(blocked)) return yield* store.recordSkippedTimerTurn({ workflow: timer.workflow.name, event: timer.event, reason: blocked.value })
  const due = timer.workflow.hooks?.timerTurnDue
  if (due !== undefined) {
    return yield* store.scheduleHook({ hook: due, args: { workflow: timer.workflow.name, event: timer.event, generation: timer.workflow.timerGeneration } })
  }
  if (Object.keys(timer.workflow.graph.resources ?? {}).length > 0) {
    return yield* store.recordSkippedTimerTurn({
      workflow: input.workflow,
      event: input.event,
      reason: "register the workflow with its organization to check its resource bindings",
    })
  }
  yield* startTimerTask(timer)
}

/** The workforce admitted a timer's turn (`timerTurnDue`): its task starts, unless its registration was replaced since. */
export const startTimerTurn = function* (input: TimerTurn): Run<void> {
  const store = yield* WorkflowStore
  const maybeTimer = yield* currentTimer(input)
  if (Option.isNone(maybeTimer) || maybeTimer.value.workflow.hooks?.timerTurnDue === undefined) return
  const timer = maybeTimer.value
  // The budget may have filled between the turn scheduling the hook and the hook admitting it.
  const blocked = yield* whyTimerTurnCannotProgress(timer)
  if (Option.isSome(blocked)) return yield* store.recordSkippedTimerTurn({ workflow: input.workflow, event: input.event, reason: blocked.value })
  yield* startTimerTask(timer)
}

/** The workforce refused a timer's turn (`timerTurnDue`): it starts no task, and is kept as skipped with `reason`. */
export const refuseTimerTurn = function* (input: TimerTurn & { readonly reason: string }): Run<void> {
  const store = yield* WorkflowStore
  const maybeTimer = yield* currentTimer(input)
  if (Option.isSome(maybeTimer)) yield* store.recordSkippedTimerTurn({ workflow: input.workflow, event: input.event, reason: input.reason })
}

export const setTaskFields = function* (input: { readonly task: Id<"tasks">; readonly fields: Record<string, unknown>; readonly files: Option.Option<ReadonlyArray<TaskFile>> }): Run<void> {
  const task = yield* taskWithId(input.task)
  const workflow = yield* workflowNamed(task.workflow)
  yield* changeTask({ workflow, task, fields: input.fields, files: Option.getOrElse(input.files, () => task.files) })
  yield* advance(workflow.name)
}

/**
 * Sends a task back through one of its workflow's task or request events: the task's flow that ended at an end state
 * moves onto that event's line, with `fields` when given and `note` kept as why. A task still waiting on a line keeps its
 * place and gets the fields and the note. A task in a step now is refused, so no step's run is overtaken.
 */
export const requeue = function* (input: {
  readonly task: Id<"tasks">
  readonly event: string
  readonly fields: Option.Option<Record<string, unknown>>
  readonly note: string
}): Run<void> {
  const store = yield* WorkflowStore
  const task = yield* taskWithId(input.task)
  const workflow = yield* workflowNamed(task.workflow)
  const event = workflow.graph.events.find((candidate) => candidate.id === input.event && createsTasks(candidate))
  if (event === undefined) return yield* Effect.fail(new UnknownEvent({ workflow: workflow.name, event: input.event }))
  const arrivals = (yield* store.flowsOfTask(task._id)).filter((flow) =>
    workflow.graph.events.some((candidate) => candidate.id === flow.startedBy && createsTasks(candidate)),
  )
  const inStep = arrivals.find((flow) => Option.isSome(stepOfPlace(flow.place)))
  if (inStep !== undefined) return yield* Effect.fail(new TaskInProgress({ task: task._id, step: Option.getOrElse(stepOfPlace(inStep.place), () => "") }))
  yield* store.insertTaskNote({ task: task._id, note: input.note })
  if (Option.isSome(input.fields)) yield* changeTask({ workflow, task, fields: input.fields.value, files: task.files })
  yield* sendBack({ workflow, task: task._id, event: event.id, arrivals })
  yield* advance(workflow.name)
}

/**
 * Moves a task's arrival flows that ended at an end state onto `event`'s line, so the task is taken again from there;
 * one still waiting on a line keeps its place. The caller has checked that no flow of it is in a step.
 */
const sendBack = function* (input: { readonly workflow: WorkflowRow; readonly task: Id<"tasks">; readonly event: string; readonly arrivals: ReadonlyArray<FlowRow> }): Run<void> {
  const store = yield* WorkflowStore
  const ended = (yield* store.flowsOfTask(input.task)).filter(
    (flow) => input.arrivals.some((arrival) => arrival._id === flow._id) && Option.isSome(endStateOfPlace(flow.place)),
  )
  if (ended.length === 0) return
  const line = yield* lineOutOf({ workflow: input.workflow, start: { event: input.event } })
  yield* store.markTaskResumed(input.task)
  for (const flow of ended) {
    const moved = yield* store.moveFlow({ flow: flow._id, place: placeAtEndOf(line), enteredAt: store.now, travelled: [] })
    yield* afterArriving({ workflow: input.workflow, flow: moved })
  }
}

/**
 * Redirect only the flow that brought the task in. A field change can start independent work on the same task.
 * An active run returns its step before any write, including on an independent change flow.
 */
export const moveTo = function* (input: { readonly workflow: string; readonly task: Id<"tasks">; readonly step: string }): Run<Option.Option<string>> {
  const store = yield* WorkflowStore
  const workflow = yield* workflowNamed(input.workflow)
  const task = yield* taskWithId(input.task)
  if (task.workflow !== workflow.name) return yield* Effect.fail(new TaskNotFound({ task: input.task }))
  const refuse = (reason: string) => Effect.fail(new TaskMoveRefused({ reason }))
  const flows = yield* store.flowsOfTask(task._id)
  if (flows.some((flow) => flow.workflow !== workflow.name)) return yield* refuse("The task has a flow outside this workflow.")
  for (const flow of flows) {
    const maybeRun = yield* store.runningStepRunOf(flow._id)
    if (Option.isNone(maybeRun)) continue
    const run = maybeRun.value
    if (run.workflow !== workflow.name || run.task !== task._id || !run.step || run.step.trim() !== run.step || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(run.step)) {
      return yield* refuse("The running step cannot be identified safely.")
    }
    return Option.some(run.step)
  }
  const step = yield* stepNamed({ workflow, step: input.step })
  const graph = workflow.graph
  const inputs = graph.lines.filter((line) => "step" in line.to && line.to.step === step.id)
  if (inputs.length === 0) return yield* refuse("The step has no input queue.")
  const line = inputs.length === 1 ? inputs[0] : undefined
  const place = line === undefined ? manualEntryQueue(step.id).place : placeAtStartOf(line)
  if (graph.lines.some((other) => other !== line && placeAtStartOf(other) === place)) {
    return yield* refuse("The destination queue is not unique in the current workflow.")
  }
  for (const flow of flows) {
    if (Option.isSome(stepOfPlace(flow.place))) return yield* refuse("The task is in a step without a running record.")
    if ((yield* store.subWorkflowTasksOf(flow._id)).length > 0) return yield* refuse("The task is waiting for sub-workflow tasks.")
  }
  const arrivalEvents = arrivalEventsOf(graph)
  const arrivals = flows.filter((flow) => arrivalEvents.has(flow.startedBy))
  const arrival = arrivals[0]
  if (arrival === undefined || arrivals.length !== 1) return yield* refuse("The current workflow cannot identify one arrival flow for this task.")
  const terminal = (flow: FlowRow) => Option.exists(endStateOfPlace(flow.place), (end) =>
    graph.endStates.includes(end) && Option.isNone(lineFrom(graph, { end })))
  if (flows.some((flow) => flow !== arrival && !terminal(flow))) return yield* refuse("Another flow of this task still has work pending.")
  if (arrival.place === place || arrival.place === manualEntryQueue(step.id).place) return Option.none()
  if (workflow.paused === true) return yield* refuse("The workflow is paused.")
  if (arrival.notBefore !== undefined && arrival.notBefore > store.now) return yield* refuse("The task is waiting for its retry delay.")
  if (task.endedAs !== undefined && arrival.place !== `end:${task.endedAs}`) return yield* refuse("The recorded task end and arrival flow disagree.")
  if (terminal(arrival) || task.endedAs !== undefined) {
    if (task.parent !== undefined || task.listedAs !== undefined || graph.events.some((event) => event.id === arrival.startedBy && event.kind === "timer")) {
      return yield* refuse("Reopening this task could duplicate a parent, list or timer operation.")
    }
  }
  if (!terminal(arrival) && !inputQueuesOf(graph).some((queue) => queue.place === arrival.place)) {
    return yield* refuse("The task's queue is no longer in the workflow.")
  }

  // An interior queue already counts as in progress. An event queue is admitted later, by take or advance.
  const admission = yield* admissionOf(workflow)
  if (Option.isSome(admission)) {
    const { places, hasRoomFor } = admission.value
    if (places.progressPlaces.has(place) && !places.progressPlaces.has(arrival.place) && !(yield* hasRoomFor({ task: task._id }))) {
      return yield* refuse("The workflow's in-progress limit holds this task.")
    }
  }
  let travelled = arrival.travelled
  if (line?.limit !== undefined && "step" in line.from) {
    const route = lineOutOfStep({ graph, ...line.from, travelled: travelled ?? [] })
    if (Option.isNone(route) || Option.isSome(route.value.limitReached)) return yield* refuse("The task has reached the input line's traversal limit.")
    travelled = route.value.travelled
  }
  // A worker compares all the inputs by time, with the original flow's creation time breaking ties.
  let enteredAt = store.now
  const destinations = inputPlacesOf(graph, step.id)
  for (const inputPlace of destinations) {
    enteredAt = Math.max(enteredAt, yield* store.queueTailTime({ workflow: workflow.name, place: inputPlace }))
  }
  if (task.endedAs !== undefined) yield* store.markTaskResumed(task._id)
  // Imported failures belong to the step being left, even if the flow has never crossed a limited line.
  yield* store.moveFlow({ flow: arrival._id, place, enteredAt, ...(destinations.includes(arrival.place) ? {} : { travelled: travelled ?? [] }) })
  yield* store.insertTaskNote({ task: task._id, note: `Moved from ${arrival.place} to the queue for step ${step.id}.` })
  yield* advance(workflow.name)
  return Option.none()
}

/**
 * THE ESCAPE HATCH: moves tasks waiting in a queue to its front, in the order given, ahead of every task moved before,
 * with `note` kept on each as why. A task's flow waiting on a line, or at an end state a step consumes, moves; a retry
 * delay it was waiting out is dropped, since a person asked for it now. A task in a step or ended is named as not waiting,
 * and so is an id that is no task of this workflow.
 */
export const moveToFront = function* (input: {
  readonly workflow: string
  readonly tasks: ReadonlyArray<{ readonly id: string; readonly task: Option.Option<Id<"tasks">> }>
  readonly note: string
}): Run<{ readonly moved: ReadonlyArray<string>; readonly notWaiting: ReadonlyArray<string> }> {
  const store = yield* WorkflowStore
  const workflow = yield* workflowNamed(input.workflow)
  const inputs = inputQueuesOf(workflow.graph)
  const queues = new Set(inputs.map((queue) => queue.place))
  const waiting: Array<{ readonly id: string; readonly flows: ReadonlyArray<FlowRow> }> = []
  const notWaiting: Array<string> = []
  for (const entry of input.tasks) {
    const maybeTask = Option.isNone(entry.task) ? Option.none() : yield* store.getTask(entry.task.value)
    const flows = Option.isSome(maybeTask) && maybeTask.value.workflow === workflow.name ? (yield* store.flowsOfTask(maybeTask.value._id)).filter((flow) => queues.has(flow.place)) : []
    if (flows.length === 0) notWaiting.push(entry.id)
    else waiting.push({ id: entry.id, flows })
  }
  // Manual entries share the front with every declared input. Keep the ordering between unselected branches intact.
  const selected = new Set(waiting.flatMap((entry) => entry.flows.map((flow) => flow.place)))
  const places = new Set(selected)
  for (const queue of inputs) {
    const manual = manualEntryQueue(queue.step).place
    if (selected.has(manual)) places.add(queue.place)
    if (selected.has(queue.place)) places.add(manual)
  }
  let front = Number.POSITIVE_INFINITY
  for (const place of places) {
    const maybeFirst = yield* store.firstAt({ workflow: workflow.name, place })
    if (Option.isSome(maybeFirst)) front = Math.min(front, maybeFirst.value.enteredAt)
  }
  for (const [index, entry] of waiting.entries()) {
    for (const flow of entry.flows) yield* store.moveFlow({ flow: flow._id, place: flow.place, enteredAt: front - (waiting.length - index) })
    yield* store.insertTaskNote({ task: entry.flows[0]!.task, note: `moved to the front of its queue: ${input.note}` })
  }
  yield* advance(workflow.name)
  return { moved: waiting.map((entry) => entry.id), notWaiting }
}

export interface TakenStep {
  readonly run: Id<"stepRuns">
  readonly workflow: string
  readonly step: string
  /** The task with everything said about it so far, oldest first. */
  readonly task: { readonly id: Id<"tasks">; readonly fields: unknown; readonly files: Array<TaskFile>; readonly notes: Array<TaskNote> }
  /** For an inputs gate: the fingerprint its last settled turn recorded, absent when none has. */
  readonly lastFingerprint?: string
}

/**
 * Gives a worker the task that has waited longest in front of any step it can run whose workflow budget has a unit
 * free. One transaction reads the queue head and the budget and moves the task, so no two workers take the same task.
 */
export const take = function* (input: {
  readonly worker: string
  readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>
  readonly leaseMs: number
}): Run<Option.Option<TakenStep>> {
  const store = yield* WorkflowStore
  const maybeChoice = yield* nextTakeable(input.steps)
  if (Option.isNone(maybeChoice)) return Option.none()
  const choice = maybeChoice.value
  const run = yield* store.insertStepRun({ flow: choice.flow, step: choice.step.id, version: choice.workflow.version, budget: choice.budget, worker: Option.some(input.worker), leaseMs: Option.some(input.leaseMs) })
  yield* store.moveFlow({ flow: choice.flow._id, place: stepPlace(choice.step.id), enteredAt: store.now })
  yield* store.scheduleLeaseCheck({ run: run._id, at: store.now + input.leaseMs })
  const task = yield* taskWithId(choice.flow.task)
  const notes = yield* store.notesOfTask(task)
  const settledBy = choice.step.inputsSettledBy
  const maybeFingerprint =
    settledBy === undefined ? Option.none() : yield* store.lastFingerprintOf({ workflow: choice.workflow.name, step: choice.step.id, settledBy })
  return Option.some({
    run: run._id,
    workflow: choice.workflow.name,
    step: choice.step.id,
    task: { id: task._id, fields: task.fields, files: [...task.files], notes: [...notes] },
    ...(Option.isSome(maybeFingerprint) ? { lastFingerprint: maybeFingerprint.value } : {}),
  })
}

/**
 * When the task `take` would give for these steps entered its queue, so a workforce running several workflow
 * components can take from whichever has waited longest. Read in the same transaction as the `take` that follows.
 */
export const oldestTakeable = function* (input: { readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }> }): Run<Option.Option<number>> {
  const maybeChoice = yield* nextTakeable(input.steps)
  return Option.map(maybeChoice, (choice) => choice.flow.enteredAt)
}

const nextTakeable = function* (
  steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>,
): Run<Option.Option<{ readonly workflow: WorkflowRow; readonly step: GraphStep; readonly budget: keyof Budgets; readonly flow: FlowRow }>> {
  const store = yield* WorkflowStore
  let maybeChoice: Option.Option<{ readonly workflow: WorkflowRow; readonly step: GraphStep; readonly budget: keyof Budgets; readonly flow: FlowRow }> = Option.none()
  for (const wanted of steps) {
    const workflow = yield* workflowNamed(wanted.workflow)
    if (workflow.paused === true) continue
    const step = yield* stepNamed({ workflow, step: wanted.step })
    const budget = budgetOfStepKind(step.kind)
    if (budget === "none") continue
    const running = yield* store.countRunning({ workflow: workflow.name, budget, upTo: workflow.budgets[budget] })
    if (running >= workflow.budgets[budget]) continue
    const maybeHead = yield* headInFrontOf({ workflow, step: step.id })
    if (store.pendingRetryOrder) return Option.none()
    if (Option.isNone(maybeHead)) continue
    const head = maybeHead.value
    if (
      Option.isNone(maybeChoice) ||
      head.enteredAt < maybeChoice.value.flow.enteredAt ||
      (head.enteredAt === maybeChoice.value.flow.enteredAt && head._creationTime < maybeChoice.value.flow._creationTime)
    ) {
      maybeChoice = Option.some({ workflow, step, budget, flow: head })
    }
  }
  return maybeChoice
}

export const releaseRetries = function* (workflow: string): Run<boolean> {
  const store = yield* WorkflowStore
  return yield* store.releaseDueRetries({ workflow, upTo: MACHINE_BATCH })
}

/**
 * Reserve capacity for machines in queue order without taking a lease before the worker boots.
 * The caller writes the corresponding launch rows in this same transaction. A later take still
 * has to pass the ordinary admission checks, including any budget change since launch.
 */
export const machineDemand = function* (input: {
  workflow: string
  live: Reservation[]
  /** Replay admission for this reservation immediately before provider dispatch. */
  confirm?: string
  available: Capacity[]
  refreshOnly?: boolean
}): Run<{ start: string[]; drain: string[]; more: boolean }> {
  const store = yield* WorkflowStore
  const workflow = yield* workflowNamed(input.workflow)
  const resources = computeResourcesOf(workflow.graph)
  if (!input.refreshOnly && input.available.length && (yield* store.releaseDueRetries({ workflow: workflow.name, upTo: MACHINE_BATCH }))) {
    return { start: [], drain: [], more: true }
  }
  const room = { ...workflow.budgets }
  const busy = new Set<string>()
  let incomplete = !!input.refreshOnly
  if (!input.refreshOnly) {
    for (const budget of ["cpu", "agents"] as const) {
      const upTo = Math.max(1, room[budget])
      const runs = yield* store.runningInBudget({ workflow: workflow.name, budget, upTo })
      room[budget] -= runs.length
      if (runs.length === upTo) incomplete = true
      for (const run of runs) {
        if (run.worker !== undefined) busy.add(run.worker)
      }
    }
  }
  const admission = input.refreshOnly ? Option.none<Admission>() : (yield* admissionOf(workflow))
  const arrivalEvents = Option.isSome(admission) ? admission.value.places.arrivalEvents : arrivalEventsOf(workflow.graph)
  const candidates: Array<{ step: string; resource: string; flow: FlowRow; budget: keyof Budgets }> = []
  const slots = new Map(input.available.map(({ resource, most }) => [resource, most ?? Infinity]))
  // Count every reservation until cleanup, but match idle workers only to
  // admissible queue entries left after acquired runs.
  const idleRoom = { ...room }
  const idleSlots = new Map(slots)
  for (const { resource, steps } of resources) {
    const available = input.available.find((one) => one.resource === resource)
    for (const step of steps) {
      const budget = budgetOfStepKind((yield* stepNamed({ workflow, step })).kind)
      if (budget === "none" || input.refreshOnly || workflow.paused || !available?.steps.includes(step) || room[budget] <= 0) continue
      const pending = input.live.filter((row) => row.step === step && !row.draining && !busy.has(`compute:${row.worker}`)).length
      const upTo = Option.isSome(admission) ? pending + ADMISSION_DEPTH : Math.min(room[budget], pending + MACHINE_BATCH + 1)
      for (const flow of yield* store.interruptedAt({ workflow: workflow.name, step, upTo, startedBy: arrivalEvents })) candidates.push({ step, resource, flow, budget })
      const manual = manualEntryQueue(step)
      for (const place of inputPlacesOf(workflow.graph, step)) {
        const queue = { workflow: workflow.name, place, upTo, retriesReleased: true, ...(place === manual.place ? { startedBy: arrivalEvents } : {}) }
        for (const flow of yield* store.headsOf(queue)) candidates.push({ step, resource, flow, budget })
      }
    }
  }
  candidates.sort((a, b) => a.flow.enteredAt - b.flow.enteredAt || a.flow._creationTime - b.flow._creationTime)
  const drain: string[] = []
  const pending = new Map<string, string[]>()
  // Already dispatched machines have first claim on capacity. Replay the remaining
  // reservations in queue order, oldest reservation first within the same step.
  const proposals = new Map<string, string[]>()
  for (const row of input.live) {
    if (input.confirm !== undefined && row.proposed && row.step !== undefined && !row.draining) {
      const workers = proposals.get(row.step) ?? []
      workers.push(row.worker)
      proposals.set(row.step, workers)
      continue
    }
    slots.set(row.resource, (slots.get(row.resource) ?? 0) - 1)
    const worker = `compute:${row.worker}`
    if (busy.has(worker) || (incomplete && (yield* store.workerBusy({ workflow: workflow.name, worker })))) {
      idleSlots.set(row.resource, (idleSlots.get(row.resource) ?? 0) - 1)
      continue
    }
    const steps = resources.find((one) => one.resource === row.resource)?.steps ?? []
    const serves = row.step === undefined ? steps : [row.step]
    if (row.step === undefined || row.draining) drain.push(row.worker)
    else if (!input.refreshOnly) {
      const workers = pending.get(row.step) ?? []
      workers.push(row.worker)
      pending.set(row.step, workers)
    }
    // A legacy machine has no step assignment. Reserve all budgets it could have used until cleanup.
    const kinds = new Set(workflow.graph.steps.filter((step) => serves.includes(step.id)).map((step) => budgetOfStepKind(step.kind)))
    for (const kind of kinds) if (kind !== "none") room[kind]--
  }
  const start: string[] = []
  // A partial refresh has no global queue view. The full admission pass after
  // the last page makes the surplus decision across all workers.
  const covered = new Set<Id<"flows">>()
  for (const existing of [true, false]) {
    for (const { step, resource, flow, budget } of candidates) {
      if (covered.has(flow._id)) continue
      const slot = slots.get(resource) ?? 0
      const workers = pending.get(step)
      const idleSlot = idleSlots.get(resource) ?? 0
      if (existing ? !workers?.length || idleRoom[budget] <= 0 || idleSlot <= 0 : room[budget] <= 0 || slot <= 0) continue
      const proposed = proposals.get(step)
      if (!existing && input.confirm !== undefined && !proposed?.length) continue
      if (Option.isSome(admission) && admission.value.places.arrivalPlaces.has(flow.place) && !(yield* admission.value.hasRoomFor({ task: flow.task, reserve: true }))) continue
      covered.add(flow._id)
      if (existing) {
        workers!.pop()
        idleRoom[budget]--
        idleSlots.set(resource, idleSlot - 1)
      } else {
        if (input.confirm !== undefined) {
          if (proposed!.shift() === input.confirm) return { start: [step], drain: [], more: false }
        } else {
          if (start.length === MACHINE_BATCH) return { start, drain, more: true }
          start.push(step)
        }
        room[budget]--
        slots.set(resource, slot - 1)
      }
    }
    if (existing) for (const workers of pending.values()) drain.push(...workers)
  }
  return { start, drain, more: false }
}

const runningRun = function* (run: Id<"stepRuns">) {
  const store = yield* WorkflowStore
  const maybeRun = yield* store.getStepRun(run)
  if (Option.isNone(maybeRun)) return yield* Effect.fail(new StepRunNotRunning({ run, status: "missing" }))
  if (maybeRun.value.status !== "running") return yield* Effect.fail(new StepRunNotRunning({ run, status: maybeRun.value.status }))
  return maybeRun.value
}

/** `workflow` is the one the worker checked the fields against; a run of another workflow is refused. */
export const complete = function* (input: {
  readonly run: Id<"stepRuns">
  readonly workflow: string
  readonly endState: string
  readonly fields: Option.Option<Record<string, unknown>>
  readonly files: Option.Option<ReadonlyArray<TaskFile>>
  readonly measurements: Option.Option<StepMeasurements>
  readonly note: Option.Option<string>
  /** From a step that syncs a declared item list: every item on it, each as its task's encoded fields. */
  readonly listed: Option.Option<ReadonlyArray<unknown>>
  /** Writes to other tasks the workforce could not apply, each with why; kept on the run. */
  readonly skippedOthers: ReadonlyArray<SkippedOther>
}): Run<void> {
  const store = yield* WorkflowStore
  const run = yield* runningRun(input.run)
  if (run.workflow !== input.workflow) {
    return yield* Effect.fail(new InvalidTaskFields({ task: run.task, problem: `checked against workflow ${input.workflow}, but the run is in ${run.workflow}` }))
  }
  const workflow = yield* workflowNamed(run.workflow)
  const step = yield* stepNamed({ workflow, step: run.step })
  if (!step.endStates.includes(input.endState)) {
    return yield* Effect.fail(new UnknownEndState({ workflow: workflow.name, step: step.id, endState: input.endState }))
  }
  if ((step.syncs !== undefined) !== Option.isSome(input.listed)) {
    const problem = step.syncs !== undefined ? `step ${step.id} syncs a list but reported none` : `step ${step.id} reported a list but syncs none`
    return yield* Effect.fail(new InvalidTaskFields({ task: run.task, problem }))
  }
  const synced = step.syncs !== undefined && Option.isSome(input.listed)
    ? Option.some(yield* syncList({ workflow, event: step.syncs, step: step.id, task: run.task, listed: input.listed.value }))
    : Option.none<string>()
  const task = yield* taskWithId(run.task)
  if (Option.isSome(input.fields) || Option.isSome(input.files)) {
    yield* changeTask({
      workflow,
      task,
      fields: Option.getOrElse(input.fields, () => task.fields),
      files: Option.getOrElse(input.files, () => task.files),
    })
  }
  if (input.skippedOthers.length > 0) yield* store.recordSkippedOthers({ run: run._id, skipped: input.skippedOthers })
  const flow = yield* flowWithId(run.flow)
  yield* leaveStep({ workflow, flow, step, endState: input.endState, measurements: input.measurements, note: Option.orElse(input.note, () => synced) })
  yield* advance(workflow.name)
}

/**
 * Another task's run writes to this task (`StepOutcome.others`), in the transaction that completes that run: the note,
 * with whose run wrote it as its `by`, then the fields and files, which start this task's change events as any change does. A task
 * in a step now is left alone, so no step's run is overtaken; the reason is returned for the writing run to record.
 */
export const writeOther = function* (input: {
  readonly task: Id<"tasks">
  readonly fields: Option.Option<Record<string, unknown>>
  readonly files: Option.Option<ReadonlyArray<TaskFile>>
  readonly note: string
  /** The run that wrote it: its workflow, step and task, kept on the note. */
  readonly by: NoteWriter
  /** A task or request event of the task's workflow to send it back through once written, as `requeue` does. */
  readonly requeue: Option.Option<string>
}): Run<Option.Option<string>> {
  const store = yield* WorkflowStore
  const task = yield* taskWithId(input.task)
  const workflow = yield* workflowNamed(task.workflow)
  const inStep = (yield* store.flowsOfTask(task._id)).find((flow) => Option.isSome(stepOfPlace(flow.place)))
  if (inStep !== undefined) return Option.some(`it was in step ${Option.getOrElse(stepOfPlace(inStep.place), () => "")} when the run ended`)
  const requeueEvent = Option.getOrUndefined(input.requeue)
  const event = requeueEvent === undefined ? undefined : workflow.graph.events.find((candidate) => candidate.id === requeueEvent && createsTasks(candidate))
  if (requeueEvent !== undefined && event === undefined) return Option.some(`${workflow.name} has no task or request event ${requeueEvent} to send it back through`)
  const arrivals = (yield* store.flowsOfTask(task._id)).filter((flow) => workflow.graph.events.some((candidate) => candidate.id === flow.startedBy && createsTasks(candidate)))
  yield* store.insertTaskNote({ task: task._id, note: input.note, by: input.by })
  if (Option.isSome(input.fields) || Option.isSome(input.files)) {
    yield* changeTask({
      workflow,
      task,
      fields: Option.getOrElse(input.fields, () => task.fields),
      files: Option.getOrElse(input.files, () => task.files),
    })
  }
  if (event !== undefined) yield* sendBack({ workflow, task: task._id, event: event.id, arrivals })
  yield* advance(workflow.name)
  return Option.none()
}

/**
 * How many list positions one transaction syncs: a list of every function of a game (2,779 on 2026-11-29) would pass
 * Convex's one-second limit making all its tasks, or reading every task's flows, in one.
 */
export const LIST_POSITIONS_PER_TRANSACTION = 50

/**
 * Keeps a list event's tasks in step with the list a sync step read: an item with no task gets one, arriving on the
 * event's line; a task whose item left the list before it ended ends in the event's `leftAs`, with a note saying so.
 * An ended task whose item left the list and comes back is requeued onto the event's line, with a note: a list holds
 * what needs work, so an item back on it needs work again. A task that ended and stayed listed stays as it ended. A task in a step now is left to its step, and the next sync ends it if its item is still gone.
 * It works `LIST_POSITIONS_PER_TRANSACTION` positions at a time: the listed items, then the tasks already listed, the
 * rest in mutations of their own (`continueListSync`). An item already listed is never listed twice, so a batch run
 * twice changes nothing twice. Returns what changed, in words, for the sync step's run.
 */
const syncList = function* (input: { readonly workflow: WorkflowRow; readonly event: string; readonly step: string; readonly task: Id<"tasks">; readonly listed: ReadonlyArray<unknown> }): Run<string> {
  const event = input.workflow.graph.events.find((candidate) => candidate.id === input.event)
  if (event === undefined || event.kind !== "list") return yield* Effect.fail(new UnknownEvent({ workflow: input.workflow.name, event: input.event }))
  for (const fields of input.listed) {
    const key: unknown = typeof fields === "object" && fields !== null ? (fields as Record<string, unknown>)[event.key] : undefined
    if (typeof key !== "string") {
      return yield* Effect.fail(new InvalidTaskFields({ task: input.task, problem: ` listed an item of list ${event.id} has no string field ${event.key}` }))
    }
  }
  // Every batch is a mutation of its own: the sync step's completion, which does other work too, only starts them.
  const store = yield* WorkflowStore
  yield* store.scheduleListSync({ workflow: input.workflow.name, event: event.id, step: input.step, task: input.task, listed: input.listed, from: 0 })
  return `${input.listed.length} listed, synced in batches of ${LIST_POSITIONS_PER_TRANSACTION}`
}

/** Where a list sync has got to: listed items from `from`, then, with `afterKey`, the tasks listed after that key. */
interface ListSyncPosition {
  readonly from: number
  /** Set once every listed item has a task: the tasks already listed are gone through in key order, after this key. */
  readonly afterKey?: string | undefined
}

/** The next positions of a list sync (`syncList`), scheduled by the batch before. */
export const continueListSync = function* (
  input: { readonly workflow: string; readonly event: string; readonly step: string; readonly task: Id<"tasks">; readonly listed: ReadonlyArray<unknown> } & ListSyncPosition,
): Run<void> {
  const workflow = yield* workflowNamed(input.workflow)
  yield* syncListFrom({ ...input, workflow })
}

/**
 * One batch of a list sync: up to `LIST_POSITIONS_PER_TRANSACTION` listed items, each looked up by its key, then, once
 * every item has a task, as many of the tasks already listed, in key order. Every read is one by key or a page of the
 * index, so a batch costs the same however long the list. A batch lost (over its time limit, or a restart) is made up by
 * the next sync, which lists every item again.
 */
const syncListFrom = function* (
  input: { readonly workflow: WorkflowRow; readonly event: string; readonly step: string; readonly task: Id<"tasks">; readonly listed: ReadonlyArray<unknown> } & ListSyncPosition,
): Run<string> {
  const store = yield* WorkflowStore
  const event = input.workflow.graph.events.find((candidate) => candidate.id === input.event)
  if (event === undefined || event.kind !== "list") return yield* Effect.fail(new UnknownEvent({ workflow: input.workflow.name, event: input.event }))
  const listed = new Map<string, unknown>()
  for (const fields of input.listed) listed.set(String((fields as Record<string, unknown>)[event.key]), fields)
  const next = (position: ListSyncPosition) =>
    store.scheduleListSync({ workflow: input.workflow.name, event: event.id, step: input.step, task: input.task, listed: input.listed, ...position })

  if (input.afterKey === undefined) {
    const items = [...listed]
    const until = Math.min(items.length, input.from + LIST_POSITIONS_PER_TRANSACTION)
    let made = 0
    for (let position = input.from; position < until; position++) {
      const [key, fields] = items[position]!
      if (Option.isSome(yield* store.listedTaskOf({ workflow: input.workflow.name, event: event.id, key }))) continue
      const task = yield* store.insertTask({ workflow: input.workflow.name, fields, files: [], parent: Option.none(), listedAs: Option.some({ event: event.id, key }) })
      yield* startFlow({ workflow: input.workflow, task, event: event.id })
      made += 1
    }
    yield* next(until < items.length ? { from: until } : { from: items.length, afterKey: "" })
    return `${listed.size} listed: ${made} new in its first batch; the rest sync in batches of ${LIST_POSITIONS_PER_TRANSACTION}`
  }

  const page = yield* store.listedTasksAfter({ workflow: input.workflow.name, event: event.id, afterKey: input.afterKey, limit: LIST_POSITIONS_PER_TRANSACTION })
  for (const task of page) {
    const key = task.listedAs?.key ?? ""
    const arrivals = (yield* store.flowsOfTask(task._id)).filter((flow) => flow.startedBy === event.id)
    const leftWhileEnded = task.listedAs?.leftWhileEnded === true
    if (listed.has(key)) {
      if (task.endedAs === undefined || (task.endedAs !== event.leftAs && !leftWhileEnded)) continue
      // Back on a list of work to do: it needs work again (a function that regressed), however it ended.
      if (leftWhileEnded) yield* store.setLeftWhileEnded({ task: task._id, left: false })
      yield* requeue({ task: task._id, event: event.id, fields: Option.none(), note: `${input.step} found ${key} on list ${event.id} again, so it needs work again` })
      continue
    }
    if (task.endedAs !== undefined) {
      if (task.endedAs !== event.leftAs && !leftWhileEnded) yield* store.setLeftWhileEnded({ task: task._id, left: true })
      continue
    }
    // A task in a step now is left to its step, and the next sync ends it if its item is still gone.
    if (arrivals.some((flow) => Option.isSome(stepOfPlace(flow.place)))) continue
    yield* store.insertTaskNote({ task: task._id, note: `${input.step} no longer found ${key} on list ${event.id}` })
    for (const flow of arrivals) {
      const moved = yield* store.moveFlow({ flow: flow._id, place: `end:${event.leftAs}`, enteredAt: store.now })
      yield* afterArriving({ workflow: input.workflow, flow: moved })
    }
  }
  if (page.length === LIST_POSITIONS_PER_TRANSACTION) yield* next({ from: input.from, afterKey: page[page.length - 1]!.listedAs?.key ?? "" })
  return `${listed.size} listed`
}

/**
 * How long a task waits after its step failed, when the step names no `retries`: a minute after its first failure in a
 * row, doubling with each one after, up to half an hour. A failure puts the task back at the front of its queue, so
 * without a wait a step failing every time is taken again at once, as often as a worker can take it: Verification
 * sources' inputs gate failed 125 times in 17 minutes on 2026-11-29. Pure.
 */
export const failureDelayMs = (failuresInARow: number): number => Math.min(60_000 * 2 ** Math.max(0, failuresInARow - 1), 30 * 60_000)

/** How many of `runs`, newest first, are in a row from the newest that `counts`. Pure. */
const inARow = <R>(runs: ReadonlyArray<R>, counts: (run: R) => boolean): number => {
  const first = runs.findIndex((run) => !counts(run))
  return first === -1 ? runs.length : first
}

/**
 * Records the failure and puts the task back at the place it held in the queue it was taken from, to be taken again:
 * after the step's `retries.delayMs`, or, with no `retries`, after `failureDelayMs`. At the step's `retries.limit` of
 * failed runs in a row it leaves through `retries.giveUp` instead. A run an outside service failed (`outside`) is no
 * try: it is skipped when failed runs are counted, and its task waits until the service's `retryAt`, or, when the
 * service named none or one already past, `failureDelayMs` of such failures in a row.
 */
export const fail = function* (input: {
  readonly run: Id<"stepRuns">
  readonly error: string
  readonly measurements: Option.Option<StepMeasurements>
  readonly outside: Option.Option<OutsideFailure>
}): Run<void> {
  const store = yield* WorkflowStore
  const run = yield* runningRun(input.run)
  yield* store.finishStepRun({
    run: run._id,
    status: "failed",
    endState: Option.none(),
    error: Option.some(input.error),
    measurements: input.measurements,
    note: Option.none(),
    outside: input.outside,
  })
  const workflow = yield* workflowNamed(run.workflow)
  const step = yield* stepNamed({ workflow, step: run.step })
  const retries = step.retries
  // This flow's runs in this step, newest first, this one included.
  const runs = (yield* store.stepRunsOfTask(run.task))
    .filter((candidate) => candidate.flow === run.flow && candidate.step === run.step)
    .sort((a, b) => b.startedAt - a.startedAt || b._creationTime - a._creationTime)
  const backAtItsPlace = (notBefore: number) =>
    store.moveFlow({ flow: run.flow, place: run.takenFrom.place, enteredAt: run.takenFrom.enteredAt, notBefore })
  if (Option.isSome(input.outside)) {
    const retryAt = input.outside.value.retryAt
    const outsideFailures = inARow(runs, (candidate) => candidate.status === "failed" && candidate.outside !== undefined)
    yield* backAtItsPlace(retryAt !== undefined && retryAt > store.now ? retryAt : store.now + failureDelayMs(outsideFailures))
    return yield* advance(run.workflow)
  }
  const flow = yield* flowWithId(run.flow)
  // An imported flow's failures before its import count only while every run since has failed too.
  const ownRuns = runs.filter((candidate) => candidate.outside === undefined)
  const ownFailures = inARow(ownRuns, (candidate) => candidate.status === "failed")
  const failures = ownFailures === ownRuns.length ? ownFailures + (flow.priorFailures ?? 0) : ownFailures
  if (retries === undefined) {
    yield* backAtItsPlace(store.now + failureDelayMs(failures))
    return yield* advance(run.workflow)
  }
  if (failures >= retries.limit) {
    yield* store.insertTaskNote({ task: run.task, note: `${step.id} gave up after ${failures} failed runs in a row; the last: ${input.error.slice(0, 500)}` })
    yield* leaveStep({ workflow, flow, step, endState: retries.giveUp, measurements: Option.none(), note: Option.none() })
    return yield* advance(run.workflow)
  }
  yield* backAtItsPlace(store.now + retries.delayMs)
  yield* advance(run.workflow)
}

export const heartbeat = function* (input: { readonly run: Id<"stepRuns">; readonly leaseMs: number }): Run<void> {
  const store = yield* WorkflowStore
  const run = yield* runningRun(input.run)
  yield* store.extendLease({ run: run._id, leaseMs: input.leaseMs })
}

/** A worker that stops heartbeating loses its task: the run fails and the task goes back to the front of its queue. */
export const expireLease = function* (input: { readonly run: Id<"stepRuns"> }): Run<void> {
  const store = yield* WorkflowStore
  const maybeRun = yield* store.getStepRun(input.run)
  if (Option.isNone(maybeRun) || maybeRun.value.status !== "running") return
  const run = maybeRun.value
  const maybeExpiry = yield* store.leaseExpiryOf(run._id)
  if (Option.isNone(maybeExpiry)) return
  if (maybeExpiry.value > store.now) return yield* store.scheduleLeaseCheck({ run: run._id, at: maybeExpiry.value })
  yield* fail({ run: run._id, error: `lease expired: worker ${run.worker ?? "unknown"} stopped reporting`, measurements: Option.none(), outside: Option.none() })
}

/** Retires a workflow: it and everything in it are deleted. */
export const remove = function* (input: { readonly workflow: string }): Run<void> {
  const store = yield* WorkflowStore
  const maybeWorkflow = yield* store.getWorkflow(input.workflow)
  if (Option.isSome(maybeWorkflow)) yield* store.deleteWorkflow(maybeWorkflow.value)
}
