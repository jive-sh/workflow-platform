// A live view of one workflow: its diagram with the selected metric on every step, queue and end state, a pie of that
// metric across its steps, and a panel for the clicked step or line. Clicking a sub-workflow step draws the workflow it
// runs in the same place, with a trail back. Everything shown is read from the workforce's queries, and the view
// follows the shown workflow's counts as they change.
import type { ConvexClient } from "convex/browser"
import type { DefaultFunctionArgs, FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server"
import type { TaskFile, WorkflowGraph } from "../src/graph"
import { annotateBpmnWithGraph } from "./annotate"
import { figuresOf, linesInto, METRICS, type Metric, spendsTokens, type StepStatsResult, tasksOnLine, tokensOf, type Waits, waitsOf, type WorkflowCounts } from "./figures"
import { layOutBpmn } from "./layout"
import { subWorkflowsWithoutDiagram, subWorkflowToEnter } from "./navigation"
import { escape, linePanel, type PlaceTasks, type StepRun, type StepRuns, stepPanel } from "./panel"
import { type DiagramShape, platformLinesByFlow, type PlatformLine } from "./places"
import { drawWorkflow, type PanelSource } from "./view"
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

/** Where the view goes on the page. */
export interface ViewElements {
  /**
   * The diagram's element. The view sets its width and height: the diagram fills its parent's width, at no less than
   * a scale its names and badges can be read at, so give the parent the width to fill and let it scroll sideways.
   */
  readonly canvas: HTMLElement
  readonly panel: HTMLElement
  /** The metric dropdown; filled by the view. */
  readonly picker: HTMLSelectElement
  readonly pie: HTMLElement
}

export interface WorkflowViewOptions {
  readonly client: ConvexClient
  readonly queries: WorkforceQueries
  /** The workflow's registered name. */
  readonly workflow: string
  /** The workflow's BPMN, with the compiler's jive: attributes; it is laid out when the view opens. */
  readonly bpmn: string
  /**
   * The BPMN of each workflow its sub-workflow steps run, at any depth, by registered name: clicking such a step draws
   * that workflow in this view's place. A step whose workflow has none here opens only its panel, and `summary` names it.
   */
  readonly subWorkflowBpmn?: Readonly<Record<string, string>>
  readonly elements: ViewElements
  readonly dark: boolean
  /** A task's name in the panel, from its fields; its id when absent or when this gives nothing. */
  readonly taskName?: (fields: Readonly<Record<string, unknown>>) => string | undefined
  /** Where a transcript can be opened from this page; null when it can't. */
  readonly fileHref?: (file: TaskFile) => string | null
  /** The organization's own worker services in words, beside the platform's. */
  readonly serviceWords?: Readonly<Record<string, string>>
}

/** How many tasks of a place the panel lists; the rest are counted. */
const PAGE = 20
/** How many finished runs a step's panel lists. */
const RUNS = 6
/** How many times the view tries a query that failed, such as one a busy backend timed out. A query changes nothing, so trying again is safe. */
const QUERY_TRIES = 4

export interface WorkflowView {
  /**
   * What the view drew first, in words: import warnings, any workflow line the diagram has no path for, and any
   * sub-workflow it was given no diagram of.
   */
  readonly summary: string
  readonly selectMetric: (metric: Metric) => void
  /** Opens the panel of a step of the workflow shown now. */
  readonly openStep: (step: string) => void
  readonly destroy: () => void
}

/** One workflow drawn in the view. */
interface ShownWorkflow {
  readonly summary: string
  readonly selectMetric: (metric: Metric) => void
  readonly openStep: (step: string) => void
  readonly destroy: () => void
}

/** Draws `workflow` from `bpmn` in the view's elements, showing `metric`; `enterStep` is asked first when a step is clicked. */
const showWorkflow = async (input: {
  readonly options: WorkflowViewOptions
  readonly workflow: string
  readonly bpmn: string
  readonly metric: Metric
  readonly onMetric: (metric: Metric) => void
  readonly enterStep: (input: { readonly step: string; readonly name: string; readonly graph: WorkflowGraph }) => boolean
}): Promise<ShownWorkflow> => {
  const { options, workflow } = input
  const { client, queries } = options
  const query = async <Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>): Promise<FunctionReturnType<Ref>> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await client.query(ref, args)
      } catch (cause) {
        if (attempt >= QUERY_TRIES) throw cause
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      }
    }
  }
  const graphOf = async (name: string) => {
    const registered = await query(queries.workflow, { workflow: name })
    if (registered === null) throw new Error(`the workflow ${name} is not registered`)
    return registered
  }
  const pageAt = (name: string, place: Place, cursor: string | null, numItems: number) =>
    query(queries.tasksAt, { workflow: name, place, paginationOpts: { numItems, cursor } })
  const nameOf = (fields: Readonly<Record<string, unknown>>, id: string) => options.taskName?.(fields) ?? id
  const hrefOf = options.fileHref ?? (() => null)

  const running = await graphOf(workflow)
  const graph = running.graph
  const innerGraphs = new Map<string, WorkflowGraph>()
  for (const step of graph.steps) if (step.workflow !== undefined) innerGraphs.set(step.workflow.name, (await graphOf(step.workflow.name)).graph)
  let latest: WorkflowCounts = await query(queries.counts, { workflow })

  const laidOut = await layOutBpmn(await annotateBpmnWithGraph({ xml: input.bpmn, graph }))
  let shapes: ReadonlyArray<DiagramShape> = []
  let linesByFlow: ReadonlyMap<string, ReadonlyArray<PlatformLine>> = new Map()
  const stepName = (step: string) =>
    shapes.find((shape) => shape.businessObject.$attrs?.["jive:export"] === step && shape.type !== "bpmn:Process")?.businessObject.name ?? workflowWords(step)
  const lineWords = (line: PlatformLine): string => {
    const from = line.from
    const start =
      "event" in from
        ? `the event ${graph.events.find((event) => event.id === from.event)?.kind ?? from.event}`
        : "step" in from
          ? `${stepName(from.step)} ending "${from.endState}"`
          : `the end state "${from.end}"`
    return `from ${start} to ${"step" in line.to ? stepName(line.to.step) : `the end state "${line.to.end}"`}`
  }

  const placeTasks = (total: number, rows: ReadonlyArray<TaskRow>): PlaceTasks => ({
    total,
    tasks: rows.map((row) => ({
      name: nameOf(row.fields, row.task),
      enteredAt: row.enteredAt,
      lastNote: row.note ?? null,
      ...(row.run !== undefined ? { detail: `${row.run.worker === undefined ? "run by the workforce" : `run by ${row.run.worker}`}, try ${row.run.call}` } : {}),
    })),
  })

  /** The latest finished runs of `step`, newest first. A sub-workflow step's agent runs are its inner workflow's. */
  const runsOf = async (name: string, stepGraph: WorkflowGraph, step: string): Promise<StepRuns> => {
    const graphStep = stepGraph.steps.find((each) => each.id === step)
    if (graphStep?.workflow !== undefined) {
      const innerName = graphStep.workflow.name
      const inner = innerGraphs.get(innerName)
      if (inner === undefined) return { runs: [], from: `The ${workflowWords(innerName)} workflow is not registered.` }
      const each = await Promise.all(inner.steps.filter((one) => one.kind === "agent").map((agentStep) => runsOf(innerName, inner, agentStep.id)))
      return {
        runs: each.flatMap((one) => one.runs).sort((a, b) => b.endedAt - a.endedAt).slice(0, RUNS),
        from: `The runs of the agent steps inside the ${workflowWords(innerName)} workflow, which this step hands its tasks to.`,
      }
    }
    // Newest started first; a run still going has no end yet, so a page a little larger than the list is read.
    const page = await query(queries.stepRuns, { workflow: name, step, paginationOpts: { numItems: RUNS * 3, cursor: null } })
    const finished = page.page.filter((run) => run.endedAt !== undefined).slice(0, RUNS)
    const spends = graphStep?.kind === "agent"
    const runs: Array<StepRun> = []
    for (const run of finished) {
      // Only the task's id comes with a run; its record gives the name.
      const record = await query(queries.task, { workflow: name, task: run.task })
      runs.push({
        taskName: record === null ? run.task : nameOf(record.fields, run.task),
        call: run.call,
        endedAt: run.endedAt!,
        endState: run.endState ?? null,
        error: run.error ?? null,
        agent: run.agent ?? null,
        tokens: spends ? tokensOf(run.spend) : null,
        costUsd: spends ? run.spend.costUsd : null,
        transcripts: run.transcripts.map((file) => ({ name: file.name, href: hrefOf(file) })),
      })
    }
    return { runs, from: "The step's latest runs that have finished, newest first." }
  }

  /** How long the tasks in front of `step` have waited, over every page of its queue. */
  const waitsInFrontOf = async (step: string): Promise<Waits | undefined> => {
    const entered: Array<number> = []
    let cursor: string | null = null
    for (;;) {
      const page: Page<TaskRow> = await pageAt(workflow, { inFrontOf: step }, cursor, 100)
      entered.push(...page.page.map((row) => row.enteredAt))
      if (page.isDone) break
      cursor = page.continueCursor
    }
    return waitsOf(entered, Date.now())
  }
  const statsOf = (step: string) => query(queries.stepStats, { workflow, step, since: 0 })

  const source: PanelSource = {
    step: async ({ step, name }) => {
      const graphStep = graph.steps.find((each) => each.id === step)
      const [page, stats] = await Promise.all([pageAt(workflow, { step }, null, PAGE), statsOf(step)])
      const total = latest.steps.find((each) => each.step === step)?.tasks ?? page.page.length
      const extra: Array<string> = graphStep === undefined ? [] : [...accessWords(graphStep, options.serviceWords)]
      const notes: Array<string> = []
      if (graphStep?.workflow !== undefined) {
        // A sub-workflow step's tasks wait and are worked on inside the sub-workflow.
        const inner = await query(queries.counts, { workflow: graphStep.workflow.name })
        const waiting = inner.lines.reduce((sum, line) => sum + line.tasks, 0)
        const working = inner.steps.reduce((sum, each) => sum + each.tasks, 0)
        extra.push(`Inside the ${name} workflow: ${waiting} waiting on its lines, ${working} being worked on in its steps.`)
        notes.push(`Spend is the ${name} workflow's, for the tasks this step started there.`)
      }
      const spends = graphStep !== undefined && spendsTokens(graphStep, innerGraphs)
      const spend = stats.spend
      const runs = await runsOf(workflow, graph, step).catch((cause): StepRuns => ({ runs: [], from: `Could not read the runs: ${String(cause)}` }))
      return stepPanel({
        name,
        place: placeTasks(total, page.page),
        stats: {
          calls: stats.calls,
          tokens: spends ? { input: spend.fresh + spend.cacheWrite + spend.cacheRead, output: spend.output } : null,
          timePerTaskMs: { median: stats.perTask.wallSeconds.median * 1000, p90: stats.perTask.wallSeconds.p90 * 1000 },
          endStates: stats.endStates.map((end) => ({ end: end.endState, runs: end.runs })),
          over: "all runs so far",
          notes: [...notes, ...(spends ? [`Cost: ${dollars(spend.costUsd)}.`] : []), "Time per task counts the tasks whose runs here have all finished."],
        },
        now: Date.now(),
        extra,
        runs,
      })
    },
    line: async ({ flowId, into, from }) => {
      const carried = linesByFlow.get(flowId) ?? []
      const queues = carried.filter((line) => "step" in line.to)
      const target = queues[0]?.to
      // A drawn line carrying a step's whole queue is paged as that queue, in the order the step takes it.
      const wholeQueue =
        target !== undefined &&
        "step" in target &&
        queues.every((line) => "step" in line.to && line.to.step === target.step) &&
        queues.length === linesInto(graph, target.step).length
      const rows = wholeQueue
        ? (await pageAt(workflow, { inFrontOf: target.step }, null, PAGE)).page
        : (await Promise.all(queues.map((line) => pageAt(workflow, { line: line.id }, null, PAGE))))
            .flatMap((page) => page.page)
            .sort((a, b) => a.enteredAt - b.enteredAt)
            .slice(0, PAGE)
      const total = queues.reduce((sum, line) => sum + tasksOnLine(latest, line.id), 0)
      const extra =
        carried.length > 1
          ? [`This line carries ${carried.length} of the workflow's lines: ${carried.map((line) => `${lineWords(line)} (${tasksOnLine(latest, line.id)} waiting)`).join("; ")}.`]
          : []
      return linePanel({ into, from, place: placeTasks(total, rows), now: Date.now(), extra })
    },
  }

  const drawn = await drawWorkflow({
    xml: laidOut.xml,
    canvas: options.elements.canvas,
    panel: options.elements.panel,
    dark: options.dark,
    source,
    enterStep: (clicked) => input.enterStep({ ...clicked, graph }),
  })
  shapes = drawn.elements() as ReadonlyArray<DiagramShape>
  const places = platformLinesByFlow({ shapes, graph })
  linesByFlow = places.byFlow

  const { picker, pie } = options.elements
  pie.classList.add("jive-pie-box")
  let metric: Metric = input.metric
  let reading = false
  let again = false
  /** Reads the selected metric again; a change that lands while it reads is read once more after. */
  const refresh = async (): Promise<void> => {
    if (reading) {
      again = true
      return
    }
    reading = true
    try {
      const needsStats = metric !== "tasks"
      const stats = new Map(needsStats ? await Promise.all(graph.steps.map(async (step) => [step.id, await statsOf(step.id)] as const)) : [])
      const waits = new Map<string, Waits>()
      if (metric === "time")
        for (const step of graph.steps) {
          const found = await waitsInFrontOf(step.id)
          if (found !== undefined) waits.set(step.id, found)
        }
      const figures = figuresOf({ metric, graph, innerGraphs, counts: latest, stats, waits, stepName, dark: options.dark })
      drawn.setBadges(figures.badges)
      pie.innerHTML = figures.pie
    } catch (cause) {
      // The badges keep their last figures; the pie says the read failed rather than showing old numbers as new.
      pie.innerHTML = `<h3>Could not read ${metric} from the workflow platform</h3><p class="jive-empty">${escape(String(cause))}</p>`
    } finally {
      reading = false
    }
    if (again) {
      again = false
      await refresh()
    }
  }
  picker.innerHTML = METRICS.map((each) => `<option value="${each.metric}">${each.label}</option>`).join("")
  picker.value = metric
  const onPick = () => {
    metric = METRICS.find((each) => each.metric === picker.value)?.metric ?? "tasks"
    input.onMetric(metric)
    void refresh()
  }
  picker.addEventListener("change", onPick)
  const onSlice = (event: Event) => {
    const step = (event.target as Element | null)?.closest("[data-step]")?.getAttribute("data-step")
    if (step !== null && step !== undefined) drawn.openStep(step)
  }
  pie.addEventListener("click", onSlice)
  await refresh()
  const unsubscribe = client.onUpdate(queries.counts, { workflow }, (counts) => {
    latest = counts
    void refresh()
    drawn.refreshPanel()
  })

  const warnings = drawn.importWarnings.length === 0 ? "no import warnings" : `import warnings: ${drawn.importWarnings.join(" | ")}`
  const undrawn = places.undrawn.length === 0 ? "every workflow line is drawn" : `workflow lines with no drawn path: ${places.undrawn.join(", ")}`
  const withoutDiagram = subWorkflowsWithoutDiagram({ graph, diagrams: options.subWorkflowBpmn ?? {} })
  const inner = withoutDiagram.length === 0 ? "" : `; no diagram given for the sub-workflows ${withoutDiagram.join(", ")}`
  return {
    summary: `${laidOut.shapes} shapes, ${laidOut.lines} lines; ${warnings}; ${undrawn}${inner}; version ${running.version}`,
    selectMetric: (next) => {
      picker.value = next
      onPick()
    },
    openStep: drawn.openStep,
    destroy: () => {
      unsubscribe()
      picker.removeEventListener("change", onPick)
      pie.removeEventListener("click", onSlice)
      drawn.destroy()
    },
  }
}


export const mountWorkflowView = async (options: WorkflowViewOptions): Promise<WorkflowView> => {
  const diagrams = options.subWorkflowBpmn ?? {}
  // The workflows from the one the view opened on to the one drawn now; each later one is run by a step of the one before.
  const trail: Array<{ readonly workflow: string; readonly bpmn: string; readonly name: string }> = [
    { workflow: options.workflow, bpmn: options.bpmn, name: workflowWords(options.workflow) },
  ]
  const nav = document.createElement("nav")
  nav.className = "jive-trail"
  nav.setAttribute("aria-label", "Workflows shown")
  options.elements.canvas.before(nav)
  let metric: Metric = "tasks"
  let shown: ShownWorkflow | null = null

  const drawTrail = () => {
    nav.hidden = trail.length < 2
    const back = trail[trail.length - 2]
    const crumbs = trail
      .map((each, depth) => (depth === trail.length - 1 ? `<strong>${escape(each.name)}</strong>` : `<button data-depth="${depth}">${escape(each.name)}</button>`))
      .join(" › ")
    nav.innerHTML = back === undefined ? "" : `<button class="jive-back" data-depth="${trail.length - 2}">Back to ${escape(back.name)}</button> <span class="jive-path">${crumbs}</span>`
  }
  /** Draws the workflow at the end of the trail in place of the one drawn now. */
  const showLast = async (): Promise<ShownWorkflow> => {
    const last = trail[trail.length - 1]!
    shown?.destroy()
    shown = null
    options.elements.panel.hidden = true
    drawTrail()
    const next = await showWorkflow({
      options,
      workflow: last.workflow,
      bpmn: last.bpmn,
      metric,
      onMetric: (picked) => void (metric = picked),
      enterStep: ({ step, name, graph }) => {
        const entered = subWorkflowToEnter({ graph, step, diagrams })
        if (entered === undefined) return false
        trail.push({ ...entered, name })
        // After the click that asked for it is handled, since drawing it destroys the diagram the click came from.
        setTimeout(() => void showLast(), 0)
        return true
      },
    })
    shown = next
    return next
  }
  const onTrail = (event: Event) => {
    const depth = (event.target as Element | null)?.closest("button[data-depth]")?.getAttribute("data-depth")
    if (depth === null || depth === undefined) return
    trail.splice(Number(depth) + 1)
    void showLast()
  }
  nav.addEventListener("click", onTrail)

  const first = await showLast()
  return {
    summary: first.summary,
    selectMetric: (next) => shown?.selectMetric(next),
    openStep: (step) => shown?.openStep(step),
    destroy: () => {
      nav.removeEventListener("click", onTrail)
      nav.remove()
      shown?.destroy()
    },
  }
}
