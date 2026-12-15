// The figures a workflow view shows for its selected metric: the badge on each step, on each step's queue and on each end
// state, and the pie splitting the metric across steps. Worked out from query results already read, so it is the same
// for a live view and a test.
import { inputQueuesOf, type GraphStep, type WorkflowGraph } from "../src/graph"
import { pieHtml, type PieSlice, topSlices } from "./pie"
import { dollars, duration, tokenWords } from "./words"

/** What every box and queue badge shows, picked in the view's dropdown. */
export type Metric = "tasks" | "time" | "tokens" | "cost"
export const METRICS: ReadonlyArray<{ readonly metric: Metric; readonly label: string }> = [
  { metric: "tasks", label: "Tasks" },
  { metric: "time", label: "Time" },
  { metric: "tokens", label: "Tokens" },
  { metric: "cost", label: "Cost" },
]

/** The workforce's `counts`: the tasks on every line, in every step and at every end state. */
export interface WorkflowCounts {
  readonly lines: ReadonlyArray<{ readonly line: string; readonly tasks: number }>
  readonly steps: ReadonlyArray<{ readonly step: string; readonly tasks: number; readonly blockedReason?: string; readonly modelPriority?: ReadonlyArray<string> }>
  readonly ends: ReadonlyArray<{ readonly end: string; readonly tasks: number }>
}

/** The parts of the workforce's `stepStats` the figures read. */
export interface StepStatsResult {
  readonly calls: number
  readonly running: number
  readonly endStates: ReadonlyArray<{ readonly endState: string; readonly runs: number }>
  readonly spend: { readonly fresh: number; readonly cacheWrite: number; readonly cacheRead: number; readonly output: number; readonly costUsd: number }
  readonly wallSeconds: number
  readonly perTask: { readonly wallSeconds: { readonly median: number; readonly p90: number } }
}

/** How long the tasks in front of a step have waited, in milliseconds. */
export interface Waits {
  readonly median: number
  readonly longest: number
}

/**
 * The words on the diagram's badges, keyed by the step's id (its BPMN jive:export) and the end state's name (jive:end):
 * on each step, on the line into each step (its queue), and on each end state. An element with no words gets no badge.
 */
export interface Badges {
  readonly steps: Readonly<Record<string, string>>
  readonly queues: Readonly<Record<string, string>>
  readonly ends: Readonly<Record<string, string>>
}

export const tokensOf = (spend: StepStatsResult["spend"]): number => spend.fresh + spend.cacheWrite + spend.cacheRead + spend.output

/** Tokens and cost apply to agent steps, and to sub-workflow steps whose inner workflow has agent steps. */
export const spendsTokens = (step: GraphStep, innerGraphs: ReadonlyMap<string, WorkflowGraph>): boolean =>
  step.kind === "agent" || (step.workflow !== undefined && innerGraphs.get(step.workflow.name)?.steps.some((each) => each.kind === "agent") === true)

/** The lines drawn in the diagram, excluding manual entries. */
export const linesInto = (graph: WorkflowGraph, step: string) => graph.lines.filter((line) => "step" in line.to && line.to.step === step)

export const tasksOnLine = (counts: WorkflowCounts, line: string): number => counts.lines.find((each) => each.line === line)?.tasks ?? 0

export const tasksInFrontOf = (input: { readonly graph: WorkflowGraph; readonly step: string; readonly counts: WorkflowCounts }): number =>
  inputQueuesOf(input.graph).filter((queue) => queue.step === input.step).reduce((sum, queue) => sum + tasksOnLine(input.counts, queue.line), 0)

/** The median and longest of how long tasks have waited, given when each entered its queue. */
export const waitsOf = (entered: ReadonlyArray<number>, now: number): Waits | undefined => {
  const waits = entered.map((at) => now - at).sort((a, b) => a - b)
  return waits.length === 0 ? undefined : { median: waits[Math.ceil(waits.length / 2) - 1]!, longest: waits[waits.length - 1]! }
}

/** What the figures are worked out from. `stats` and `waits` are needed only for the metrics that read them. */
export interface FiguresInput {
  readonly metric: Metric
  readonly graph: WorkflowGraph
  readonly innerGraphs: ReadonlyMap<string, WorkflowGraph>
  readonly counts: WorkflowCounts
  readonly stats: ReadonlyMap<string, StepStatsResult>
  readonly waits: ReadonlyMap<string, Waits>
  readonly stepName: (step: string) => string
  readonly dark: boolean
}

/** The badges and the pie of the selected metric. */
export const figuresOf = (input: FiguresInput): { readonly badges: Badges; readonly pie: string } => {
  const steps: Record<string, string> = {}
  const queues: Record<string, string> = {}
  const ends: Record<string, string> = {}
  const slices: Array<PieSlice> = []
  const pieOf = (title: string, wordsOf: (value: number) => string, empty: string) =>
    pieHtml({ title, slices: topSlices({ slices, wordsOf }), dark: input.dark, empty })
  const done = (pie: string) => {
    for (const { step, blockedReason } of input.counts.steps) {
      if (blockedReason === undefined) continue
      const figure = steps[step]
      steps[step] = figure === undefined ? "Blocked" : `Blocked · ${figure}`
    }
    return { badges: { steps, queues, ends }, pie }
  }

  if (input.metric === "tasks") {
    for (const step of input.graph.steps) {
      const running = input.counts.steps.find((each) => each.step === step.id)?.tasks ?? 0
      steps[step.id] = `${running} running`
      queues[step.id] = `${tasksInFrontOf({ graph: input.graph, step: step.id, counts: input.counts })} queued`
      slices.push({ step: step.id, label: input.stepName(step.id), value: running, words: `${running} ${running === 1 ? "task" : "tasks"}` })
    }
    for (const end of input.counts.ends) ends[end.end] = `${end.tasks}`
    return done(pieOf("Tasks in each step now", (n) => `${n} tasks`, "No task is in a step now."))
  }

  if (input.metric === "time") {
    for (const step of input.graph.steps) {
      const own = input.stats.get(step.id)
      if (own !== undefined && own.calls - own.running > 0) {
        steps[step.id] = `median ${duration(own.perTask.wallSeconds.median * 1000)}`
        slices.push({ step: step.id, label: input.stepName(step.id), value: own.wallSeconds, words: duration(own.wallSeconds * 1000) })
      }
      const waits = input.waits.get(step.id)
      if (waits !== undefined) queues[step.id] = `waited median ${duration(waits.median)}, longest ${duration(waits.longest)}`
    }
    return done(pieOf("Time spent in each step", (seconds) => duration(seconds * 1000), "No step has finished a run yet."))
  }

  // Tokens and cost: only steps that spend them get a badge, and a queue gets none.
  for (const step of input.graph.steps) {
    const own = input.stats.get(step.id)
    if (own === undefined || !spendsTokens(step, input.innerGraphs)) continue
    const value = input.metric === "tokens" ? tokensOf(own.spend) : own.spend.costUsd
    const words = input.metric === "tokens" ? tokenWords(value) : dollars(value)
    steps[step.id] = words
    slices.push({ step: step.id, label: input.stepName(step.id), value, words })
  }
  return input.metric === "tokens"
    ? done(pieOf("Tokens by step", tokenWords, "No agent step has spent tokens yet."))
    : done(pieOf("Cost by step", dollars, "No agent step has spent anything yet."))
}
