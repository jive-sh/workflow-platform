import { paginationOptsValidator } from "convex/server"
import { v } from "convex/values"
import { Option } from "effect"
import { inputPlacesOf, placeOfLine, placeRefValidator } from "../src/graph"
import type { Doc } from "./_generated/dataModel"
import { type QueryCtx, query } from "./_generated/server"
import { notesOf } from "./notes"

/** The latest thing said about a task, by a step or by a call that sent it back, or undefined when nothing has been. */
const latestNoteOf = async (ctx: QueryCtx, task: Doc<"tasks">): Promise<string | undefined> => {
  const runs = await ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
  const left = await ctx.db.query("taskNotes").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
  return notesOf({ task, runs, left }).at(-1)?.note
}

/** Queue order, the order a step takes its tasks in: longest waiting first, the earlier-made flow first on a tie. */
const inQueueOrder = (a: Doc<"flows">, b: Doc<"flows">) => a.enteredAt - b.enteredAt || a._creationTime - b._creationTime

/**
 * One page of every task waiting in front of a step, across all the lines into it, in the order the step takes them.
 * The cursor is the queue position (`enteredAt` and creation time) of the last task of the page before.
 */
const pageInFrontOf = async (
  ctx: QueryCtx,
  input: { readonly workflow: Doc<"workflows">; readonly step: string; readonly numItems: number; readonly cursor: string | null },
) => {
  if (!input.workflow.graph.steps.some((step) => step.id === input.step)) throw new Error(`workflow ${input.workflow.name} has no step ${input.step}`)
  const parts = input.cursor === null || input.cursor === "" ? null : input.cursor.split(":").map(Number)
  if (parts !== null && (parts.length !== 2 || parts.some((part) => !Number.isFinite(part)))) throw new Error(`invalid cursor ${input.cursor}`)
  const after = parts === null ? null : { enteredAt: parts[0]!, creationTime: parts[1]! }
  const wanted = input.numItems + 1
  const flows: Array<Doc<"flows">> = []
  for (const place of inputPlacesOf(input.workflow.graph, input.step)) {
    if (after === null) {
      flows.push(...(await ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow.name).eq("place", place)).take(wanted)))
      continue
    }
    const { enteredAt, creationTime } = after
    flows.push(
      ...(await ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) =>
          q.eq("workflow", input.workflow.name).eq("place", place).eq("enteredAt", enteredAt).gt("_creationTime", creationTime),
        )
        .take(wanted)),
      ...(await ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow.name).eq("place", place).gt("enteredAt", enteredAt))
        .take(wanted)),
    )
  }
  const sorted = flows.sort(inQueueOrder)
  const page = sorted.slice(0, input.numItems)
  const last = page.at(-1)
  return {
    page,
    isDone: sorted.length <= input.numItems,
    continueCursor: last === undefined ? (input.cursor ?? "") : `${last.enteredAt}:${last._creationTime}`,
  }
}

/**
 * The tasks at one place of a workflow, oldest first, a page at a time: waiting on a line (a line out of an end state
 * lists the tasks waiting at that end state, since they are its queue), waiting in front of a step on any line into it
 * (in the order the step takes them), in a step, or at an end state. A task in a step comes with the run that holds
 * it, and every task with the latest note a step left on it.
 */
export const tasksAt = query({
  args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(
      v.object({
        task: v.id("tasks"),
        fields: v.any(),
        startedBy: v.string(),
        enteredAt: v.number(),
        note: v.optional(v.string()),
        run: v.optional(
          v.object({ worker: v.optional(v.string()), startedAt: v.number(), call: v.number(), heartbeatAt: v.optional(v.number()) }),
        ),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const workflow = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique()
    if (workflow === null) throw new Error(`workflow ${args.workflow} is not registered`)
    const asked = args.place
    let place = ""
    if ("line" in asked) {
      const maybePlace = placeOfLine({ graph: workflow.graph, line: asked.line })
      if (Option.isNone(maybePlace)) throw new Error(`workflow ${args.workflow} has no line ${asked.line}`)
      place = maybePlace.value
    } else if ("step" in asked) {
      place = `step:${asked.step}`
    } else if ("end" in asked) {
      place = `end:${asked.end}`
    }
    const result =
      "inFrontOf" in asked
        ? await pageInFrontOf(ctx, { workflow, step: asked.inFrontOf, numItems: args.paginationOpts.numItems, cursor: args.paginationOpts.cursor })
        : await ctx.db
            .query("flows")
            .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", args.workflow).eq("place", place))
            .order("asc")
            .paginate(args.paginationOpts)
    const page = []
    for (const flow of result.page) {
      const task = await ctx.db.get(flow.task)
      if (task === null) continue
      const run = flow.place.startsWith("step:")
        ? await ctx.db.query("stepRuns").withIndex("by_flow_status", (q) => q.eq("flow", flow._id).eq("status", "running")).unique()
        : null
      const lease = run === null ? null : await ctx.db.query("leases").withIndex("by_run", (q) => q.eq("run", run._id)).unique()
      const note = await latestNoteOf(ctx, task)
      page.push({
        task: task._id,
        fields: task.fields,
        startedBy: flow.startedBy,
        enteredAt: flow.enteredAt,
        ...(note !== undefined ? { note } : {}),
        ...(run !== null
          ? {
              run: {
                startedAt: run.startedAt,
                call: run.call,
                ...(run.worker !== undefined ? { worker: run.worker } : {}),
                ...(lease !== null ? { heartbeatAt: lease.heartbeatAt } : {}),
              },
            }
          : {}),
      })
    }
    return { page, isDone: result.isDone, continueCursor: result.continueCursor }
  },
})
