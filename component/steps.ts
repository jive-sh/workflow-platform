import { paginationOptsValidator } from "convex/server"
import { v } from "convex/values"
import { query } from "./_generated/server"
import type { Doc } from "./_generated/dataModel"
import { noSpend, skippedOtherValidator, type StepSpend, stepSpendValidator, taskFileValidator } from "../src/graph"

const spreadValidator = v.object({ median: v.number(), p90: v.number() })

/** The nearest-rank percentile of `values`, or 0 when there are none. */
const percentile = (values: ReadonlyArray<number>, fraction: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!
}

const spreadOf = (values: ReadonlyArray<number>) => ({ median: percentile(values, 0.5), p90: percentile(values, 0.9) })

const tokensOf = (run: Doc<"stepRuns">) => run.spend.fresh + run.spend.cacheWrite + run.spend.cacheRead + run.spend.output

/**
 * One step's figures over the runs that started in `[since, until)`: how many runs, how they ended, what they spent,
 * and, per task (a task's runs added up, retries included), the spread of wall time, CPU and tokens over the tasks
 * whose runs have all finished.
 */
export const stepStats = query({
  args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) },
  returns: v.object({
    calls: v.number(),
    running: v.number(),
    failed: v.number(),
    endStates: v.array(v.object({ endState: v.string(), runs: v.number() })),
    spend: v.object({
      fresh: v.number(),
      cacheWrite: v.number(),
      cacheRead: v.number(),
      output: v.number(),
      requests: v.number(),
      costUsd: v.number(),
      compiles: v.number(),
    }),
    /** The wall time of the finished runs, added up, so it can be split across steps. */
    wallSeconds: v.number(),
    cpuSeconds: v.object({ own: v.number(), child: v.number() }),
    peakMemoryMb: v.number(),
    filesWritten: v.number(),
    agents: v.array(v.object({ agent: v.string(), runs: v.number() })),
    tasks: v.number(),
    perTask: v.object({ wallSeconds: spreadValidator, cpuSeconds: spreadValidator, tokens: spreadValidator }),
  }),
  handler: async (ctx, args) => {
    const until = args.until ?? Number.MAX_SAFE_INTEGER
    const runs = await ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", args.workflow).eq("step", args.step).gte("startedAt", args.since).lt("startedAt", until))
      .collect()
    const count = (what: (run: Doc<"stepRuns">) => string | undefined) => {
      const counts = new Map<string, number>()
      for (const run of runs) {
        const key = what(run)
        if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      return [...counts.entries()]
    }
    const sum = (what: (run: Doc<"stepRuns">) => number) => runs.reduce((total, run) => total + what(run), 0)

    const byTask = new Map<string, Array<Doc<"stepRuns">>>()
    for (const run of runs) byTask.set(run.task, [...(byTask.get(run.task) ?? []), run])
    const finishedTasks = [...byTask.values()].filter((taskRuns) => taskRuns.every((run) => run.endedAt !== undefined))
    const perTask = (what: (run: Doc<"stepRuns">) => number) => finishedTasks.map((taskRuns) => taskRuns.reduce((total, run) => total + what(run), 0))

    return {
      calls: runs.length,
      running: runs.filter((run) => run.status === "running").length,
      failed: runs.filter((run) => run.status === "failed").length,
      endStates: count((run) => run.endState).map(([endState, total]) => ({ endState, runs: total })),
      spend: {
        fresh: sum((run) => run.spend.fresh),
        cacheWrite: sum((run) => run.spend.cacheWrite),
        cacheRead: sum((run) => run.spend.cacheRead),
        output: sum((run) => run.spend.output),
        requests: sum((run) => run.spend.requests),
        costUsd: sum((run) => run.spend.costUsd),
        compiles: sum((run) => run.spend.compiles),
      },
      wallSeconds: sum((run) => (run.endedAt === undefined ? 0 : (run.endedAt - run.startedAt) / 1000)),
      cpuSeconds: { own: sum((run) => run.used.ownCpuSeconds), child: sum((run) => run.used.childCpuSeconds) },
      peakMemoryMb: runs.reduce((peak, run) => Math.max(peak, run.used.peakMemoryMb), 0),
      filesWritten: sum((run) => run.used.filesWritten),
      agents: count((run) => run.agent).map(([agent, total]) => ({ agent, runs: total })),
      tasks: byTask.size,
      perTask: {
        wallSeconds: spreadOf(perTask((run) => ((run.endedAt ?? run.startedAt) - run.startedAt) / 1000)),
        cpuSeconds: spreadOf(perTask((run) => run.used.ownCpuSeconds + run.used.childCpuSeconds)),
        tokens: spreadOf(perTask(tokensOf)),
      },
    }
  },
})

/**
 * What the tasks a parent's sub-workflow step created here spent, over their runs that started in `[since, until)`:
 * the parent's `stepStats` of a sub-workflow step reports this as its spend, since the step itself runs nothing.
 * `perParentTaskTokens` is the spread over the parent's tasks, each one's sub-workflow tasks added up. Spend of a
 * sub-workflow these tasks start in turn is recorded in that sub-workflow's component and not included.
 */
export const subWorkflowSpend = query({
  args: { parent: v.object({ workflow: v.string(), step: v.string() }), since: v.number(), until: v.optional(v.number()) },
  returns: v.object({ spend: stepSpendValidator, parentTasks: v.number(), perParentTaskTokens: spreadValidator }),
  handler: async (ctx, args) => {
    const until = args.until ?? Number.MAX_SAFE_INTEGER
    const tasks = await ctx.db
      .query("tasks")
      .withIndex("by_parent_step", (q) => q.eq("parent.workflow", args.parent.workflow).eq("parent.step", args.parent.step))
      .collect()
    let spend: StepSpend = noSpend
    const tokensByParentTask = new Map<string, number>()
    for (const task of tasks) {
      if (task.parent === undefined) continue
      const parentTask = task.parent.task
      const runs = await ctx.db.query("stepRuns").withIndex("by_task", (q) => q.eq("task", task._id)).collect()
      for (const run of runs.filter((candidate) => candidate.startedAt >= args.since && candidate.startedAt < until)) {
        spend = {
          fresh: spend.fresh + run.spend.fresh,
          cacheWrite: spend.cacheWrite + run.spend.cacheWrite,
          cacheRead: spend.cacheRead + run.spend.cacheRead,
          output: spend.output + run.spend.output,
          requests: spend.requests + run.spend.requests,
          costUsd: spend.costUsd + run.spend.costUsd,
          compiles: spend.compiles + run.spend.compiles,
        }
        tokensByParentTask.set(parentTask, (tokensByParentTask.get(parentTask) ?? 0) + tokensOf(run))
      }
    }
    return { spend, parentTasks: tokensByParentTask.size, perParentTaskTokens: spreadOf([...tokensByParentTask.values()]) }
  },
})

/**
 * One step's runs, newest first, a page at a time: those that started at or after `since` when given. Each run comes
 * with its task, which try it was, when it started and ended, how it ended, its agent, spend and transcripts.
 */
export const stepRuns = query({
  args: { workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(
      v.object({
        task: v.id("tasks"),
        call: v.number(),
        status: v.string(),
        startedAt: v.number(),
        endedAt: v.optional(v.number()),
        endState: v.optional(v.string()),
        error: v.optional(v.string()),
        agent: v.optional(v.string()),
        spend: stepSpendValidator,
        transcripts: v.array(taskFileValidator),
        skippedOthers: v.optional(v.array(skippedOtherValidator)),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const since = args.since ?? 0
    const runs = await ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", args.workflow).eq("step", args.step).gte("startedAt", since))
      .order("desc")
      .paginate(args.paginationOpts)
    return {
      isDone: runs.isDone,
      continueCursor: runs.continueCursor,
      page: runs.page.map((run) => ({
        task: run.task,
        call: run.call,
        status: run.status,
        startedAt: run.startedAt,
        ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
        ...(run.endState !== undefined ? { endState: run.endState } : {}),
        ...(run.error !== undefined ? { error: run.error } : {}),
        ...(run.agent !== undefined ? { agent: run.agent } : {}),
        spend: run.spend,
        transcripts: run.transcripts,
        ...(run.skippedOthers !== undefined ? { skippedOthers: run.skippedOthers } : {}),
      })),
    }
  },
})
