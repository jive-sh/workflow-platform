import { v } from "convex/values"
import { internalMutation } from "./_generated/server"
import * as Engine from "./engine"
import { runEngine } from "./runEngine"

/**
 * A timer event fired: it brings a new task with the event's fields into its workflow, and schedules its next firing. A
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
