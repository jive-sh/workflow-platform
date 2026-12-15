// A live view of one workflow: its diagram with the selected metric on every step, queue and end state, a pie of that
// metric across its steps, and a panel for the clicked step or line. Clicking a sub-workflow step draws the workflow it
// runs in the same place, with a trail back. Everything shown is read from the workforce's queries, and the view
// follows the shown workflow's counts as they change. A proposed version, which has no tasks, is drawn from its graph
// alone, and either version can mark what the other lacks. Tapping an element reports its key for comments.
import type { ConvexClient } from "convex/browser"
import type { DefaultFunctionArgs, FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server"
import { generativeResourceNames, type GraphStep, type TaskFile, type WorkflowGraph } from "../src/graph"
import { annotateBpmnWithGraph } from "./annotate"
import { type ComparedSide, differenceMark, type Differences, differenceWords, graphDifferences } from "./compare"
import { type ElementKey, elementKeyOf } from "./element-keys"
import { bpmnOfGraph } from "./graph-bpmn"
import { figuresOf, linesInto, METRICS, type Metric, spendsTokens, type StepStatsResult, tasksInFrontOf, tasksOnLine, tokensOf, type Waits, waitsOf, type WorkflowCounts } from "./figures"
import { layOutBpmn } from "./layout"
import { subWorkflowsWithoutDiagram } from "./navigation"
import { escape, linePanel, type PlaceTasks, type StepRun, type StepRuns, stepPanel } from "./panel"
import { type DiagramShape, platformLinesByFlow, type PlatformLine } from "./places"
import { drawWorkflow, type PanelSource } from "./view"
import type { DiagramPanGroup } from "./linked-panning"
import { accessWords, dollars, workflowWords } from "./words"
import { showDescription } from "./description"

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

/** A workflow running on a workforce: read live through its queries. */
interface LiveSource {
  readonly client: ConvexClient
  readonly queries: WorkforceQueries
  readonly graphs?: never
}

/**
 * A version that isn't running, such as a proposal: each workflow's graph by registered name (the one shown and those
 * its sub-workflow steps run). It has no tasks, so it is drawn with no figures and its panels describe each step.
 */
interface StaticSource {
  readonly graphs: Readonly<Record<string, WorkflowGraph>>
  readonly client?: never
  readonly queries?: never
}

/** What tapping an element of the shown workflow reports: its workflow, its key and its drawn name. */
export interface TappedElement {
  readonly workflow: string
  readonly key: ElementKey
  readonly label: string
}

interface CommonOptions {
  /** The workflow's registered name. */
  readonly workflow: string
  /**
   * The workflow's BPMN, with the compiler's jive: attributes; it is laid out when the view opens. Without it the
   * diagram is written from the workflow's graph (`bpmnOfGraph`), its names the graph's ids in words.
   */
  readonly bpmn?: string
  /**
   * The BPMN of each workflow its sub-workflow steps run, at any depth, by registered name. Clicking such a step draws
   * that workflow in this view's place, from this diagram, or from its graph when none is given here.
   */
  readonly subWorkflowBpmn?: Readonly<Record<string, string>>
  /** Let the host open a sub-workflow by its parent step instead of using this view's in-place trail. */
  readonly onOpenSubWorkflow?: (step: string) => void
  /**
   * Whether the view shows the drawn workflow's description above its diagram, as it does by default; false for a host
   * that shows the description on its own page.
   */
  readonly showDescription?: boolean
  /**
   * Marks this version's differences from another: `differences` from `graphDifferences({ current, proposed })`, and
   * which of the two this view draws. The current version tags what the proposal removes, the proposed one what it adds,
   * and both what it changes; a tapped element's panel says what changed.
   */
  readonly compare?: {
    readonly differences: Differences
    readonly side: ComparedSide
    /** Graphs of the other version, for comparison when opening a sub-workflow. */
    readonly otherGraphs?: Readonly<Record<string, WorkflowGraph>>
  }
  /** Diagrams that mirror this one's pans while keeping their own zoom. */
  readonly panGroup?: DiagramPanGroup
  /**
   * Comments on elements: tapping an element calls `onOpen`, and `counts` puts a count beside each commented element
   * of the workflow shown (by its key). A sub-workflow step, which a tap opens, always shows its count, "+" at zero.
   */
  readonly comments?: {
    readonly counts: ReadonlyMap<ElementKey, number>
    readonly onOpen: (element: TappedElement) => void
  }
  /** Drawn for a touch screen, with pinch, pan and Fit; by default, when the page's main pointer is coarse. */
  readonly touch?: boolean
  readonly elements: ViewElements
  readonly dark: boolean
  /** A task's name in the panel, from its fields; its id when absent or when this gives nothing. */
  readonly taskName?: (fields: Readonly<Record<string, unknown>>) => string | undefined
  /** Where a transcript can be opened from this page; null when it can't. */
  readonly fileHref?: (file: TaskFile) => string | null
  /** The organization's own worker services in words, beside the platform's. */
  readonly serviceWords?: Readonly<Record<string, string>>
}

export type WorkflowViewOptions = (LiveSource | StaticSource) & CommonOptions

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
  /** The comment counts of `workflow`'s elements, by key; shown when that workflow is, now or once it is opened. */
  readonly setCommentCounts: (input: { readonly workflow: string; readonly counts: ReadonlyMap<ElementKey, number> }) => void
  readonly destroy: () => void
}

/** One workflow drawn in the view. */
interface ShownWorkflow {
  readonly summary: string
  readonly selectMetric: (metric: Metric) => void
  readonly openStep: (step: string) => void
  readonly setCommentCounts: (counts: ReadonlyMap<ElementKey, number>) => void
  readonly destroy: () => void
}

/** Where the view reads a workflow from: a live workforce, or a version's graphs alone. */
interface WorkforceReader {
  readonly live: boolean
  readonly workflow: (workflow: string) => Promise<{ readonly graph: WorkflowGraph; readonly version: string } | null>
  readonly counts: (workflow: string) => Promise<WorkflowCounts>
  readonly tasksAt: (input: { readonly workflow: string; readonly place: Place; readonly cursor: string | null; readonly numItems: number }) => Promise<Page<TaskRow>>
  readonly stepStats: (input: { readonly workflow: string; readonly step: string }) => Promise<StepStatsResult>
  readonly stepRuns: (input: { readonly workflow: string; readonly step: string; readonly numItems: number }) => Promise<Page<StepRunRow>>
  readonly task: (input: { readonly workflow: string; readonly task: string }) => Promise<{ readonly fields: Readonly<Record<string, unknown>> } | null>
  /** Follows `workflow`'s counts; returns how to stop. */
  readonly onCounts: (workflow: string, listener: (counts: WorkflowCounts) => void) => () => void
}

const liveReader = (input: { readonly client: ConvexClient; readonly queries: WorkforceQueries }): WorkforceReader => {
  const { client, queries } = input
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
  return {
    live: true,
    workflow: (workflow) => query(queries.workflow, { workflow }),
    counts: (workflow) => query(queries.counts, { workflow }),
    tasksAt: ({ workflow, place, cursor, numItems }) => query(queries.tasksAt, { workflow, place, paginationOpts: { numItems, cursor } }),
    stepStats: ({ workflow, step }) => query(queries.stepStats, { workflow, step, since: 0 }),
    stepRuns: ({ workflow, step, numItems }) => query(queries.stepRuns, { workflow, step, paginationOpts: { numItems, cursor: null } }),
    task: ({ workflow, task }) => query(queries.task, { workflow, task }),
    onCounts: (workflow, listener) => client.onUpdate(queries.counts, { workflow }, listener),
  }
}

const NO_TASKS: Page<never> = { page: [], isDone: true, continueCursor: "" }
const NO_STATS: StepStatsResult = {
  calls: 0,
  running: 0,
  endStates: [],
  spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 },
  wallSeconds: 0,
  perTask: { wallSeconds: { median: 0, p90: 0 } },
}

/** A version that isn't running: its graphs, and no tasks, runs or spend. Its version is "proposed". */
const staticReader = (graphs: Readonly<Record<string, WorkflowGraph>>): WorkforceReader => ({
  live: false,
  workflow: async (workflow) => (Object.hasOwn(graphs, workflow) ? { graph: graphs[workflow]!, version: "proposed" } : null),
  counts: async () => ({ lines: [], steps: [], ends: [] }),
  tasksAt: async () => NO_TASKS,
  stepStats: async () => NO_STATS,
  stepRuns: async () => NO_TASKS,
  task: async () => null,
  onCounts: () => () => {},
})

/** A step of a version that isn't running, described from its graph. */
const describedStep = (input: { readonly name: string; readonly step: GraphStep; readonly access: ReadonlyArray<string> }): string => {
  const { step } = input
  const kind = step.kind === "agent" ? "An agent step" : step.kind === "code" ? "A code step" : `A step that runs the ${workflowWords(step.workflow!.name)} workflow`
  return `<h2>Step: ${escape(input.name)}</h2>
   <p class="jive-sub">${kind}. This version isn't running, so it has no tasks or runs.</p>
   <h3>End states</h3><ul class="jive-ends">${step.endStates.map((end) => `<li>${escape(end)}</li>`).join("")}</ul>
   ${input.access.map((line) => `<p class="jive-sub">${escape(line)}</p>`).join("")}`
}

/** Draws `workflow` from `bpmn` in the view's elements, showing `metric`; `enterStep` is asked first when a step is clicked. */
const showWorkflow = async (input: {
  readonly options: WorkflowViewOptions
  readonly workflow: string
  /** The workflow's BPMN, or undefined to write it from its graph. */
  readonly bpmn: string | undefined
  readonly reader: WorkforceReader
  readonly metric: Metric
  readonly onMetric: (metric: Metric) => void
  /** Draws the workflow a sub-workflow step runs in this one's place; true when it did. */
  readonly enterStep: (input: { readonly step: string; readonly name: string; readonly graph: WorkflowGraph }) => boolean
  readonly newWorkflow: boolean
  readonly commentCounts: ReadonlyMap<ElementKey, number>
  /** The element at the top of the view that holds the drawn workflow's description. */
  readonly description: HTMLElement
}): Promise<ShownWorkflow> => {
  const { options, workflow, reader } = input
  const graphOf = async (name: string) => {
    const registered = await reader.workflow(name)
    if (registered === null) throw new Error(reader.live ? `the workflow ${name} is not registered` : `this version has no workflow ${name}`)
    return registered
  }
  const pageAt = (name: string, place: Place, cursor: string | null, numItems: number) => reader.tasksAt({ workflow: name, place, cursor, numItems })
  const nameOf = (fields: Readonly<Record<string, unknown>>, id: string) => options.taskName?.(fields) ?? id
  const hrefOf = options.fileHref ?? (() => null)

  const running = await graphOf(workflow)
  const graph = running.graph
  showDescription({ element: input.description, graph })
  const innerGraphs = new Map<string, WorkflowGraph>()
  for (const name of new Set(graph.steps.flatMap((step) => step.workflow === undefined ? [] : [step.workflow.name]))) {
    // A host that owns navigation can explain an unavailable child when its address is opened.
    const inner = options.onOpenSubWorkflow === undefined ? await graphOf(name) : await reader.workflow(name).catch(() => null)
    if (inner !== null) innerGraphs.set(name, inner.graph)
  }
  let latest: WorkflowCounts = await reader.counts(workflow)
  const installedModels = (counts: WorkflowCounts) => new Map(counts.steps.map(({ step, modelPriority }) => [step, modelPriority ?? []]))
  let modelPriority = reader.live
    ? installedModels(latest)
    : new Map(graph.steps.map((step) => [step.id, generativeResourceNames(graph, step)]))

  const laidOut = await layOutBpmn(await annotateBpmnWithGraph({ xml: input.bpmn ?? bpmnOfGraph(graph), graph }), { reserveBadgeSpace: reader.live })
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
    const page = await reader.stepRuns({ workflow: name, step, numItems: RUNS * 3 })
    const finished = page.page.filter((run) => run.endedAt !== undefined).slice(0, RUNS)
    const spends = graphStep?.kind === "agent"
    const runs: Array<StepRun> = []
    for (const run of finished) {
      // Only the task's id comes with a run; its record gives the name.
      const record = await reader.task({ workflow: name, task: run.task })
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
  const statsOf = (step: string) => reader.stepStats({ workflow, step })
  const comparison = options.compare
  const otherGraph = comparison?.otherGraphs?.[workflow]
  const differences = workflow === options.workflow ? comparison?.differences
    : otherGraph === undefined ? undefined
    : graphDifferences(comparison?.side === "proposed" ? { current: otherGraph, proposed: graph } : { current: graph, proposed: otherGraph })
  /** What the compared version lacks or has differently about an element, as lines at the top of its panel. */
  const differencesOf = (key: ElementKey | undefined): string => {
    const difference = key === undefined ? undefined : differences?.get(key)
    if (difference === undefined) return ""
    const [head, ...rest] = differenceWords(difference)
    return `<div class="jive-difference"><strong>${escape(head!)}</strong>${rest.map((line) => `<p>${escape(line)}</p>`).join("")}</div>`
  }

  const source: PanelSource = {
    step: async ({ step, name }) => {
      const graphStep = graph.steps.find((each) => each.id === step)
      const extra = graphStep === undefined ? [] : [...accessWords(graphStep, options.serviceWords)]
      const names = modelPriority.get(step) ?? []
      if (names.length > 0) extra.push(`Model priority: ${names.join(" → ")}`)
      if (!reader.live) return differencesOf(`step:${step}`) + (graphStep === undefined ? "" : describedStep({ name, step: graphStep, access: extra }))
      const [page, stats] = await Promise.all([pageAt(workflow, { step }, null, PAGE), statsOf(step)])
      const count = latest.steps.find((each) => each.step === step)
      const total = count?.tasks ?? page.page.length
      if (count?.blockedReason !== undefined) extra.unshift(`Blocked: ${count.blockedReason}`)
      const notes: Array<string> = []
      if (graphStep?.workflow !== undefined) {
        // A sub-workflow step's tasks wait and are worked on inside the sub-workflow.
        const inner = await reader.counts(graphStep.workflow.name)
        const waiting = inner.lines.reduce((sum, line) => sum + line.tasks, 0)
        const working = inner.steps.reduce((sum, each) => sum + each.tasks, 0)
        extra.push(`Inside the ${name} workflow: ${waiting} waiting on its lines, ${working} being worked on in its steps.`)
        notes.push(`Spend is the ${name} workflow's, for the tasks this step started there.`)
      }
      const spends = graphStep !== undefined && spendsTokens(graphStep, innerGraphs)
      const spend = stats.spend
      const runs = await runsOf(workflow, graph, step).catch((cause): StepRuns => ({ runs: [], from: `Could not read the runs: ${String(cause)}` }))
      return differencesOf(`step:${step}`) + stepPanel({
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
      const first = carried[0]
      const lineDifferences = differencesOf(first === undefined ? undefined : `line:${first.id}`)
      if (!reader.live) return `${lineDifferences}<h2>Line into ${escape(into)}</h2><p class="jive-sub">From ${escape(from)}. This version isn't running, so nothing waits on it.</p>`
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
      const total = wholeQueue
        ? tasksInFrontOf({ graph, step: target.step, counts: latest })
        : queues.reduce((sum, line) => sum + tasksOnLine(latest, line.id), 0)
      const extra =
        carried.length > 1
          ? [`This line carries ${carried.length} of the workflow's lines: ${carried.map((line) => `${lineWords(line)} (${tasksOnLine(latest, line.id)} waiting)`).join("; ")}.`]
          : []
      return lineDifferences + linePanel({ into, from, place: placeTasks(total, rows), now: Date.now(), extra })
    },
  }

  const keyOf = (element: { readonly id: string }) => {
    const shape = shapes.find((each) => each.id === element.id)
    return shape === undefined ? undefined : elementKeyOf({ shape, graph, linesByFlow })
  }
  const tapped = (element: { readonly id: string; readonly businessObject: { readonly name?: string } }) => {
    const key = keyOf(element)
    if (key === undefined || options.comments === undefined) return
    const step = key.startsWith("step:") ? key.slice("step:".length) : undefined
    const label = element.businessObject.name ?? (step === undefined ? key : stepName(step))
    options.comments.onOpen({ workflow, key, label: label === "" ? key : label })
  }
  const drawn = await drawWorkflow({
    xml: laidOut.xml,
    modelPriority,
    canvas: options.elements.canvas,
    panel: options.elements.panel,
    dark: options.dark,
    source,
    enterStep: (clicked) => input.enterStep({ ...clicked, graph }),
    onTap: tapped,
    onCommentBadge: tapped,
    touch: options.touch ?? matchMedia("(pointer: coarse)").matches,
    ...(options.panGroup === undefined ? {} : { panGroup: options.panGroup }),
  })
  shapes = drawn.elements() as ReadonlyArray<DiagramShape>
  const places = platformLinesByFlow({ shapes, graph })
  linesByFlow = places.byFlow
  const idsByKey = new Map<ElementKey, string>()
  for (const shape of shapes) {
    if ((shape as { readonly labelTarget?: unknown }).labelTarget !== undefined) continue
    const key = elementKeyOf({ shape, graph, linesByFlow })
    if (key !== undefined && !idsByKey.has(key)) idsByKey.set(key, shape.id)
  }
  if (comparison !== undefined) {
    const marks = new Map<string, { readonly tag?: string; readonly marker: string }>()
    if (input.newWorkflow) {
      for (const id of idsByKey.values()) marks.set(id, { marker: "jive-added" })
    }
    for (const [key, difference] of differences ?? []) {
      const id = idsByKey.get(key)
      const mark = differenceMark({ difference, side: comparison.side })
      if (id !== undefined && mark !== undefined) marks.set(id, mark)
    }
    drawn.setMarks(marks)
  }
  /** Sub-workflow steps always show their count, since a tap opens their workflow rather than their comments. */
  const setCommentCounts = (counts: ReadonlyMap<ElementKey, number>) => {
    if (options.comments === undefined) return
    const byId = new Map<string, number>()
    for (const step of graph.steps) if (step.kind === "workflow") byId.set(idsByKey.get(`step:${step.id}`) ?? "", counts.get(`step:${step.id}`) ?? 0)
    for (const [key, count] of counts) {
      const id = idsByKey.get(key)
      if (id !== undefined && count > 0) byId.set(id, count)
    }
    byId.delete("")
    drawn.setCommentCounts(byId)
  }
  setCommentCounts(input.commentCounts)

  const { picker, pie } = options.elements
  pie.classList.add("jive-pie-box")
  let metric: Metric = input.metric
  let reading = false
  let again = false
  /** Reads the selected metric again; a change that lands while it reads is read once more after. */
  let refresh = async (): Promise<void> => {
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
  if (!reader.live) {
    // Nothing runs on a version that isn't running: no figures and no pie.
    refresh = async () => {
      drawn.setBadges({ steps: {}, queues: {}, ends: {} })
      pie.innerHTML = ""
    }
  }
  picker.hidden = !reader.live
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
  const unsubscribe = reader.onCounts(workflow, (counts) => {
    latest = counts
    modelPriority = installedModels(counts)
    drawn.setModelPriority(modelPriority)
    void refresh()
    drawn.refreshPanel()
  })

  const warnings = drawn.importWarnings.length === 0 ? "no import warnings" : `import warnings: ${drawn.importWarnings.join(" | ")}`
  const undrawn = places.undrawn.length === 0 ? "every workflow line is drawn" : `workflow lines with no drawn path: ${places.undrawn.join(", ")}`
  const withoutDiagram = subWorkflowsWithoutDiagram({ graph, diagrams: options.subWorkflowBpmn ?? {} })
  const inner = withoutDiagram.length === 0 ? "" : `; drawn from their graphs, with no diagram given: the sub-workflows ${withoutDiagram.join(", ")}`
  return {
    summary: `${laidOut.shapes} shapes, ${laidOut.lines} lines; ${warnings}; ${undrawn}${inner}; version ${running.version}`,
    selectMetric: (next) => {
      picker.value = next
      onPick()
    },
    openStep: drawn.openStep,
    setCommentCounts,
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
  const reader = options.graphs !== undefined ? staticReader(options.graphs) : liveReader({ client: options.client, queries: options.queries })
  const commentCounts = new Map<string, ReadonlyMap<ElementKey, number>>(options.comments === undefined ? [] : [[options.workflow, options.comments.counts]])
  // The workflows from the one the view opened on to the one drawn now; each later one is run by a step of the one before.
  const trail: Array<{ readonly workflow: string; readonly bpmn: string | undefined; readonly name: string }> = [
    { workflow: options.workflow, bpmn: options.bpmn, name: workflowWords(options.workflow) },
  ]
  const nav = document.createElement("nav")
  nav.className = "jive-trail"
  nav.setAttribute("aria-label", "Workflows shown")
  options.elements.canvas.before(nav)
  // What the drawn workflow does, above everything else the view draws for it, unless the host shows it itself.
  const description = document.createElement("p")
  description.className = "jive-description"
  description.hidden = true
  if (options.showDescription !== false) nav.before(description)
  let metric: Metric = "tasks"
  let shown: ShownWorkflow | null = null
  let drawGeneration = 0

  const drawTrail = (newWorkflow: boolean) => {
    nav.hidden = trail.length < 2
    const back = trail[trail.length - 2]
    const crumbs = trail
      .map((each, depth) => (depth === trail.length - 1 ? `<strong>${escape(each.name)}</strong>` : `<button data-depth="${depth}">${escape(each.name)}</button>`))
      .join(" › ")
    const note = newWorkflow ? '<span class="jive-new-workflow">New workflow</span>' : ""
    nav.innerHTML = back === undefined ? "" : `<button class="jive-back" data-depth="${trail.length - 2}">Back to ${escape(back.name)}</button> <span class="jive-path">${crumbs}</span>${note}`
  }
  /** Draws the workflow at the end of the trail in place of the one drawn now. */
  const showLast = async (): Promise<ShownWorkflow> => {
    const generation = ++drawGeneration
    const last = trail[trail.length - 1]!
    shown?.destroy()
    shown = null
    options.elements.panel.hidden = true
    const otherGraphs = options.compare?.otherGraphs
    const newWorkflow = trail.length > 1 && options.compare?.side === "proposed"
      && otherGraphs !== undefined && !Object.hasOwn(otherGraphs, last.workflow)
    drawTrail(newWorkflow)
    const next = await showWorkflow({
      options,
      workflow: last.workflow,
      bpmn: last.bpmn,
      reader,
      metric,
      newWorkflow,
      onMetric: (picked) => void (metric = picked),
      commentCounts: commentCounts.get(last.workflow) ?? new Map(),
      description,
      enterStep: ({ step, graph, name }) => {
        const inner = graph.steps.find((one) => one.id === step)?.workflow?.name
        if (inner === undefined) return false
        if (options.onOpenSubWorkflow !== undefined) {
          options.onOpenSubWorkflow(step)
          return true
        }
        trail.push({ workflow: inner, bpmn: Object.hasOwn(diagrams, inner) ? diagrams[inner] : undefined, name })
        // After the click that asked for it is handled, since drawing it destroys the diagram the click came from.
        setTimeout(() => {
          if (generation === drawGeneration) void showLast()
        }, 0)
        return true
      },
    })
    if (generation === drawGeneration) shown = next
    else next.destroy()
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
    setCommentCounts: ({ workflow, counts }) => {
      commentCounts.set(workflow, counts)
      if (trail[trail.length - 1]?.workflow === workflow) shown?.setCommentCounts(counts)
    },
    destroy: () => {
      drawGeneration++
      nav.removeEventListener("click", onTrail)
      nav.remove()
      description.remove()
      shown?.destroy()
    },
  }
}
