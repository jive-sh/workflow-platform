import { deleteReview } from "./review"
import { paginationOptsValidator } from "convex/server"
import { v } from "convex/values"
import { retentionOf } from "../src/graph"
import { internal } from "./_generated/api"
import type { Id } from "./_generated/dataModel"
import { action, type ActionCtx, internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server"
import { PRUNE_EVERY_MS } from "./store"

/**
 * RETENTION: once a day each workflow deletes the records it no longer keeps (`retentionOf` in `graph.ts`, where what
 * it keeps is written down). A pass pages through the records in transactions of its own, so keeping a step's newest
 * 10,000 runs never reads them in one, and deletes in batches.
 */

const PAGE = 500
const passValidator = v.object({ runs: v.number(), turnTasks: v.number() })

/** One page of a step's runs, newest first: what a pass needs to judge each. */
export const runsPage = internalQuery({
  args: { workflow: v.string(), step: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", args.workflow).eq("step", args.step))
      .order("desc")
      .paginate(args.paginationOpts)
    return { ...page, page: page.page.map((run) => ({ run: run._id, status: run.status, endedAt: run.endedAt ?? null })) }
  },
})

/** One page of the flows waiting at a place, newest first, with the event that started each. */
export const flowsPage = internalQuery({
  args: { workflow: v.string(), place: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("flows")
      .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", args.workflow).eq("place", args.place))
      .order("desc")
      .paginate(args.paginationOpts)
    return { ...page, page: page.page.map((flow) => ({ task: flow.task, startedBy: flow.startedBy, enteredAt: flow.enteredAt })) }
  },
})

/** The graph a pass judges by, or null for a workflow not registered. */
export const graphOf = internalQuery({
  args: { workflow: v.string() },
  handler: async (ctx, args) => (await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique())?.graph ?? null,
})

const deleteRunRow = async (ctx: MutationCtx, run: Id<"stepRuns">) => {
  const lease = await ctx.db.query("leases").withIndex("by_run", (q) => q.eq("run", run)).unique()
  if (lease !== null) await ctx.db.delete(lease._id)
  await deleteReview(ctx, run)
  await ctx.db.delete(run)
}

/**
 * Deletes these runs where each still qualifies: over, ended before `before`, and of a task that has ended. A run's
 * note stays on its task, as a task note at the time the run ended, so the task's history keeps what it said.
 */
export const deleteRuns = internalMutation({
  args: { runs: v.array(v.id("stepRuns")), before: v.number() },
  returns: v.number(),
  handler: async (ctx, args) => {
    let deleted = 0
    for (const id of args.runs) {
      const run = await ctx.db.get(id)
      if (run === null || run.status === "running" || run.endedAt === undefined || run.endedAt >= args.before) continue
      const task = await ctx.db.get(run.task)
      if (task !== null && task.endedAs === undefined) continue
      if (task !== null && run.note !== undefined) await ctx.db.insert("taskNotes", { task: task._id, note: run.note, at: run.endedAt, step: run.step })
      await deleteRunRow(ctx, id)
      deleted += 1
    }
    return deleted
  },
})

/** Deletes these turn tasks where each still qualifies (ended, a timer made it), with their flows, runs and notes. */
export const deleteTurnTasks = internalMutation({
  args: { workflow: v.string(), tasks: v.array(v.id("tasks")) },
  returns: v.object({ tasks: v.number(), runs: v.number() }),
  handler: async (ctx, args) => {
    const workflow = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique()
    const timers = new Set((workflow?.graph.events ?? []).filter((event) => event.kind === "timer").map((event) => event.id))
    let tasks = 0
    let runs = 0
    for (const id of args.tasks) {
      const task = await ctx.db.get(id)
      if (task === null || task.endedAs === undefined) continue
      const flows = await ctx.db.query("flows").withIndex("by_task_started_by", (q) => q.eq("task", id)).collect()
      if (!flows.some((flow) => timers.has(flow.startedBy))) continue
      for (const flow of flows) {
        for (const row of await ctx.db.query("subWorkflowTasks").withIndex("by_flow_entry", (q) => q.eq("flow", flow._id)).collect()) await ctx.db.delete(row._id)
        await ctx.db.delete(flow._id)
      }
      for (const run of await ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", id)).collect()) {
        await deleteRunRow(ctx, run._id)
        runs += 1
      }
      for (const note of await ctx.db.query("taskNotes").withIndex("by_task", (q) => q.eq("task", id)).collect()) await ctx.db.delete(note._id)
      await ctx.db.delete(id)
      tasks += 1
    }
    return { tasks, runs }
  },
})

/** Records a pass on its workflow and schedules the next, a day on. */
export const recordPass = internalMutation({
  args: { workflow: v.string(), at: v.number(), runs: v.number(), turnTasks: v.number(), scheduleNext: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const workflow = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique()
    if (workflow === null) return null
    const pruning = args.scheduleNext ? { pruning: await ctx.scheduler.runAfter(PRUNE_EVERY_MS, internal.retention.scheduledPass, { workflow: args.workflow }) } : {}
    await ctx.db.patch(workflow._id, { lastPruned: { at: args.at, runs: args.runs, turnTasks: args.turnTasks }, ...pruning })
    return null
  },
})

/** Pages through `page` newest first, passing on every item after the newest `keep` that `qualifies`, in batches. */
const pastTheNewest = async <Item>(input: {
  readonly page: (cursor: string | null) => Promise<{ readonly page: ReadonlyArray<Item>; readonly isDone: boolean; readonly continueCursor: string }>
  readonly keep: number
  readonly qualifies: (item: Item) => boolean
  readonly remove: (items: ReadonlyArray<Item>) => Promise<void>
}) => {
  let seen = 0
  let cursor: string | null = null
  while (true) {
    const page = await input.page(cursor)
    const past = page.page.filter((_, index) => seen + index >= input.keep).filter(input.qualifies)
    seen += page.page.length
    if (past.length > 0) await input.remove(past)
    if (page.isDone) return
    cursor = page.continueCursor
  }
}

/** One pass over a workflow at `now`: its steps' runs, then its turn tasks, each as what it keeps says. */
const passOver = async (ctx: ActionCtx, input: { readonly workflow: string; readonly now: number }) => {
  const graph = await ctx.runQuery(internal.retention.graphOf, { workflow: input.workflow })
  if (graph === null) return { runs: 0, turnTasks: 0 }
  const beforeOf = (days: number) => input.now - days * 24 * 60 * 60 * 1000
  let runs = 0
  let turnTasks = 0
  for (const step of graph.steps.filter((candidate) => candidate.kind !== "workflow")) {
    const keeps = retentionOf(graph, step.id)
    const before = beforeOf(keeps.days)
    await pastTheNewest({
      page: (cursor) => ctx.runQuery(internal.retention.runsPage, { workflow: input.workflow, step: step.id, paginationOpts: { numItems: PAGE, cursor } }),
      keep: keeps.keepAtLeastRuns,
      qualifies: (run) => run.status !== "running" && run.endedAt !== null && run.endedAt < before,
      remove: async (past) => {
        runs += await ctx.runMutation(internal.retention.deleteRuns, { runs: past.map((run) => run.run), before })
      },
    })
  }
  const timers = new Set(graph.events.filter((event) => event.kind === "timer").map((event) => event.id))
  if (timers.size > 0) {
    const keeps = retentionOf(graph, null)
    const before = beforeOf(keeps.days)
    for (const end of graph.endStates) {
      await pastTheNewest({
        page: async (cursor) => {
          const page = await ctx.runQuery(internal.retention.flowsPage, { workflow: input.workflow, place: `end:${end}`, paginationOpts: { numItems: PAGE, cursor } })
          // Only turn tasks count towards the newest kept at their end state.
          return { ...page, page: page.page.filter((flow) => timers.has(flow.startedBy)) }
        },
        keep: keeps.keepAtLeastRuns,
        qualifies: (flow) => flow.enteredAt < before,
        remove: async (past) => {
          const gone = await ctx.runMutation(internal.retention.deleteTurnTasks, { workflow: input.workflow, tasks: past.map((flow) => flow.task) })
          turnTasks += gone.tasks
          runs += gone.runs
        },
      })
    }
  }
  return { runs, turnTasks }
}

/** The daily pass, which schedules the next. */
export const scheduledPass = internalAction({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const at = Date.now()
    const pass = await passOver(ctx, { workflow: args.workflow, now: at })
    await ctx.runMutation(internal.retention.recordPass, { workflow: args.workflow, at, ...pass, scheduleNext: true })
    return null
  },
})

/** A pass now, or as if at `now`; the workforce exposes it, and tests pass a `now` days ahead. */
export const pruneNow = action({
  args: { workflow: v.string(), now: v.optional(v.number()) },
  returns: passValidator,
  handler: async (ctx, args) => {
    const at = args.now ?? Date.now()
    const pass = await passOver(ctx, { workflow: args.workflow, now: at })
    await ctx.runMutation(internal.retention.recordPass, { workflow: args.workflow, at, ...pass, scheduleNext: false })
    return pass
  },
})
