import { paginationOptsValidator } from "convex/server"
import { modelChoiceValidator } from "../src/model-selection"
import { getDocumentSize, v, type Value } from "convex/values"
import { query, type QueryCtx } from "./_generated/server"
import type { Doc } from "./_generated/dataModel"
import { noSpend, skippedOtherValidator, type StepSpend, stepSpendValidator, taskFileValidator } from "../src/graph"
import { lineIdOf, type LineStart, placeAtStartOf } from "../src/graph"
import { activityOfGraph } from "../src/activity-graph"
import { activityRuntime as summarizeActivity } from "../src/activity-runtime"
import type { ActivityAttempt, ActivityCompletion, ActivityHistory, ActivityTask } from "../src/activity"

const summarize = (history: ActivityHistory) => summarizeActivity(history, { metrics: "finished" })

/** Prioritize whole finished runs. An unread run invalidates only windows containing its finish. */
async function activityRuns(ctx: QueryCtx, input: {
  workflow: string
  from: number
  asOf: number
  flows: Doc<"flows">[]
  completed: Set<string>
  ranges: number
  fits: (run: Doc<"stepRuns">) => boolean
}) {
  const { workflow, from, asOf, flows, completed, fits } = input
  let remaining = input.ranges
  const runs: Doc<"stepRuns">[] = []
  const finished = flows.filter(flow => completed.has(flow._id) && flow.enteredAt <= asOf)
  if (finished.length <= remaining) {
    const read = async (flow: Doc<"flows">) => {
      if (remaining-- <= 0) return false
      const start = runs.length
      for await (const run of ctx.db.query("stepRuns").withIndex("by_flow_ended", q =>
        q.eq("flow", flow._id).gt("endedAt", undefined).lte("endedAt", asOf))) {
        if (!fits(run)) {
          // A prefix could hide a retry or an earlier visit. Keep only complete histories.
          runs.length = start
          return false
        }
        runs.push(run)
      }
      return true
    }
    finished.sort((a, b) => b.enteredAt - a.enteredAt)
    for (const flow of finished) {
      if (!await read(flow)) return { runs, local: false }
    }
    // Local arrivals and completions also need unfinished work and finishes after asOf.
    const count = runs.length
    for (const flow of flows) {
      if (completed.has(flow._id) && flow.enteredAt <= asOf) continue
      if (!await read(flow)) {
        runs.length = count
        return { runs, local: false }
      }
    }
    return { runs, local: true }
  }

  // Dense archives can contain more finished runs than index ranges. Keep the single
  // workflow scan for them, plus any histories that began before the seven-day window.
  const unavailable = { runs: [], local: false }
  if (remaining-- <= 0) return unavailable
  for await (const run of ctx.db.query("stepRuns").withIndex("by_workflow_ended", q =>
    q.eq("workflow", workflow).gte("endedAt", from).lte("endedAt", asOf))) {
    if (!fits(run)) return unavailable
    runs.push(run)
  }
  for (const flow of flows) {
    if (flow._creationTime >= from) continue
    if (remaining-- <= 0) return unavailable
    for await (const run of ctx.db.query("stepRuns").withIndex("by_flow_ended", q =>
      q.eq("flow", flow._id).gt("endedAt", undefined).lt("endedAt", from))) {
      if (!fits(run)) return unavailable
      runs.push(run)
    }
  }
  return { runs, local: true }
}

/** A single consistent snapshot. Never return task payloads, worker identifiers, notes or transcripts. */
export const activityRuntime = query({
  args: { workflow: v.string(), asOf: v.number() },
  handler: async (ctx, { workflow, asOf }) => {
    const row = await ctx.db.query("workflows").withIndex("by_name", (q) => q.eq("name", workflow)).unique()
    if (!row) throw new Error(`workflow ${workflow} is not registered`)
    const graph = row.graph
    const definition = activityOfGraph(graph)
    const from = asOf - 7 * 86_400_000
    const places = new Map(graph.lines.flatMap(line =>
      "step" in line.to ? [[placeAtStartOf(line), { id: line.id, step: line.to.step }] as const] : []))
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
    let ranges = 1, rows = 1, bytes = getDocumentSize(row)
    const fits = (doc: Record<string, Value>) =>
      ++rows <= 16_000 && (bytes += getDocumentSize(doc)) <= 8 * 1024 * 1024
    const history = { workflow: definition, asOf, running, queued }
    const flowsInWindow: Doc<"flows">[] = []
    const completedFlows = new Set<string>()
    // Read the live queues before historical data. Never present a partial scan as a count.
    let liveComplete = false
    const incompleteFlows = () => summarize({
      ...history, attempts: null, completions: null,
      ...(!liveComplete ? { running: null, queued: null } : {}),
    })
    for (const place of [...places.keys(), ...active.keys(), ...terminals.keys()]) {
      if (++ranges > 2048) return incompleteFlows()
      const end = terminals.get(place)
      if (end !== undefined) liveComplete = true
      const flows = ctx.db.query("flows").withIndex("by_workflow_place_entered", (q) => {
        const at = q.eq("workflow", workflow).eq("place", place)
        return end === undefined ? at : at.gte("enteredAt", from)
      })
      for await (const flow of flows) {
        if (!fits(flow)) return incompleteFlows()
        flowsInWindow.push(flow)
        if (end !== undefined) {
          completedFlows.add(flow._id)
          continue
        }
        const task = { id: flow.task, runId: flow._id, title: flow.task, since: flow.enteredAt, details: flow.startedBy }
        const step = active.get(place)
        if (step !== undefined && !flow.resumeFrom) {
          if (++ranges > 2048) return incompleteFlows()
          const run = await ctx.db.query("stepRuns").withIndex("by_flow_status", (q) =>
            q.eq("flow", flow._id).eq("status", "running")).unique()
          if (run && !fits(run)) return incompleteFlows()
          const input = run && places.get(run.takenFrom.place)
          const edge = input?.step === step ? input.id : undefined
          running.push({ ...task, step, ...(run ? { queuedAt: run.takenFrom.enteredAt } : {}), ...(edge ? { edge } : {}) })
        } else {
          const edge = places.get(flow.resumeFrom?.place ?? place)?.id
          if (edge !== undefined) queued.push({ ...task, edge })
        }
      }
    }
    // Native flows predating admittedAt were inserted at admission. Imports instead
    // preserve the source time on the task, or deliberately have no known admission.
    const imported = new Set<string>()
    const needsImports = flowsInWindow.some(flow => flow.admittedAt === undefined)
    let importsComplete = !needsImports || ++ranges <= 2048
    if (needsImports && importsComplete) {
      for await (const source of ctx.db.query("importSources").withIndex("by_source", (q) => q.eq("workflow", workflow))) {
        if (!fits(source)) { importsComplete = false; break }
        imported.add(source.task)
      }
    }
    const origins = new Map<string, { task: string; from: LineStart; at: number }>()
    for (const flow of flowsInWindow) {
      if (flow.admittedAt !== undefined) {
        origins.set(flow._id, { task: flow.task, from: { event: flow.startedBy }, at: flow.admittedAt })
      }
      let queuedAt = flow.admittedAt
      if (queuedAt === undefined && importsComplete) {
        if (!imported.has(flow.task)) queuedAt = Math.min(Math.floor(flow._creationTime), flow.enteredAt)
        else if (++ranges <= 2048) {
          const original = await ctx.db.get(flow.task)
          if (original && fits(original)) queuedAt = original.createdAt
          else importsComplete = false
        }
      }
      if (queuedAt === undefined) completeArrivals = false
      else arrivals.push(queuedAt)
      const end = terminals.get(flow.place)
      if (end !== undefined) completions.push({
        taskId: flow.task, runId: flow._id, ...(queuedAt === undefined ? {} : { queuedAt }), endedAt: flow.enteredAt, end,
      })
    }
    const snapshot = { ...history, completions, ...(completeArrivals ? { arrivals } : {}) }
    const { runs, local } = await activityRuns(ctx, {
      workflow, from, asOf, flows: flowsInWindow, completed: completedFlows, fits,
      ranges: importsComplete ? 2048 - ranges : 0,
    })
    // Replay in take order so retries keep the last successful origin.
    runs.sort((a, b) => a._creationTime - b._creationTime)
    const attempts: ActivityAttempt[] = runs.flatMap((run) => {
      if (run.endedAt === undefined) return []
      const input = places.get(run.takenFrom.place)
      const edge = input?.step === run.step ? input.id : undefined
      const origin = origins.get(run.flow)
      // A line encodes both endpoints. A bare end-state queue may have been retargeted.
      const retired = !input && run.version !== row.version && origin?.task === run.task &&
        origin.at === run.takenFrom.enteredAt && origin.at <= run.startedAt &&
        run.takenFrom.place === `line:${lineIdOf({ from: origin.from, to: { step: run.step } })}`
      if (run.status === "ended") {
        if (run.endState === undefined) origins.delete(run.flow)
        else origins.set(run.flow, { task: run.task, from: { step: run.step, endState: run.endState }, at: run.endedAt })
      }
      const cpu = run.used.ownCpuSeconds + run.used.childCpuSeconds
      return [{
        taskId: run.task, runId: run.flow, step: run.step,
        queuedAt: run.takenFrom.enteredAt, startedAt: run.startedAt, endedAt: run.endedAt,
        settled: run.status === "ended" || completedFlows.has(run.flow),
        ...(edge !== undefined ? { edge } : retired ? { retiredEdge: true as const } : {}),
        ...(run.metered || cpu > 0 ? { cpuMs: cpu * 1000 } : {}),
        ...(run.usage === undefined ? {} : { usage: run.usage }),
        ...(run.usageIncomplete ? { usageIncomplete: true } : {}),
      }]
    })
    return summarizeActivity({ ...snapshot, attempts }, {
      metrics: "finished", ...(!local ? { localCounts: "unavailable" as const } : {}),
    })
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

const runResult = {
  status: v.string(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator),
}

const resultOf = (run: Doc<"stepRuns">) => ({
  status: run.status,
  ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
  ...(run.endState !== undefined ? { endState: run.endState } : {}),
  ...(run.error !== undefined ? { error: run.error } : {}),
  ...(run.modelChoice && { modelChoice: run.modelChoice }),
})

/** An authorized host can inspect several steps in one query without consuming a pagination cursor. */
export const recentRuns = query({
  args: { workflow: v.string(), step: v.string(), limit: v.number() },
  returns: v.array(v.object(runResult)),
  handler: async (ctx, { workflow, step, limit }) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("limit must be an integer from 1 to 10")
    const runs = await ctx.db.query("stepRuns")
      .withIndex("by_workflow_step_started", q => q.eq("workflow", workflow).eq("step", step))
      .order("desc")
      .take(limit)
    return runs.map(resultOf)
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
        ...runResult,
        startedAt: v.number(),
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
        ...resultOf(run),
        startedAt: run.startedAt,
        ...(run.agent !== undefined ? { agent: run.agent } : {}),
        spend: run.spend,
        transcripts: run.transcripts,
        ...(run.skippedOthers !== undefined ? { skippedOthers: run.skippedOthers } : {}),
      })),
    }
  },
})
