import type {
  ActivityAccount, ActivityAttempt, ActivityCompletion, ActivityHistory, ActivityHours, ActivityMeasurements,
  ActivityRuntime, ActivityStats, ActivityTask, ActivityUsage, ActivityUsageStats, ActivityWindow,
} from "./activity"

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
  return { total: values.reduce((sum, value) => sum + value, 0), p50: percentile(.5), p90: percentile(.9), p99: percentile(.99) }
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

const attemptSamples = (attempts: readonly ActivityAttempt[]) => {
  const result: Sample[] = []
  for (const group of groupByRun(attempts).values()) {
    const last = group[group.length - 1]!
    if (last.settled !== false) result.push(sampleOf(group, group.reduce((max, attempt) => Math.max(max, attempt.endedAt), 0), group[0]!.startedAt))
  }
  return result
}

interface Series {
  readonly samples: readonly Sample[] | null
  readonly arrivals: readonly number[] | null
  readonly running: readonly ActivityTask[] | null
  readonly queued: readonly ActivityTask[] | null
}

const measurements = (asOf: number, { samples, arrivals, running, queued }: Series): ActivityMeasurements => {
  const window = (hours: ActivityHours): ActivityWindow => {
    const from = asOf - hours * 3_600_000
    const within = (at: number) => at >= from && at <= asOf
    const finished = samples?.filter(({ endedAt }) => within(endedAt)) ?? []
    return {
      count: arrivals?.filter(within).length ?? null,
      completed: samples === null ? null : finished.length,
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

/** Durations are assigned to the window in which the task finished, including work that began earlier. */
export const activityRuntime = (history: ActivityHistory): ActivityRuntime => {
  const { workflow, asOf, completions, running, queued } = history
  const inference = new Set(workflow.steps.filter((step) => step.kind === "agent" || step.kind === "decision").map((step) => step.id))
  const attempts = history.attempts?.filter((a) => a.startedAt <= a.endedAt && a.endedAt <= asOf)
    .map((attempt) => inference.has(attempt.step) && !attempt.usage?.length ? { ...attempt, usageIncomplete: true } : attempt)
    .sort((a, b) => a.startedAt - b.startedAt) ?? null
  const runs = groupByRun(attempts ?? [])
  const completed = completions?.map((completion) => {
    const { end, queuedAt, startedAt, endedAt } = completion
    const sample = sampleOf(runs.get(runKey(completion)) ?? [], endedAt, queuedAt ?? startedAt)
    return {
      end, ...sample,
      ...(!measured(sample.wait) && startedAt !== undefined && queuedAt !== undefined ? { wait: startedAt - queuedAt } : {}),
    }
  }) ?? null
  const destinations = new Map(workflow.edges.map((edge) => [edge.id, edge.to]))
  const byPlace = (id: string, place: "edge" | "step") => {
    const records = attempts?.filter((attempt) => attempt[place] === id) ?? null
    const active = distinctTasks(running?.filter((task) => place === "step" && task.step === id) ?? null)
    const waiting = distinctTasks(queued?.filter((task) => place === "edge"
      ? "edge" in task && task.edge === id
      : ("edge" in task ? destinations.get(task.edge) : task.step) === id) ?? null)
    const arrivals = records === null ? null : [...groupByRun(records).values()].map(([first]) => first!.queuedAt ?? first!.startedAt)
    const latest = new Map(records?.map((record) => [runKey(record), record]))
    const live = new Map<string, number>()
    for (const task of queued ?? []) {
      if (place === "edge" ? "edge" in task && task.edge === id : ("edge" in task ? destinations.get(task.edge) : task.step) === id) {
        live.set(JSON.stringify([task.id, task.runId]), task.since)
      }
    }
    for (const task of running ?? []) {
      if (task[place] === id) live.set(JSON.stringify([task.id, task.runId]), task.queuedAt ?? task.since)
    }
    for (const [task, at] of live) {
      if (latest.get(task)?.settled !== false) arrivals?.push(at)
    }
    return measurements(asOf, { running: active, queued: waiting, arrivals, samples: records === null ? null : attemptSamples(records) })
  }
  return {
    asOf,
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
