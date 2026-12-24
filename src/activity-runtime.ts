import type {
  ActivityAccount, ActivityAttempt, ActivityCompletion, ActivityHistory, ActivityHours, ActivityMeasurements,
  ActivityRuntime, ActivityStats, ActivityTask, ActivityUsage, ActivityUsageStats, ActivityWindow,
} from "./activity"
import { runtimeModelGroups } from "./activity-models"

interface Sample {
  readonly endedAt: number
  readonly time?: number
  readonly wait?: number
  readonly cpu?: number
  readonly usage: readonly ActivityUsage[] | null
}

const measured = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0

const stats = (samples: readonly (number | undefined)[]): ActivityStats | null => {
  const values = samples.filter(measured).sort((a, b) => a - b)
  if (values.length === 0 || samples.length !== values.length) return null
  const percentile = (fraction: number) => values[Math.ceil(values.length * fraction) - 1]!
  const total = values.reduce((sum, value) => sum + value, 0)
  return { total, average: total / values.length, p50: percentile(.5), p90: percentile(.9), p99: percentile(.99) }
}

const usageOf = (samples: readonly Sample[]): ActivityUsageStats[] | null => {
  const groups = new Map<string, { account: ActivityAccount; values: Map<Sample, number> }>()
  for (const sample of samples) {
    if (sample.usage === null) return null
    for (const charge of sample.usage) {
      if (!measured(charge.value) || !charge.provider || !charge.model) return null
      const { provider, model, unit } = charge
      if (unit === "percent" && (!charge.subscription || !charge.window)) return null
      const account: ActivityAccount = unit === "usd" ? { provider, model, unit }
        : { provider, model, unit, subscription: charge.subscription, window: charge.window }
      const key = JSON.stringify(account)
      const group = groups.get(key) ?? { account, values: new Map<Sample, number>() }
      group.values.set(sample, (group.values.get(sample) ?? 0) + charge.value)
      groups.set(key, group)
    }
  }
  return groups.size === 0 ? null : [...groups.values()].map(({ account, values }) => ({ ...account, stats: stats([...values.values()])! }))
}

const groupByRun = (attempts: readonly ActivityAttempt[]) => {
  const groups = new Map<string, ActivityAttempt[]>()
  for (const attempt of attempts) {
    const key = runKey(attempt)
    const group = groups.get(key)
    if (group) group.push(attempt)
    else groups.set(key, [attempt])
  }
  return groups
}

const runKey = ({ taskId, runId }: ActivityAttempt | ActivityCompletion) => JSON.stringify([taskId, runId])

/** Compute each task's figures before ranking tasks. Retry queues can preserve the original queue timestamp. */
const sampleOf = (attempts: readonly ActivityAttempt[], endedAt: number, start: number | undefined): Sample => {
  let wait = 0
  let cpu = 0
  const previous = new Map<string, number>()
  for (const attempt of attempts) {
    cpu += measured(attempt.cpuMs) ? attempt.cpuMs : NaN
    const started = attempt.startedAt
    const queued = attempt.queuedAt
    const end = previous.get(attempt.step) ?? -Infinity
    wait += queued === undefined || queued > started ? NaN : Math.max(0, started - Math.max(end, queued))
    previous.set(attempt.step, Math.max(end, attempt.endedAt))
  }
  return {
    endedAt,
    ...(start === undefined ? {} : { time: endedAt - start }),
    ...(attempts.length === 0 ? {} : { wait, cpu }),
    usage: attempts.some((attempt) => attempt.usageIncomplete) ? null : attempts.flatMap((attempt) => attempt.usage ?? []),
  }
}

interface Series {
  readonly samples: readonly Sample[] | null
  /** In Finished, sample dates are workflow finishes. Keep the place's own completion dates separately. */
  readonly visits?: { readonly localEnds: readonly number[] | null; readonly missingAt: number }
  readonly arrivals: readonly number[] | null
  readonly running: readonly ActivityTask[] | null
  readonly queued: readonly ActivityTask[] | null
}

const measurements = (asOf: number, { samples, visits, arrivals, running, queued }: Series): ActivityMeasurements => {
  const window = (hours: ActivityHours): ActivityWindow => {
    const from = asOf - hours * 3_600_000
    const within = (at: number) => at >= from && at <= asOf
    const available = samples !== null && !(visits && within(visits.missingAt))
    const finished = available ? samples.filter(({ endedAt }) => within(endedAt)) : []
    return {
      count: arrivals?.filter(within).length ?? null,
      completed: visits ? visits.localEnds?.filter(within).length ?? null : samples === null ? null : finished.length,
      ...(visits ? { finishedThrough: available ? finished.length : null } : {}),
      time: stats(finished.map((sample) => sample.time)),
      wait: stats(finished.map((sample) => sample.wait)),
      cpu: stats(finished.map((sample) => sample.cpu)),
      usage: usageOf(finished),
    }
  }
  return {
    running: running?.slice(0, 50) ?? null, queued: queued?.slice(0, 50) ?? null,
    ...(running && running.length > 50 ? { runningCount: running.length } : {}),
    ...(queued && queued.length > 50 ? { queuedCount: queued.length } : {}),
    windows: { 1: window(1), 24: window(24), 168: window(168) },
  }
}

const publicTask = ({ id, title, since, details }: ActivityTask): ActivityTask =>
  ({ id, title, since, ...(details === undefined ? {} : { details }) })

const distinctTasks = (tasks: readonly ActivityTask[] | null) =>
  tasks === null ? null : [...new Map(tasks.map((task) => [task.id, publicTask(task)])).values()]

/**
 * By default each place reports metrics for runs that finished there during the window.
 * Pass `{ metrics: "finished" }` for the dashboard. Steps and incoming queues then report
 * `finishedThrough` and metrics for runs that finished the workflow during the window,
 * including earlier attempts through that finish. If only finished runs were read, pass
 * `localCounts: "unavailable"` so partial local arrivals and completions are never displayed.
 */
export const activityRuntime = (history: ActivityHistory, options?: {
  readonly metrics: "finished"
  readonly localCounts?: "unavailable"
}): ActivityRuntime => {
  const { workflow, asOf, completions, running, queued } = history
  const inference = new Set(workflow.steps.filter((step) => step.kind === "agent" || step.kind === "decision").map((step) => step.id))
  const attempts = history.attempts?.filter((a) => a.startedAt <= a.endedAt && a.endedAt <= asOf)
    .map((attempt) => inference.has(attempt.step) && !attempt.usage?.length ? { ...attempt, usageIncomplete: true } : attempt)
    .sort((a, b) => a.startedAt - b.startedAt) ?? null
  const runs = groupByRun(attempts ?? [])
  const byFinish = options?.metrics === "finished"
  const finishes = new Map<string, ActivityCompletion>()
  const edges = new Map(workflow.edges.map((edge) => [edge.id, edge]))
  const steps = new Set(workflow.steps.map(({ id }) => id))
  const incoming = Map.groupBy(byFinish ? workflow.edges.filter(edge => steps.has(edge.from)) : [], edge => edge.to)
  // All windows end at asOf, so only the latest gap can affect their coverage.
  let missingAt = completions === null || attempts === null ? asOf : -Infinity
  const missingStepAt = new Map<string, number>()
  const missingEdgeAt = new Map<string, number>()
  if (byFinish) {
    for (const completion of completions ?? []) {
      const key = runKey(completion)
      if (completion.endedAt <= asOf && completion.endedAt > (finishes.get(key)?.endedAt ?? -Infinity)) {
        finishes.set(key, completion)
      }
    }
  }
  const completed = (byFinish && completions ? [...finishes.values()] : completions)?.map((completion) => {
    const { end, queuedAt, startedAt, endedAt } = completion
    const group = runs.get(runKey(completion)) ?? []
    const visits = byFinish ? group.filter((attempt) => attempt.endedAt <= endedAt) : group
    let incomplete = byFinish && !visits.length
    if (byFinish) {
      if (incomplete) missingAt = Math.max(missingAt, endedAt)
      const visited = new Set(visits.map((attempt) => attempt.step))
      const missing = new Set<string>()
      for (const attempt of visits) {
        if (attempt.edge === undefined && attempt.retiredEdge) continue
        const edge = attempt.edge === undefined ? undefined : edges.get(attempt.edge)
        if (edge?.to !== attempt.step) {
          missingEdgeAt.set(attempt.step, Math.max(missingEdgeAt.get(attempt.step) ?? -Infinity, endedAt))
        } else if (steps.has(edge.from) && !visited.has(edge.from)) {
          missing.add(edge.from)
        }
      }
      // Retention can remove several earlier visits. Walk each possible predecessor once,
      // stopping at recorded visits even when a route loops back through them.
      if (missing.size) incomplete = true
      for (const step of missing) {
        missingStepAt.set(step, Math.max(missingStepAt.get(step) ?? -Infinity, endedAt))
        for (const edge of incoming.get(step) ?? []) {
          if (!visited.has(edge.from)) missing.add(edge.from)
        }
      }
    }
    const sample = sampleOf(incomplete ? [] : visits, endedAt, queuedAt ?? startedAt)
    return {
      end, ...sample,
      ...(incomplete ? { usage: null } : {}),
      ...(!measured(sample.wait) && startedAt !== undefined && queuedAt !== undefined ? { wait: startedAt - queuedAt } : {}),
    }
  }) ?? null
  const byPlace = (id: string, place: "edge" | "step") => {
    const step = place === "step" ? id : edges.get(id)!.to
    const trackVisits = byFinish && steps.has(step)
    const records = attempts?.filter((attempt) => attempt[place] === id) ?? null
    const local = records !== null && options?.localCounts !== "unavailable"
    const active = distinctTasks(running?.filter((task) => place === "step" && task.step === id) ?? null)
    const waiting = distinctTasks(queued?.filter((task) => place === "edge"
      ? "edge" in task && task.edge === id
      : ("edge" in task ? edges.get(task.edge)?.to : task.step) === id) ?? null)
    const groups = groupByRun(records ?? [])
    const arrivals = local ? [...groups.values()].map(([first]) => first!.queuedAt ?? first!.startedAt) : null
    const localEnds: number[] = []
    const samples: Sample[] = []
    for (const [key, group] of groups) {
      const settled = group[group.length - 1]!.settled !== false
      const localEnd = group.reduce((max, attempt) => Math.max(max, attempt.endedAt), 0)
      if (settled) localEnds.push(localEnd)
      if (!trackVisits) {
        if (settled) samples.push(sampleOf(group, localEnd, group[0]!.startedAt))
        continue
      }
      const finish = finishes.get(key)
      if (!finish) continue
      const visits = group.filter((attempt) => attempt.endedAt <= finish.endedAt && attempt.step === step)
      if (!visits.length) continue
      const last = visits.reduce((max, attempt) => Math.max(max, attempt.endedAt), 0)
      samples.push({ ...sampleOf(visits, last, visits[0]!.startedAt), endedAt: finish.endedAt })
    }
    const live = new Map<string, number>()
    for (const task of queued ?? []) {
      if (place === "edge" ? "edge" in task && task.edge === id : ("edge" in task ? edges.get(task.edge)?.to : task.step) === id) {
        live.set(JSON.stringify([task.id, task.runId]), task.since)
      }
    }
    for (const task of running ?? []) {
      if (task[place] === id) live.set(JSON.stringify([task.id, task.runId]), task.queuedAt ?? task.since)
    }
    for (const [task, at] of live) {
      if (groups.get(task)?.at(-1)?.settled !== false) arrivals?.push(at)
    }
    return measurements(asOf, {
      running: active, queued: waiting, arrivals, samples: records !== null && (local || trackVisits) ? samples : null,
      ...(trackVisits ? { visits: {
        localEnds: local ? localEnds : null,
        missingAt: Math.max(missingAt, missingStepAt.get(step) ?? -Infinity,
          place === "edge" ? missingEdgeAt.get(step) ?? -Infinity : -Infinity),
      } } : {}),
    })
  }
  return {
    asOf,
    ...(history.modelGroups === undefined ? {} : { modelGroups: runtimeModelGroups(history) }),
    workflow: measurements(asOf, {
      samples: completed, arrivals: history.arrivals ?? null,
      running: distinctTasks(running), queued: distinctTasks(queued),
    }),
    steps: Object.fromEntries(workflow.steps.map(({ id }) => [id, byPlace(id, "step")])),
    edges: Object.fromEntries(workflow.edges.map(({ id }) => [id, byPlace(id, "edge")])),
    ends: Object.fromEntries((workflow.ends ?? []).map(({ id }) => {
      const samples = completed?.filter((sample) => sample.end === id) ?? null
      return [id, measurements(asOf, { samples, arrivals: samples?.map((s) => s.endedAt) ?? null, running: [], queued: [] })]
    })),
  }
}
