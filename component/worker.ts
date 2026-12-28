import { type ObjectType, v } from "convex/values";
import { Option } from "effect";
import { affinityBranchValidator } from "../src/affinity-branch";
import { modelChoiceValidator } from "../src/model-selection";
import { isTrue, optionalField } from "../src/optional-field";
import { outsideFailureValidator, skippedOtherValidator, stepMeasurementsValidator, taskFileValidator, taskNoteValidator } from "../src/graph";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./_generated/server";
import * as Engine from "./engine";
import { runEngine } from "./runEngine";

const offeredStep = { workflow: v.string(), step: v.string(), drainOnly: v.optional(v.boolean()) };
const offeredStepOf = (offered: ObjectType<typeof offeredStep>) => ({
  workflow: offered.workflow,
  step: offered.step,
  drainOnly: isTrue(Option.fromUndefinedOr(offered.drainOnly)),
});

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
      affinityBranch: v.optional(affinityBranchValidator),
    }),
  ),
  handler: async (ctx, args) => {
    const steps = args.steps.map((step) => ({ ...offeredStepOf(step), maybeModelChoice: Option.fromUndefinedOr(step.modelChoice) }));
    const maybeTaken = await runEngine(ctx, Engine.take({ worker: args.worker, steps, leaseMs: args.leaseMs }));
    if (Option.isNone(maybeTaken)) return;
    const { maybeModelChoice, maybeLastFingerprint, maybeAffinityBranch, ...taken } = maybeTaken.value;
    return {
      ...taken,
      ...optionalField("modelChoice", maybeModelChoice),
      ...optionalField("lastFingerprint", maybeLastFingerprint),
      ...optionalField("affinityBranch", maybeAffinityBranch),
    };
  },
});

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
        maybeFields: Option.fromNullishOr(args.fields),
        maybeFiles: Option.fromUndefinedOr(args.files),
        maybeMeasurements: Option.fromUndefinedOr(args.measurements),
        maybeNote: Option.fromUndefinedOr(args.note),
        maybeListed: Option.fromUndefinedOr(args.listed),
        skippedOthers: Option.getOrElse(Option.fromUndefinedOr(args.skippedOthers), () => []),
      }),
    );
  },
});

/** Reports a failed run; `outside` when an outside service failed it, so it is no try (`Engine.fail`). */
export const fail = mutation({
  args: { run: v.id("stepRuns"), error: v.string(), measurements: v.optional(stepMeasurementsValidator), outside: v.optional(outsideFailureValidator) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(
      ctx,
      Engine.fail({
        run: args.run,
        error: args.error,
        maybeMeasurements: Option.fromUndefinedOr(args.measurements),
        maybeOutside: Option.fromUndefinedOr(args.outside),
      }),
    );
  },
});

export const heartbeat = mutation({
  args: { run: v.id("stepRuns"), leaseMs: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.heartbeat(args));
  },
});

/** Managed workers also need retry promotion when no machine launcher is installed. */
export const releaseRetries = internalMutation({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, { workflow }): Promise<void> => {
    if (await runEngine(ctx, Engine.releaseRetries(workflow))) {
      await ctx.scheduler.runAfter(0, internal.worker.releaseRetries, { workflow });
    } else {
      await ctx.scheduler.runAfter(0, internal.workflows.advance, { workflow });
    }
  },
});

export const expireLease = internalMutation({
  args: { run: v.id("stepRuns") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.expireLease(args));
  },
});

/** When the task `take` would give entered its queue, or null; read inside the workforce's `take` transaction. */
export const oldestTakeable = mutation({
  args: { steps: v.array(v.object(offeredStep)) },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, args) => {
    const maybeEnteredAt = await runEngine(ctx, Engine.oldestTakeable({ steps: args.steps.map(offeredStepOf) }));
    if (Option.isNone(maybeEnteredAt)) return;
    return maybeEnteredAt.value;
  },
});

/** Which step a run is of, its task, and whether it is still running; the workforce reads it to check the step's access. */
export const runOf = query({
  args: { run: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      workflow: v.string(),
      step: v.string(),
      task: v.id("tasks"),
      status: v.string(),
      modelChoice: v.optional(modelChoiceValidator),
    }),
  ),
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("stepRuns", args.run));
    const maybeRun = Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeRun)) return;
    const run = maybeRun.value;
    const maybeModelChoice = Option.fromUndefinedOr(run.modelChoice);
    // A delayed scheduler must not extend the window in which a worker can use the account.
    const leased = run.status === "running" && Option.isSome(maybeModelChoice);
    const holdsLease =
      !leased ||
      Option.exists(
        Option.fromNullOr(
          await ctx.db
            .query("leases")
            .withIndex("by_run", (q) => q.eq("run", run._id))
            .unique(),
        ),
        (lease) => lease.expiresAt > Date.now(),
      );
    return {
      workflow: run.workflow,
      step: run.step,
      task: run.task,
      status: holdsLease ? run.status : "expired",
      ...optionalField("modelChoice", maybeModelChoice),
    };
  },
});

/** Only the host launcher supplies live reservations, as part of its claim mutation. */
export const machineDemand = mutation({
  args: {
    workflow: v.string(),
    refreshOnly: v.optional(v.boolean()),
    confirm: v.optional(v.string()),
    live: v.array(
      v.object({
        worker: v.string(),
        resource: v.string(),
        step: v.optional(v.string()),
        draining: v.optional(v.boolean()),
        proposed: v.optional(v.boolean()),
      }),
    ),
    available: v.array(v.object({ resource: v.string(), most: v.optional(v.number()), steps: v.array(v.string()) })),
  },
  returns: v.object({ start: v.array(v.string()), drain: v.array(v.string()), more: v.boolean() }),
  handler: (ctx, args) =>
    runEngine(
      ctx,
      Engine.machineDemand({
        workflow: args.workflow,
        refreshOnly: isTrue(Option.fromUndefinedOr(args.refreshOnly)),
        maybeConfirm: Option.fromUndefinedOr(args.confirm),
        live: args.live.map((row) => ({
          worker: row.worker,
          resource: row.resource,
          maybeStep: Option.fromUndefinedOr(row.step),
          draining: isTrue(Option.fromUndefinedOr(row.draining)),
          proposed: isTrue(Option.fromUndefinedOr(row.proposed)),
        })),
        available: args.available.map((row) => ({ resource: row.resource, maybeMost: Option.fromUndefinedOr(row.most), steps: row.steps })),
      }),
    ),
});
