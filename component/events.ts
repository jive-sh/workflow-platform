import { v } from "convex/values"
import { internalMutation } from "./_generated/server"
import * as Engine from "./engine"
import { runEngine } from "./runEngine"

/**
 * A timer event fired: it schedules its next firing and, as a mutation of its own, the turn it brings (`timerTurn`). A
 * tick of a registration since replaced or removed (another `generation`, or none) stops.
 */
export const timerTick = internalMutation({
  args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.timerFired(args))
    return null
  },
})

/**
 * A timer's turn: a new task with the event's fields in its workflow. A mutation apart from the tick, so a turn that
 * fails (over its time limit on a loaded backend) costs that turn, never the timer.
 */
export const timerTurn = internalMutation({
  args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.timerTurn(args))
    return null
  },
})
