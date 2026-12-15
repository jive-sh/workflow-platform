import { paginationOptsValidator, paginationResultValidator } from "convex/server"
import { migrationArgs, migrationOwnerValidator } from "../src/migration"
import { compareValues, ConvexError, convexToJson, type Value, v } from "convex/values"
import { Option } from "effect"
import {
  lineFrom,
  noteWriterValidator,
  inputPlacesOf,
  parentRefValidator,
  placeAtStartOf,
  placeOfLine,
  placeRefValidator,
  skippedOtherValidator,
  stepSpendValidator,
  stepUsedValidator,
  taskFileValidator,
  taskNoteValidator,
} from "../src/graph"
import { internalMutation, mutation, query } from "./_generated/server"
import { arrivalEventsOf } from "./admission"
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

/** A workflow can change its graph while retained tasks still occupy places in the old one. */
export const ids = query({
  args: { workflow: v.string(), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(v.id("tasks")),
  handler: async (ctx, { workflow, paginationOpts }) => {
    const result = await ctx.db.query("tasks")
      .withIndex("by_workflow", (q) => q.eq("workflow", workflow))
      .order("asc")
      .paginate(paginationOpts)
    return { ...result, page: result.page.map((task) => task._id) }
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

/** The host must authorize the move before calling, including when the reply names a running step. */
export const moveTo = mutation({
  args: { workflow: v.string(), task: v.id("tasks"), step: v.string() },
  returns: v.union(v.null(), v.object({ status: v.literal("active"), step: v.string() })),
  handler: async (ctx, args) => {
    const maybeRunningStep = await runEngine(ctx, Engine.moveTo(args))
    return Option.isSome(maybeRunningStep) ? { status: "active" as const, step: maybeRunningStep.value } : null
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
    const arrivalEvents = arrivalEventsOf(graph)
    const where: Record<string, Value> = typeof args.where === "object" && args.where !== null ? args.where : {}
    const matches = (fields: Record<string, Value>) => Object.entries(where).every(([field, value]) => compareValues(fields[field], value) === 0)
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
              : Option.toArray(placeOfLine({ graph, line: at.line }))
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
    return { workflow, id: row._id, version: row.version, generation: row.timerGeneration }
  },
})

/** Insert a snapshot atomically, without replaying events or starting any work. */
export const importTask = mutation({
  args: { ...migrationArgs, owner: migrationOwnerValidator },
  returns: v.id("tasks"),
  handler: async (ctx, args) => {
    const { owner, ...snapshot } = args
    const { workflow, sourceId, key = sourceId, startedBy, at, enteredAt, createdAt, notes } = snapshot
    const row = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", workflow)).unique()
    if (row === null || !workflow.trim() || workflow !== owner.workflow || row._id !== owner.id || row.version !== owner.version || row.timerGeneration !== owner.generation) {
      throw new ConvexError("Invalid or stale migration owner")
    }
    if (row.paused !== true) throw new ConvexError("Migration requires a paused workflow")
    for (const budget of ["agents", "cpu", "none"] as const) {
      const running = await ctx.db.query("stepRuns").withIndex("by_workflow_budget_status", (q) =>
        q.eq("workflow", workflow).eq("budget", budget).eq("status", "running"),
      ).first()
      if (running !== null) throw new ConvexError("Migration requires a quiescent workflow")
    }
    // Components are installed once per workflow. Even an orphan lease makes this destination unsafe.
    if (await ctx.db.query("leases").first() !== null) throw new ConvexError("Migration requires a lease-free component")
    const sources = [sourceId, ...(snapshot.sourceKeys ?? [])]
    if (!key.trim() || sources.some((id) => !id.trim()) || new Set(sources).size !== sources.length) {
      throw new ConvexError("Invalid migration source identity")
    }
    const canonical = JSON.stringify(convexToJson(snapshot))
    const receipt = await ctx.db.query("taskImports").withIndex("by_key", (q) => q.eq("workflow", workflow).eq("key", key)).unique()
    if (receipt !== null) {
      const task = await ctx.db.get(receipt.task)
      if (task?.workflow !== workflow || receipt.snapshot !== canonical) throw new ConvexError("Conflicting migration snapshot")
      return task._id
    }
    for (const id of sources) {
      const prior = await ctx.db.query("importSources").withIndex("by_source", (q) => q.eq("workflow", workflow).eq("sourceId", id)).first()
      if (prior !== null) throw new ConvexError("Conflicting migration source identity")
    }

    const graph = row.graph
    const event = graph.events.find((candidate) => candidate.id === startedBy)
    if (event?.kind !== "task" && event?.kind !== "request" && event?.kind !== "list") throw new ConvexError("Invalid migration arrival event")
    const listedAs = event.kind === "list" ? { event: startedBy, key } : undefined
    if (event.kind === "list") {
      if (args.fields?.[event.key] !== key) throw new ConvexError("Invalid migration list key")
      const listed = await ctx.db.query("tasks").withIndex("by_listed", (q) =>
        q.eq("workflow", workflow).eq("listedAs.event", startedBy).eq("listedAs.key", key),
      ).first()
      if (listed !== null) throw new ConvexError("Existing list task")
    }
    if (![enteredAt, createdAt ?? enteredAt, ...notes.map((note) => note.at)].every(Number.isFinite)) throw new ConvexError("Invalid migration timestamp")
    let place: string
    let resumeFrom: { step: string; place: string } | undefined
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
        resumeFrom = { step: at.step, place }
        place = `step:${at.step}`
      }
    }
    const { travelled = [], priorFailures = 0, notBefore } = snapshot
    if (new Set(travelled.map((entry) => entry.line)).size !== travelled.length) throw new ConvexError("Duplicate migration traversal")
    for (const { line, times } of travelled) {
      const limit = graph.lines.find((candidate) => candidate.id === line)?.limit
      if (!limit || !Number.isSafeInteger(times) || times < 0 || times > limit.times) throw new ConvexError("Invalid migration traversal")
    }
    if (priorFailures !== 0 || notBefore !== undefined) {
      const next = graph.steps.find((step) => step.id === resumeFrom?.step || inputPlacesOf(graph, step.id).includes(place))
      if (!next || next.kind === "workflow" || !Number.isSafeInteger(priorFailures) || priorFailures < 0 ||
        (next.retries !== undefined && priorFailures >= next.retries.limit) || (notBefore !== undefined && !Number.isFinite(notBefore))) {
        throw new ConvexError("Invalid migration retry checkpoint")
      }
    }
    const ordered = notes.map(({ ordinal, ...note }, index) => ({ ordinal: ordinal ?? index, note }))
    if (ordered.some(({ ordinal }) => !Number.isSafeInteger(ordinal) || ordinal < 0)) throw new ConvexError("Invalid note ordinal")
    ordered.sort((a, b) => a.note.at - b.note.at || a.ordinal - b.ordinal)
    const task = await ctx.db.insert("tasks", {
      workflow, fields: args.fields, files: args.files ?? [],
      ...(listedAs === undefined ? {} : { listedAs }),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(endedAs === undefined ? {} : { endedAs }),
    })
    await ctx.db.insert("flows", {
      workflow, task, startedBy, place, enteredAt,
      ...(resumeFrom === undefined ? {} : { resumeFrom }),
      ...(travelled.length === 0 ? {} : { travelled }),
      ...(priorFailures === 0 ? {} : { priorFailures }),
      ...(notBefore === undefined ? {} : { notBefore }),
    })
    for (const { note } of ordered) await ctx.db.insert("taskNotes", { task, ...note })
    await ctx.db.insert("taskImports", { workflow, key, task, snapshot: canonical })
    for (const id of sources) await ctx.db.insert("importSources", { workflow, sourceId: id, task })
    return task
  },
})
