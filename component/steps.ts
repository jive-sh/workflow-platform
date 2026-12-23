import { paginationOptsValidator } from "convex/server"
import { getDocumentSize, v, type Value } from "convex/values"
import { query } from "./_generated/server"
import type { Doc } from "./_generated/dataModel"
import { noSpend, skippedOtherValidator, type StepSpend, stepSpendValidator, taskFileValidator } from "../src/graph"
import { placeAtStartOf } from "../src/graph"
import { activityOfGraph } from "../src/activity-graph"
import { activityRuntime as summarize } from "../src/activity-runtime"
import type { ActivityAttempt, ActivityCompletion, ActivityTask } from "../src/activity"

/** A single consistent snapshot. Never return task payloads, worker identifiers, notes or transcripts. */
export const activityRuntime = query({
  args: { workflow: v.string(), asOf: v.number() },
  handler: async (ctx, { workflow, asOf }) => {
    const row = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", workflow)).unique()
    if (!row) throw new Error(`workflow ${workflow} is not registered`)
    const graph = row.graph
    const definition = activityOfGraph(graph)
    const from = asOf - 7 * 86_400_000
    const places = new Map(graph.lines.filter((line) => "step" in line.to).map((line) => [placeAtStartOf(line), line.id]))
    const terminals = new Map((definition.ends ?? []).flatMap(({ id, originalId }) => {
      const place = `end:${originalId ?? id}`
      return places.has(place) ? [] : [[place, id] as const]
    }))
    const active = new Map(graph.steps.map(({ id }) => [`step:${id}`, id]))
    const running: (ActivityTask & { step: string; edge?: string; queuedAt?: number })[] = []
    const queued: (ActivityTask & { edge: string })[] = []
    const completions: ActivityCompletion[] = []
    const arrivals: number[] = []
    let completeArrivals = true
    // Leave half of the Convex transaction limits for the caller and the next document.
    // https://docs.convex.dev/production/state/limits
    let ranges = 0, rows = 0, bytes = 0
    const fits = (doc: Record<string, Value>) =>
      ++rows <= 16_000 && (bytes += getDocumentSize(doc)) <= 8 * 1024 * 1024
    const unavailable = () => summarize({ workflow: definition, asOf, attempts: null, completions: null, running: null, queued: null })
    const runs: Doc<"stepRuns">[] = []
    for await (const run of ctx.db.query("stepRuns").withIndex("by_workflow_ended", (q) =>
      q.eq("workflow", workflow).gte("endedAt", from).lte("endedAt", asOf))) {
      if (!fits(run)) return unavailable()
      runs.push(run)
    }
    const completedFlows = new Set<string>()
    for (const place of [...places.keys(), ...active.keys(), ...terminals.keys()]) {
      if (++ranges > 2048) return unavailable()
      const end = terminals.get(place)
      const flows = ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => {
        const at = q.eq("workflow", workflow).eq("place", place)
        return end === undefined ? at : at.gte("enteredAt", from)
      })
      for await (const flow of flows) {
        if (!fits(flow)) return unavailable()
        if (flow.admittedAt === undefined && ++ranges > 2048) return unavailable()
        const original = flow.admittedAt === undefined ? await ctx.db.get(flow.task) : null
        if (original && !fits(original)) return unavailable()
        const queuedAt = flow.admittedAt ?? original?.createdAt
        if (queuedAt === undefined) completeArrivals = false
        else arrivals.push(queuedAt)
        if (queuedAt === undefined || queuedAt < from) {
          // Include prior attempts of runs that crossed the oldest window boundary.
          if (++ranges > 2048) return unavailable()
          for await (const run of ctx.db.query("stepRuns").withIndex("by_flow_status", (q) => q.eq("flow", flow._id))) {
            if (!fits(run)) return unavailable()
            if (run.endedAt !== undefined && run.endedAt < from) runs.push(run)
          }
        }
        if (end !== undefined) {
          completions.push({ taskId: flow.task, runId: flow._id, ...(queuedAt === undefined ? {} : { queuedAt }), endedAt: flow.enteredAt, end })
          completedFlows.add(flow._id)
          continue
        }
        const task = { id: flow.task, runId: flow._id, title: flow.task, since: flow.enteredAt, details: flow.startedBy }
        const step = active.get(place)
        if (step !== undefined && !flow.resumeFrom) {
          if (++ranges > 2048) return unavailable()
          const run = await ctx.db.query("stepRuns").withIndex("by_flow_status", (q) =>
            q.eq("flow", flow._id).eq("status", "running")).unique()
          if (run && !fits(run)) return unavailable()
          const edge = run && places.get(run.takenFrom.place)
          running.push({ ...task, step, ...(run ? { queuedAt: run.takenFrom.enteredAt } : {}), ...(edge ? { edge } : {}) })
        } else {
          const edge = places.get(flow.resumeFrom?.place ?? place)
          if (edge !== undefined) queued.push({ ...task, edge })
        }
      }
    }
    const attempts: ActivityAttempt[] = runs.flatMap((run) => {
      if (run.endedAt === undefined) return []
      const edge = places.get(run.takenFrom.place)
      const cpu = run.used.ownCpuSeconds + run.used.childCpuSeconds
      return [{
        taskId: run.task, runId: run.flow, step: run.step,
        queuedAt: run.takenFrom.enteredAt, startedAt: run.startedAt, endedAt: run.endedAt,
        settled: run.status === "ended" || completedFlows.has(run.flow),
        ...(edge === undefined ? {} : { edge }),
        ...(run.metered || cpu > 0 ? { cpuMs: cpu * 1000 } : {}),
        ...(run.usage === undefined ? {} : { usage: run.usage }),
        ...(run.usageIncomplete ? { usageIncomplete: true } : {}),
      }]
    })
    return summarize({ workflow: definition, asOf, attempts, completions, ...(completeArrivals ? { arrivals } : {}), running, queued })
  },
})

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
