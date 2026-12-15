import { migrationArgs, migrationOwnerValidator } from "../src/migration"
import { ConvexError, v } from "convex/values"
import { Option } from "effect"
import {
  createsTasks,
  lineFrom,
  noteWriterValidator,
  inputPlacesOf,
  parentRefValidator,
  placeAtStartOf,
  placeRefValidator,
  skippedOtherValidator,
  stepSpendValidator,
  stepUsedValidator,
  taskFileValidator,
  taskNoteValidator,
} from "../src/graph"
import { internalMutation, mutation, query } from "./_generated/server"
import * as Engine from "./engine"
import { runEngine } from "./runEngine"
import { notesOf } from "./notes"

/** A task arrives: through the workflow's task event, or through a named request event. Fields are already encoded by the task schema. */
export const create = mutation({
  args: {
    workflow: v.string(),
    event: v.optional(v.string()),
    fields: v.any(),
    files: v.optional(v.array(taskFileValidator)),
    parent: v.optional(parentRefValidator),
  },
  returns: v.id("tasks"),
  handler: (ctx, args) =>
    runEngine(
      ctx,
      Engine.createTask({
        workflow: args.workflow,
        event: Option.fromNullishOr(args.event),
        fields: args.fields,
        files: args.files ?? [],
        parent: Option.fromNullishOr(args.parent),
      }),
    ),
})

/** Replaces a task's fields (and files, when given); every change event watching a field that changed starts a flow. */
export const setFields = mutation({
  args: { task: v.id("tasks"), fields: v.any(), files: v.optional(v.array(taskFileValidator)) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.setTaskFields({ task: args.task, fields: args.fields, files: Option.fromNullishOr(args.files) }))
    return null
  },
})

const stepRunValidator = v.object({
  step: v.string(),
  status: v.string(),
  worker: v.optional(v.string()),
  startedAt: v.number(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  call: v.number(),
  version: v.string(),
  spend: stepSpendValidator,
  used: stepUsedValidator,
  agent: v.optional(v.string()),
  files: v.array(v.string()),
  note: v.optional(v.string()),
  transcripts: v.array(taskFileValidator),
  skippedOthers: v.optional(v.array(skippedOtherValidator)),
})

/** A task as it is now: its fields, files, every place its flows are, and the record of every step it went through. */
export const get = query({
  // Any string, so a task id that came from outside, such as another task's run writing to it, reads as no task.
  args: { task: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      id: v.id("tasks"),
      createdAt: v.optional(v.number()),
      workflow: v.string(),
      fields: v.any(),
      files: v.array(taskFileValidator),
      endedAs: v.optional(v.string()),
      parent: v.optional(parentRefValidator),
      places: v.array(v.object({ startedBy: v.string(), place: v.string() })),
      stepRuns: v.array(stepRunValidator),
    }),
  ),
  handler: async (ctx, args) => {
    const task = await (async () => {
      const id = ctx.db.normalizeId("tasks", args.task)
      return id === null ? null : await ctx.db.get(id)
    })()
    if (task === null) return null
    const flows = await ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task._id)).collect()
    const runs = await ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
    return {
      id: task._id,
      ...(task.createdAt === undefined ? {} : { createdAt: task.createdAt }),
      workflow: task.workflow,
      fields: task.fields,
      files: task.files,
      ...(task.endedAs !== undefined ? { endedAs: task.endedAs } : {}),
      ...(task.parent !== undefined ? { parent: task.parent } : {}),
      places: flows.map((flow) => ({ startedBy: flow.startedBy, place: flow.place })),
      stepRuns: runs.map((run) => ({
        step: run.step,
        status: run.status,
        call: run.call,
        version: run.version,
        spend: run.spend,
        used: run.used,
        files: run.files,
        transcripts: run.transcripts,
        ...(run.agent !== undefined ? { agent: run.agent } : {}),
        startedAt: run.startedAt,
        ...(run.worker !== undefined ? { worker: run.worker } : {}),
        ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
        ...(run.endState !== undefined ? { endState: run.endState } : {}),
        ...(run.error !== undefined ? { error: run.error } : {}),
        ...(run.note !== undefined ? { note: run.note } : {}),
        ...(run.skippedOthers !== undefined ? { skippedOthers: run.skippedOthers } : {}),
      })),
    }
  },
})

/** The tasks a flow of this task waits on in a sub-workflow step, by list entry; their fields live in the sub-workflow's component. */
export const subWorkflowTasks = query({
  args: { task: v.id("tasks") },
  returns: v.array(v.object({ entryIndex: v.number(), workflow: v.string(), task: v.optional(v.string()), endedAs: v.optional(v.string()) })),
  handler: async (ctx, args) => {
    const flows = await ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", args.task)).collect()
    const rows = []
    for (const flow of flows) {
      rows.push(...(await ctx.db.query("subWorkflowTasks").withIndex("by_flow_entry", (q) => q.eq("flow", flow._id)).collect()))
    }
    return rows.map((row) => ({
      entryIndex: row.entryIndex,
      workflow: row.workflow,
      ...(row.task !== undefined ? { task: row.task } : {}),
      ...(row.endedAs !== undefined ? { endedAs: row.endedAs } : {}),
    }))
  },
})

/**
 * One entry a flow waiting here waits on: null once the flow has left the step, `task` once its task was made. The
 * workforce reads it in the transaction that would make the task, so an entry whose hook ran twice is made once.
 */
export const subWorkflowTaskOf = query({
  args: { flow: v.string(), entryIndex: v.number() },
  returns: v.union(v.null(), v.object({ task: v.optional(v.string()) })),
  handler: async (ctx, args) => {
    const flow = ctx.db.normalizeId("flows", args.flow)
    if (flow === null) return null
    const row = await ctx.db.query("subWorkflowTasks").withIndex("by_flow_entry", (q) => q.eq("flow", flow).eq("entryIndex", args.entryIndex)).unique()
    if (row === null) return null
    return row.task !== undefined ? { task: row.task } : {}
  },
})

/** Sends again what a sub-workflow step lost (`Engine.sweepSubWorkflowSteps`): the workforce's sweep runs it per workflow. */
export const sweepSubWorkflowSteps = mutation({
  args: { workflow: v.string(), olderThanMs: v.number(), upTo: v.number() },
  returns: v.object({ restarted: v.number(), continued: v.number() }),
  handler: (ctx, args) => runEngine(ctx, Engine.sweepSubWorkflowSteps(args)),
})

/** The workforce created the sub-workflow task for one entry of a flow waiting here. */
export const recordSubWorkflowTask = mutation({
  args: { flow: v.id("flows"), entryIndex: v.number(), task: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.recordSubWorkflowTask(args))
    return null
  },
})

/** The workforce relays that a sub-workflow task of a flow waiting here ended, with that task's fields. */
export const subWorkflowTaskEnded = mutation({
  args: { flow: v.id("flows"), entryIndex: v.number(), endState: v.string(), fields: v.any(), task: v.string(), workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.subWorkflowTaskEnded(args))
    return null
  },
})

/**
 * Sends a task back through a task or request event of its workflow, with new fields when given and `note` kept as
 * why: from the end state it stopped at onto that event's line. Fields are already encoded by the task schema.
 */
export const requeue = mutation({
  args: { task: v.id("tasks"), event: v.string(), fields: v.optional(v.any()), note: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.requeue({ task: args.task, event: args.event, fields: Option.fromNullishOr(args.fields), note: args.note }))
    return null
  },
})

/** Everything said about a task, oldest first: its step runs' notes and the reasons calls sent it back. */
export const notes = query({
  args: { task: v.id("tasks") },
  returns: v.array(taskNoteValidator),
  handler: async (ctx, args) => {
    const task = await ctx.db.get(args.task)
    if (task === null) return []
    const runs = await ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
    const left = await ctx.db.query("taskNotes").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
    return notesOf({ task, runs, left })
  },
})

/** Where a task is, as `find` reports it: the place of the flow that brought it in. */
const taskPlaceValidator = v.union(v.object({ line: v.string() }), v.object({ step: v.string() }), v.object({ end: v.string() }))

/**
 * Tasks of the workflow whose fields equal every value of `where` (compared as stored), narrowed by `at` to those
 * waiting in front of a step, in a step, at an end state or on one line; at most `limit`. Each comes with its fields,
 * files, notes and where it is now. The workforce checks that the asking step may read this workflow.
 */
export const find = query({
  args: { workflow: v.string(), where: v.optional(v.any()), at: v.optional(placeRefValidator), limit: v.number() },
  returns: v.array(
    v.object({ taskId: v.id("tasks"), fields: v.any(), files: v.array(taskFileValidator), notes: v.array(taskNoteValidator), at: taskPlaceValidator }),
  ),
  handler: async (ctx, args) => {
    const workflow = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique()
    if (workflow === null) return []
    const graph = workflow.graph
    const arrivalEvents = new Set(graph.events.filter(createsTasks).map((event) => event.id))
    const where: Record<string, unknown> = typeof args.where === "object" && args.where !== null ? args.where : {}
    const matches = (fields: Record<string, unknown>) => Object.entries(where).every(([field, value]) => JSON.stringify(fields[field]) === JSON.stringify(value))
    const at = args.at
    const places =
      at === undefined
        ? undefined
        : "inFrontOf" in at
          ? inputPlacesOf(graph, at.inFrontOf)
          : "step" in at
            ? [`step:${at.step}`]
            : "end" in at
              ? [`end:${at.end}`]
              : graph.lines.filter((line) => line.id === at.line).map(placeAtStartOf)
    const candidates =
      places === undefined
        ? await ctx.db.query("tasks").withIndex("by_workflow", (q) => q.eq("workflow", args.workflow)).collect()
        : await (async () => {
            const tasks = []
            for (const place of places) {
              const flows = await ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", args.workflow).eq("place", place)).collect()
              for (const flow of flows.filter((candidate) => arrivalEvents.has(candidate.startedBy))) {
                const task = await ctx.db.get(flow.task)
                if (task !== null) tasks.push(task)
              }
            }
            return tasks
          })()
    const found = []
    for (const task of candidates) {
      if (found.length >= args.limit) break
      if (!matches(task.fields)) continue
      const flows = await ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", task._id)).collect()
      const arrival = flows.find((flow) => arrivalEvents.has(flow.startedBy))
      if (arrival === undefined) continue
      const place = arrival.place
      const runs = await ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
      const left = await ctx.db.query("taskNotes").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
      found.push({
        taskId: task._id,
        fields: task.fields,
        files: task.files,
        notes: notesOf({ task, runs, left }),
        at: place.startsWith("step:") ? { step: place.slice(5) } : place.startsWith("end:") ? { end: place.slice(4) } : { line: place.slice(5) },
      })
    }
    return found
  },
})

/**
 * Another task's run writes to one of this workflow's tasks, inside the workforce mutation completing that run. Returns
 * why the write was skipped, or null once it is applied (`Engine.writeOther`). Fields are already encoded and checked.
 */
export const writeOther = mutation({
  args: {
    task: v.string(),
    fields: v.optional(v.any()),
    files: v.optional(v.array(taskFileValidator)),
    note: v.string(),
    by: noteWriterValidator,
    requeue: v.optional(v.object({ event: v.string() })),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args) => {
    const task = ctx.db.normalizeId("tasks", args.task)
    if (task === null) return "there is no such task"
    const skipped = await runEngine(
      ctx,
      Engine.writeOther({ task, fields: Option.fromNullishOr(args.fields), files: Option.fromNullishOr(args.files), note: args.note, by: args.by, requeue: Option.fromNullishOr(args.requeue?.event) }),
    )
    return Option.getOrNull(skipped)
  },
})

/**
 * Moves these tasks to the front of the queues they wait in, in this order, with `note` as why (`Engine.moveToFront`):
 * those in a step, ended, or of another workflow are named as not waiting.
 */
export const moveToFront = mutation({
  args: { workflow: v.string(), tasks: v.array(v.string()), note: v.string() },
  returns: v.object({ moved: v.array(v.string()), notWaiting: v.array(v.string()) }),
  handler: async (ctx, args) => {
    const tasks = args.tasks.map((id) => ({ id, task: Option.fromNullishOr(ctx.db.normalizeId("tasks", id)) }))
    const result = await runEngine(ctx, Engine.moveToFront({ workflow: args.workflow, tasks, note: args.note }))
    return { moved: [...result.moved], notWaiting: [...result.notWaiting] }
  },
})

/** The next batch of a sub-workflow step's entries (`Engine.continueSubWorkflowEntries`), scheduled by the one before. */
export const continueSubWorkflowEntries = internalMutation({
  args: { flow: v.id("flows"), from: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.continueSubWorkflowEntries(args))
    return null
  },
})

/** The next positions of a list sync (`Engine.continueListSync`), scheduled by the batch before. */
export const continueListSync = internalMutation({
  args: { workflow: v.string(), event: v.string(), step: v.string(), task: v.id("tasks"), listed: v.array(v.any()), from: v.number(), afterKey: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.continueListSync(args))
    return null
  },
})

/** Only the installing deployment can call component functions. Pin this binding in its internal migration. */
export const migrationOwner = query({
  args: { workflow: v.string() },
  returns: migrationOwnerValidator,
  handler: async (ctx, { workflow }) => {
    const row = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", workflow)).unique()
    if (row === null) throw new ConvexError("Missing migration owner")
    return { workflow, id: row._id, version: row.version }
  },
})

/** Insert a snapshot atomically, without replaying events or starting any work. */
export const importTask = mutation({
  args: { ...migrationArgs, owner: migrationOwnerValidator },
  returns: v.id("tasks"),
  handler: async (ctx, args) => {
    const { workflow, owner, sourceId, startedBy, at, enteredAt, createdAt, notes } = args
    const row = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", workflow)).unique()
    if (row === null || !workflow.trim() || workflow !== owner.workflow || row._id !== owner.id || row.version !== owner.version) {
      throw new ConvexError("Invalid or stale migration owner")
    }
    if (!sourceId.trim()) throw new ConvexError("Missing migration source identity")
    const existing = await ctx.db.query("tasks").withIndex("by_source", (q) => q.eq("workflow", workflow).eq("sourceId", sourceId)).unique()
    if (existing !== null) return existing._id

    const graph = row.graph
    const event = graph.events.find((candidate) => candidate.id === startedBy)
    if (event?.kind !== "task" && event?.kind !== "request") throw new ConvexError("Invalid migration arrival event")
    if (![enteredAt, createdAt ?? enteredAt, ...notes.map((note) => note.at)].every(Number.isFinite)) throw new ConvexError("Invalid migration timestamp")
    let place: string
    let resumeFrom: string | undefined
    let endedAs: string | undefined
    if ("end" in at) {
      if (!graph.endStates.includes(at.end)) throw new ConvexError("Invalid migration end place")
      place = `end:${at.end}`
      if (Option.isNone(lineFrom(graph, { end: at.end }))) endedAs = at.end
    } else {
      const line = graph.lines.find((candidate) => candidate.id === ("step" in at ? at.from : at.line))
      if (line === undefined || !("step" in line.to)) throw new ConvexError("Invalid migration input place")
      place = placeAtStartOf(line)
      if ("step" in at) {
        const step = graph.steps.find((candidate) => candidate.id === at.step)
        if (line.to.step !== at.step || step === undefined || step.kind === "workflow") throw new ConvexError("Invalid migration step place")
        resumeFrom = place
        place = `step:${at.step}`
      }
    }
    const task = await ctx.db.insert("tasks", { workflow, sourceId, fields: args.fields, files: args.files ?? [],
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(endedAs === undefined ? {} : { endedAs }),
    })
    await ctx.db.insert("flows", { workflow, task, startedBy, place, enteredAt, ...(resumeFrom === undefined ? {} : { resumeFrom }) })
    for (const note of notes) await ctx.db.insert("taskNotes", { task, ...note })
    return task
  },
})
