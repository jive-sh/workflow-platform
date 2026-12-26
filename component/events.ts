import { type ObjectType, v } from "convex/values";
import { Option } from "effect";
import { internalMutation, mutation, query } from "./_generated/server";
import * as Engine from "./engine";
import { runEngine } from "./runEngine";

const turnArgs = { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) };
const turnOf = (args: ObjectType<typeof turnArgs>): Engine.TimerTurn => ({
  workflow: args.workflow,
  event: args.event,
  maybeGeneration: Option.fromUndefinedOr(args.generation),
});

/**
 * A timer event fired: it schedules its next firing and, as a mutation of its own, the turn it brings (`timerTurn`). A
 * tick of a registration since replaced or removed (another `generation`, or none) stops.
 */
export const timerTick = internalMutation({
  args: turnArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.timerFired(turnOf(args)));
  },
});

/**
 * A timer's turn: a new task with the event's fields in its workflow. A mutation apart from the tick, so a turn that
 * fails (over its time limit on a loaded backend) costs that turn, never the timer.
 */
export const timerTurn = internalMutation({
  args: turnArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.timerTurn(turnOf(args)));
  },
});

/** The workforce admitted a timer's turn (`timerTurnDue`): its task starts, unless the registration was replaced since. */
export const startTimerTurn = mutation({
  args: turnArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.startTimerTurn(turnOf(args)));
  },
});

/** The workforce refused a timer's turn (`timerTurnDue`): no task starts, and the turn is kept as skipped with `reason`. */
export const refuseTimerTurn = mutation({
  args: { ...turnArgs, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.refuseTimerTurn({ ...turnOf(args), reason: args.reason }));
  },
});

/** Each timer event of a workflow whose newest turns started no task: why, when, and how many in a row. */
export const skippedTimerTurns = query({
  args: { workflow: v.string() },
  returns: v.array(v.object({ event: v.string(), reason: v.string(), at: v.number(), skipped: v.number() })),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("skippedTimerTurns")
      .withIndex("by_workflow_event", (q) => q.eq("workflow", args.workflow))
      .collect();
    return rows.map((row) => ({ event: row.event, reason: row.reason, at: row.at, skipped: row.skipped }));
  },
});
