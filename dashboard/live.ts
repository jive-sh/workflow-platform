import type { ConvexClient } from "convex/browser"
import type { DefaultFunctionArgs, FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server"
import { Effect, Result, Schedule } from "effect"
import { generativeResourceNames, type GraphLine, type GraphStep, type TaskFile, type WorkflowGraph } from "../src/graph"
import type { ActivityData, ActivitySelection } from "./activity"
import { differenceWords } from "./compare"
import { figuresOf, METRICS, type Metric, spendsTokens, type StepStatsResult, tasksOnLine, tokensOf, type WorkflowCounts } from "./figures"
import { escape, linePanel, type PlaceTasks, type StepRuns, stepPanel } from "./panel"
import { accessWords, dollars, workflowWords } from "./words"

type Query<Args extends DefaultFunctionArgs, Result> = FunctionReference<"query", "public", Args, Result>

type Place = { readonly line: string } | { readonly step: string } | { readonly inFrontOf: string } | { readonly end: string }

/** A task at a place, as the workforce's `tasksAt` returns it. */
export interface TaskRow {
  readonly task: string
  readonly fields: Readonly<Record<string, unknown>>
  readonly enteredAt: number
  readonly note?: string
  readonly run?: { readonly worker?: string; readonly call: number }
}

interface Page<Row> {
  readonly page: ReadonlyArray<Row>
  readonly isDone: boolean
  readonly continueCursor: string
}

/** One run from the workforce's `stepRuns`, newest started first. */
export interface StepRunRow {
  readonly task: string
  readonly call: number
  readonly endedAt?: number
  readonly endState?: string
  readonly error?: string
  readonly agent?: string
  readonly modelChoice?: { readonly model: string; readonly connector: string }
  readonly spend: StepStatsResult["spend"]
  readonly transcripts: ReadonlyArray<TaskFile>
}

/** The workforce's public queries the view reads, as the app exports them (`api.workforce` in a Convex app). */
export interface WorkforceQueries {
  readonly workflow: Query<{ workflow: string }, { readonly graph: WorkflowGraph; readonly version: string } | null>
  readonly counts: Query<{ workflow: string }, WorkflowCounts>
  readonly tasksAt: Query<{ workflow: string; place: Place; paginationOpts: { numItems: number; cursor: string | null } }, Page<TaskRow>>
  readonly stepStats: Query<{ workflow: string; step: string; since: number }, StepStatsResult>
  readonly stepRuns: Query<{ workflow: string; step: string; paginationOpts: { numItems: number; cursor: string | null } }, Page<StepRunRow>>
  readonly task: Query<{ workflow: string; task: string }, { readonly fields: Readonly<Record<string, unknown>> } | null>
}

export interface WorkflowInspectionOptions {
  readonly graph: WorkflowGraph
  /** Supply both for live inspection. Without them only the definition is shown. */
  readonly client?: ConvexClient
  readonly queries?: WorkforceQueries
  readonly compare?: ActivityData["compare"]
  readonly elements: {
    readonly panel: HTMLElement
    readonly picker: HTMLSelectElement
    readonly pie: HTMLElement
  }
  readonly dark?: boolean
  /** A task's name in the panel, from its fields; its id when absent or when this gives nothing. */
  readonly taskName?: (fields: Readonly<Record<string, unknown>>) => string | undefined
  /** Where a transcript can be opened from this page; null when it can't. */
  readonly fileHref?: (file: TaskFile) => string | null
  /** The organization's own worker services in words, beside the platform's. */
  readonly serviceWords?: Readonly<Record<string, string>>
}

export interface WorkflowInspection {
  readonly select: (selection: ActivitySelection) => void
  /** Stop following counts and release the three elements. The host owns the client. */
  readonly destroy: () => void
}

const PAGE = 20
const RUNS = 6

const readings = (client: ConvexClient, queries: WorkforceQueries, graph: WorkflowGraph) => {
  const workflow = graph.name
  // Retry transient query failures. Changing selections or unmounting interrupts reads and their retries.
  const query = <Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>) =>
    Effect.retry(Effect.tryPromise({
      try: (): Promise<FunctionReturnType<Ref>> => client.query(ref, args),
      catch: String,
    }), { times: 3, schedule: Schedule.exponential(400) })

  const children = new Map<string, WorkflowGraph>()
  const child = Effect.fn(function* (name: string) {
    const known = children.get(name)
    if (known) return known
    const registered = yield* query(queries.workflow, { workflow: name })
    if (registered) children.set(name, registered.graph)
    return registered?.graph
  })
  const stats = (step: string) => query(queries.stepStats, { workflow, step, since: 0 })
  const tasks = (place: Place) => query(queries.tasksAt, { workflow, place, paginationOpts: { numItems: PAGE, cursor: null } })
  const runs = (workflow: string, step: string) =>
    query(queries.stepRuns, { workflow, step, paginationOpts: { numItems: RUNS * 3, cursor: null } })
  return {
    child, children, stats, tasks, runs,
    counts: (workflow: string) => query(queries.counts, { workflow }),
    task: (workflow: string, task: string) => query(queries.task, { workflow, task }),
  }
}

type Readings = ReturnType<typeof readings>

const nameOf = (graph: WorkflowGraph, id: string) => graph.steps.find(step => step.id === id)?.activity?.title ?? workflowWords(id)

const chart = Effect.fn(function* (options: WorkflowInspectionOptions, reader: Readings, counts: WorkflowCounts, metric: Metric) {
  const { graph } = options
  const stats = new Map<string, StepStatsResult>()
  if (metric !== "tasks") {
    yield* Effect.forEach(graph.steps, step => Effect.gen(function* () {
      if (step.workflow && metric !== "time") yield* reader.child(step.workflow.name)
      stats.set(step.id, yield* reader.stats(step.id))
    }), { concurrency: "unbounded", discard: true })
  }
  return figuresOf({
    metric, graph, counts, stats, innerGraphs: reader.children, waits: new Map(),
    dark: options.dark ?? false, stepName: id => nameOf(graph, id),
  }).pie
})

const taskName = (options: WorkflowInspectionOptions, fields: TaskRow["fields"], id: string) => options.taskName?.(fields) ?? id

const placeTasks = (options: WorkflowInspectionOptions, total: number, rows: ReadonlyArray<TaskRow>): PlaceTasks => ({
  total,
  tasks: rows.map(row => ({
    name: taskName(options, row.fields, row.task),
    enteredAt: row.enteredAt,
    lastNote: row.note ?? null,
    ...(row.run === undefined ? {} : { detail: `${row.run.worker === undefined ? "run by the workforce" : `run by ${row.run.worker}`}, try ${row.run.call}` }),
  })),
})

const finishedRuns = Effect.fn(function* (options: WorkflowInspectionOptions, reader: Readings, workflow: string, step: GraphStep) {
  // The query gives newest starts first, including runs that haven't finished.
  const page = yield* reader.runs(workflow, step.id)
  const finished = page.page.flatMap(run => run.endedAt === undefined ? [] : [{ ...run, endedAt: run.endedAt }]).slice(0, RUNS)
  return yield* Effect.forEach(finished, run => Effect.gen(function* () {
    const record = yield* reader.task(workflow, run.task)
    return {
      taskName: record === null ? run.task : taskName(options, record.fields, run.task),
      call: run.call,
      endedAt: run.endedAt,
      endState: run.endState ?? null,
      error: run.error ?? null,
      agent: run.agent ?? null,
      ...(run.modelChoice && { modelChoice: { model: run.modelChoice.model, connector: run.modelChoice.connector } }),
      tokens: step.kind === "agent" ? tokensOf(run.spend) : null,
      costUsd: step.kind === "agent" ? run.spend.costUsd : null,
      transcripts: run.transcripts.map(file => ({ name: file.name, href: options.fileHref?.(file) ?? null })),
    }
  }))
})

const runsOf = Effect.fn(function* (options: WorkflowInspectionOptions, reader: Readings, step: GraphStep, inner?: WorkflowGraph): Effect.fn.Return<StepRuns, string> {
  if (!step.workflow) return {
    runs: yield* finishedRuns(options, reader, options.graph.name, step),
    from: "The step's latest runs that have finished, newest first.",
  }
  const name = workflowWords(step.workflow.name)
  if (!inner) return { runs: [], from: `The ${name} workflow is not registered.` }
  const agents = inner.steps.filter(each => each.kind === "agent")
  const runs = yield* Effect.forEach(agents, agent => finishedRuns(options, reader, inner.name, agent), { concurrency: "unbounded" })
  return {
    runs: runs.flat().sort((a, b) => b.endedAt - a.endedAt).slice(0, RUNS),
    from: `The runs of the agent steps inside the ${name} workflow, which this step hands its tasks to.`,
  }
})

interface Live {
  readonly reader: Readings
  readonly counts: WorkflowCounts
}

const inspectStep = Effect.fn(function* (options: WorkflowInspectionOptions, step: GraphStep, name: string, live?: Live) {
  const extra = [...accessWords(step, options.serviceWords)]
  const count = live?.counts.steps.find(each => each.step === step.id)
  const models = step.modelGroup === undefined
    ? live ? count?.modelPriority ?? [] : generativeResourceNames(options.graph, step)
    : options.graph.modelGroups?.[step.modelGroup]?.choices.map(choice => choice.model) ?? []
  if (models.length) extra.push(`Model priority: ${models.join(" → ")}`)
  if (step.activity?.description) extra.unshift(step.activity.description)
  if (!live) {
    const kind = step.workflow ? `Runs the ${workflowWords(step.workflow.name)} workflow` : step.kind === "agent" ? "An agent step" : "A code step"
    return `<h2>Step: ${escape(name)}</h2>
      <p class="jive-sub">${escape(kind)}. This version isn't running, so it has no tasks or runs.</p>
      <h3>End states</h3><ul class="jive-ends">${step.endStates.map(end => `<li>${escape(end)}</li>`).join("")}</ul>
      ${extra.map(line => `<p class="jive-sub">${escape(line)}</p>`).join("")}`
  }
  const { reader } = live
  const [page, stats] = yield* Effect.all([reader.tasks({ step: step.id }), reader.stats(step.id)], { concurrency: "unbounded" })
  if (count?.blockedReason !== undefined) extra.unshift(`Blocked: ${count.blockedReason}`)
  const notes: string[] = []
  const inner = step.workflow ? yield* reader.child(step.workflow.name) : undefined
  if (inner) {
    const counts = yield* reader.counts(inner.name)
    const waiting = counts.lines.reduce((sum, line) => sum + line.tasks, 0)
    const working = counts.steps.reduce((sum, each) => sum + each.tasks, 0)
    extra.push(`Inside the ${name} workflow: ${waiting} waiting on its lines, ${working} being worked on in its steps.`)
    notes.push(`Spend is the ${name} workflow's, for the tasks this step started there.`)
  }
  const spends = spendsTokens(step, reader.children)
  const spend = stats.spend
  const runs = yield* Effect.result(runsOf(options, reader, step, inner))
  return stepPanel({
    name,
    place: placeTasks(options, count?.tasks ?? page.page.length, page.page),
    stats: {
      calls: stats.calls,
      tokens: spends ? { input: spend.fresh + spend.cacheWrite + spend.cacheRead, output: spend.output } : null,
      timePerTaskMs: { median: stats.perTask.wallSeconds.median * 1000, p90: stats.perTask.wallSeconds.p90 * 1000 },
      endStates: stats.endStates.map(end => ({ end: end.endState, runs: end.runs })),
      over: "all runs so far",
      notes: [...notes, ...(spends ? [`Cost: ${dollars(spend.costUsd)}.`] : []), "Time per task counts the tasks whose runs here have all finished."],
    },
    now: Date.now(),
    extra,
    runs: Result.isSuccess(runs) ? runs.success : { runs: [], from: `Could not read the runs: ${runs.failure}` },
  })
})

const inspectLine = Effect.fn(function* (options: WorkflowInspectionOptions, line: GraphLine, live?: Live) {
  const { graph } = options
  const from = "event" in line.from ? `the event ${line.from.event}`
    : "step" in line.from ? `${nameOf(graph, line.from.step)} ending "${line.from.endState}"`
    : `the end state "${line.from.end}"`
  const into = "step" in line.to ? nameOf(graph, line.to.step) : `the end state "${line.to.end}"`
  const extra = []
  if (line.guard) extra.push(line.guard)
  if (line.limit) extra.push(`At most ${line.limit.times} times, then "${line.limit.giveUp}".`)
  if (!live || "end" in line.to) {
    if (!live) extra.push("This version isn't running, so nothing waits on it.")
    return `<h2>Line into ${escape(into)}</h2><p class="jive-sub">From ${escape(from)}.</p>${extra.map(text => `<p class="jive-sub">${escape(text)}</p>`).join("")}`
  }
  const page = yield* live.reader.tasks({ line: line.id })
  return linePanel({ into, from, place: placeTasks(options, tasksOnLine(live.counts, line.id), page.page), now: Date.now(), extra })
})

const inspect = Effect.fn(function* (options: WorkflowInspectionOptions, selection: ActivitySelection, live?: Live) {
  const { key, label } = selection
  const difference = options.compare?.differences.get(key)
  const [head, ...rest] = difference ? differenceWords(difference) : []
  const changes = head ? `<div class="jive-difference"><strong>${escape(head)}</strong>${rest.map(line => `<p>${escape(line)}</p>`).join("")}</div>` : ""
  const step = options.graph.steps.find(each => key === `step:${each.id}`)
  if (step) return changes + (yield* inspectStep(options, step, label, live))
  const line = options.graph.lines.find(each => key === `line:${each.id}`)
  if (line) return changes + (yield* inspectLine(options, line, live))
  return changes ? `<h2>${escape(label)}</h2>${changes}` : ""
})

/** A new selection or count supersedes an unfinished read in the same element. */
const latestRead = (show: (html: string) => void) => {
  let pending: AbortController | undefined
  const cancel = () => pending?.abort()
  const start = (read: Effect.Effect<string, string>) => {
    cancel()
    pending = new AbortController()
    Effect.runFork(Effect.match(read, {
      onSuccess: show,
      onFailure: cause => show(`<p class="jive-empty">Could not read this from the workflow platform: ${escape(cause)}</p>`),
    }), { signal: pending.signal })
  }
  return { start, cancel }
}

/** Inspect one graph using its original element keys. The host handles navigation and comments. */
export const mountWorkflowInspection = (options: WorkflowInspectionOptions): WorkflowInspection => {
  const { client, queries, graph, elements: { panel, picker, pie } } = options
  if ((client === undefined) !== (queries === undefined)) throw new Error("Live inspection needs both client and queries")
  let destroyed = false
  let live: Live | undefined
  let selected: ActivitySelection | undefined
  let metric: Metric = "tasks"
  panel.classList.add("jive-panel")
  panel.classList.toggle("jive-dark", options.dark ?? false)
  panel.hidden = true
  pie.classList.add("jive-pie-box")
  pie.hidden = picker.hidden = client === undefined
  pie.innerHTML = ""
  picker.innerHTML = client ? METRICS.map(each => `<option value="${each.metric}">${each.label}</option>`).join("") : ""

  const close = () => {
    selected = undefined
    details.cancel()
    panel.hidden = true
    panel.innerHTML = ""
  }
  const details = latestRead(html => {
    panel.hidden = !html
    panel.innerHTML = html ? `<button type="button" class="jive-close" aria-label="Close">Close</button>${html}` : ""
    panel.querySelector(".jive-close")?.addEventListener("click", close)
  })
  const breakdown = latestRead(html => { pie.innerHTML = html })
  const refreshPanel = () => {
    if (selected && (!client || live)) details.start(inspect(options, selected, live))
  }
  const select = (selection: ActivitySelection) => {
    if (destroyed || selection.workflow !== graph.name) return
    panel.hidden = true
    selected = selection
    refreshPanel()
  }
  const refreshPie = () => {
    if (live) breakdown.start(chart(options, live.reader, live.counts, metric))
  }
  const onPick = () => {
    metric = METRICS.find(each => each.metric === picker.value)?.metric ?? "tasks"
    pie.innerHTML = ""
    refreshPie()
  }
  const onSlice = (event: Event) => {
    const step = (event.target as Element | null)?.closest("[data-step]")?.getAttribute("data-step")
    if (step) select({ workflow: graph.name, key: `step:${step}`, label: nameOf(graph, step) })
  }
  let unsubscribe: (() => void) | undefined
  if (client && queries) {
    const reader = readings(client, queries, graph)
    unsubscribe = client.onUpdate(queries.counts, { workflow: graph.name }, counts => {
      if (destroyed) return
      live = { reader, counts }
      refreshPie()
      refreshPanel()
    }, error => {
      if (destroyed) return
      live = undefined
      breakdown.cancel()
      details.cancel()
      panel.hidden = true
      pie.innerHTML = `<p class="jive-empty">Could not read workflow counts: ${escape(error.message)}</p>`
    })
    picker.addEventListener("change", onPick)
    pie.addEventListener("click", onSlice)
  }
  return {
    select,
    destroy: () => {
      if (destroyed) return
      destroyed = true
      unsubscribe?.()
      picker.removeEventListener("change", onPick)
      pie.removeEventListener("click", onSlice)
      close()
      breakdown.cancel()
      pie.innerHTML = picker.innerHTML = ""
      panel.classList.remove("jive-panel", "jive-dark")
      pie.classList.remove("jive-pie-box")
    },
  }
}
