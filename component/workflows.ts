import { ConvexError, v } from "convex/values"
import { Option } from "effect"
import { budgetsValidator, graphValidator, workforceHooksValidator, workflowPackageValidator } from "../src/graph"
import { mutation, query } from "./_generated/server"
import * as Engine from "./engine"
import { runEngine } from "./runEngine"
import { admissionPlaces, inProgressTasks, runLimitsOf } from "./admission"

/**
 * Registers a workflow, or replaces its graph and the package it comes from; tasks already in it keep their places. Its
 * budgets stay as they were.
 */
export const register = mutation({
  args: { graph: graphValidator, hooks: v.optional(workforceHooksValidator), package: v.optional(workflowPackageValidator) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.register({ graph: args.graph, hooks: Option.fromNullishOr(args.hooks), package: Option.fromNullishOr(args.package) }))
    return null
  },
})

export const setBudgets = mutation({
  args: { workflow: v.string(), budgets: budgetsValidator },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.setBudgets(args))
    return null
  },
})

/** Overrides the workflow-wide cap, or restores the workflow definition with null. */
export const setRunLimit = mutation({
  args: { workflow: v.string(), limit: v.union(v.number(), v.null()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.limit !== null && (!Number.isSafeInteger(args.limit) || args.limit < 1)) {
      throw new ConvexError({ tag: "InvalidRunLimit", message: "The run limit must be a whole number of at least 1." })
    }
    await runEngine(ctx, Engine.setRunLimit(args))
    return null
  },
})

/**
 * The graph a workflow runs now, with its `version` (the one every new step run records), its budgets and the package
 * its registration said it comes from (absent when it named none); null if not registered.
 */
export const get = query({
  args: { workflow: v.string() },
  returns: v.union(
    v.null(),
    v.object({ graph: graphValidator, version: v.string(), budgets: budgetsValidator, package: v.optional(workflowPackageValidator) }),
  ),
  handler: async (ctx, args) => {
    const workflow = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique()
    if (workflow === null) return null
    return { graph: workflow.graph, version: workflow.version, budgets: workflow.budgets, ...(workflow.package !== undefined ? { package: workflow.package } : {}) }
  },
})

/**
 * The number of tasks at every place of a workflow: on each line, in each step, at each end state. A line out of an
 * end state counts the tasks waiting at that end state, since they are its queue.
 */
export const counts = query({
  args: { workflow: v.string() },
  returns: v.object({
    lines: v.array(v.object({ line: v.string(), tasks: v.number() })),
    steps: v.array(v.object({ step: v.string(), tasks: v.number() })),
    ends: v.array(v.object({ end: v.string(), tasks: v.number() })),
    budgets: v.object({ agents: v.object({ inUse: v.number(), limit: v.number() }), cpu: v.object({ inUse: v.number(), limit: v.number() }) }),
    runLimit: v.object({
      inProgress: v.number(), limit: v.union(v.number(), v.null()), overridden: v.boolean(),
      per: v.union(v.object({ field: v.string(), limit: v.number() }), v.null()),
    }),
  }),
  handler: async (ctx, args) => {
    const workflow = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", args.workflow)).unique()
    if (workflow === null) throw new Error(`workflow ${args.workflow} is not registered`)
    const flows = await ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", args.workflow)).collect()
    const tasksAt = (place: string) => flows.filter((flow) => flow.place === place).length
    const running = (budget: "agents" | "cpu") =>
      ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", args.workflow).eq("budget", budget).eq("status", "running"))
        .collect()
    return {
      lines: workflow.graph.lines.map((line) => ({
        line: line.id,
        tasks: "end" in line.from ? tasksAt(`end:${line.from.end}`) : "end" in line.to ? 0 : tasksAt(`line:${line.id}`),
      })),
      steps: workflow.graph.steps.map((step) => ({ step: step.id, tasks: tasksAt(`step:${step.id}`) })),
      ends: workflow.graph.endStates.map((end) => ({ end, tasks: tasksAt(`end:${end}`) })),
      runLimit: { ...runLimitsOf(workflow), inProgress: inProgressTasks(admissionPlaces(workflow.graph), flows).size },
      budgets: {
        agents: { inUse: (await running("agents")).length, limit: workflow.budgets.agents },
        cpu: { inUse: (await running("cpu")).length, limit: workflow.budgets.cpu },
      },
    }
  },
})


/** Deletes a workflow with all its tasks and records. Tasks of its sub-workflows stay in their own workflows. */
export const remove = mutation({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.remove(args))
    return null
  },
})
