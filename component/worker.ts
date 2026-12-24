import { v } from "convex/values"
import { Option } from "effect"
import { modelChoiceValidator } from "../src/model-selection"
import { outsideFailureValidator, skippedOtherValidator, stepMeasurementsValidator, taskFileValidator, taskNoteValidator } from "../src/graph"
import { internal } from "./_generated/api"
import { internalMutation, mutation, query } from "./_generated/server"
import * as Engine from "./engine"
import { runEngine } from "./runEngine"

const offeredStep = { workflow: v.string(), step: v.string(), drainOnly: v.optional(v.boolean()) }

/** Takes the task that has waited longest in front of any of the given steps whose workflow budget has room, or null. */
export const take = mutation({
  args: {
    worker: v.string(),
    steps: v.array(v.object({ ...offeredStep, modelChoice: v.optional(modelChoiceValidator) })),
    leaseMs: v.number(),
  },
  returns: v.union(
    v.null(),
    v.object({
      run: v.id("stepRuns"),
      workflow: v.string(),
      step: v.string(),
      task: v.object({ id: v.id("tasks"), fields: v.any(), files: v.array(taskFileValidator), notes: v.array(taskNoteValidator) }),
      lastFingerprint: v.optional(v.string()),
      modelChoice: v.optional(modelChoiceValidator),
    }),
  ),
  handler: async (ctx, args) => {
    const maybeTaken = await runEngine(ctx, Engine.take(args))
    return Option.getOrNull(maybeTaken)
  },
})

/** Reports a step's end state, with the task's new fields and files when the step changed them. */
export const complete = mutation({
  args: {
    run: v.id("stepRuns"),
    workflow: v.string(),
    endState: v.string(),
    fields: v.optional(v.any()),
    files: v.optional(v.array(taskFileValidator)),
    measurements: v.optional(stepMeasurementsValidator),
    note: v.optional(v.string()),
    /** From a step that syncs a declared item list: every item on it, as encoded task fields. */
    listed: v.optional(v.array(v.any())),
    /** Writes to other tasks the workforce could not apply, each with why. */
    skippedOthers: v.optional(v.array(skippedOtherValidator)),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(
      ctx,
      Engine.complete({
        run: args.run,
        workflow: args.workflow,
        endState: args.endState,
        fields: Option.fromNullishOr(args.fields),
        files: Option.fromNullishOr(args.files),
        measurements: Option.fromNullishOr(args.measurements),
        note: Option.fromNullishOr(args.note),
        listed: Option.fromNullishOr(args.listed),
        skippedOthers: args.skippedOthers ?? [],
      }),
    )
    return null
  },
})

/** Reports a failed run; `outside` when an outside service failed it, so it is no try (`Engine.fail`). */
export const fail = mutation({
  args: { run: v.id("stepRuns"), error: v.string(), measurements: v.optional(stepMeasurementsValidator), outside: v.optional(outsideFailureValidator) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(
      ctx,
      Engine.fail({ run: args.run, error: args.error, measurements: Option.fromNullishOr(args.measurements), outside: Option.fromNullishOr(args.outside) }),
    )
    return null
  },
})

export const heartbeat = mutation({
  args: { run: v.id("stepRuns"), leaseMs: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.heartbeat(args))
    return null
  },
})

/** Managed workers also need retry promotion when no machine launcher is installed. */
export const releaseRetries = internalMutation({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, { workflow }): Promise<null> => {
    if (await runEngine(ctx, Engine.releaseRetries(workflow))) {
      await ctx.scheduler.runAfter(0, internal.worker.releaseRetries, { workflow })
    } else {
      await ctx.scheduler.runAfter(0, internal.workflows.advance, { workflow })
    }
    return null
  },
})

export const expireLease = internalMutation({
  args: { run: v.id("stepRuns") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.expireLease(args))
    return null
  },
})

/** When the task `take` would give entered its queue, or null; read inside the workforce's `take` transaction. */
export const oldestTakeable = mutation({
  args: { steps: v.array(v.object(offeredStep)) },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, args) => Option.getOrNull(await runEngine(ctx, Engine.oldestTakeable(args))),
})

/** Which step a run is of, its task, and whether it is still running; the workforce reads it to check the step's access. */
export const runOf = query({
  args: { run: v.string() },
  returns: v.union(v.null(), v.object({
    workflow: v.string(), step: v.string(), task: v.id("tasks"), status: v.string(), modelChoice: v.optional(modelChoiceValidator),
  })),
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("stepRuns", args.run)
    const run = id === null ? null : await ctx.db.get(id)
    if (run === null) return null
    // A delayed scheduler must not extend the window in which a worker can use the account.
    const leased = run.status === "running" && run.modelChoice !== undefined
    const lease = leased ? await ctx.db.query("leases").withIndex("by_run", q => q.eq("run", run._id)).unique() : null
    return {
      workflow: run.workflow, step: run.step, task: run.task,
      status: leased && (!lease || lease.expiresAt <= Date.now()) ? "expired" : run.status,
      ...(run.modelChoice && { modelChoice: run.modelChoice }),
    }
  },
})

/** Only the host launcher supplies live reservations, as part of its claim mutation. */
export const machineDemand = mutation({
  args: {
    workflow: v.string(),
    refreshOnly: v.optional(v.boolean()),
    confirm: v.optional(v.string()),
    live: v.array(v.object({ worker: v.string(), resource: v.string(), step: v.optional(v.string()), draining: v.optional(v.boolean()), proposed: v.optional(v.boolean()) })),
    available: v.array(v.object({ resource: v.string(), most: v.optional(v.number()), steps: v.array(v.string()) })),
  },
  returns: v.object({ start: v.array(v.string()), drain: v.array(v.string()), more: v.boolean() }),
  handler: (ctx, args) => runEngine(ctx, Engine.machineDemand(args)),
})
