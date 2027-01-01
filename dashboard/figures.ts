// The figures a workflow view shows for its selected metric: the badge on each step, on each step's queue and on each end
// state, and the pie splitting the metric across steps. Worked out from query results already read, so it is the same
// for a live view and a test.
import { Array as Arr, Option, Record } from "effect";
import type { Infer } from "convex/values";
import type { GraphStep, WorkflowGraph } from "../src/graph";
import type { Immutable } from "../src/immutable";
import type * as Wire from "./query-validators";
import { taskCountText } from "./activity-readings";
import { escape } from "./panel";
import { pieHtml, type PieSlice, topSlices } from "./pie";
import { dollars, duration, tokenWords } from "./words";

/** What every box and queue badge shows, picked in the view's dropdown. */
export type Metric = "tasks" | "time" | "tokens" | "cost";
export const METRICS: ReadonlyArray<{ readonly metric: Metric; readonly label: string }> = [
  { metric: "tasks", label: "Tasks" },
  { metric: "time", label: "Time" },
  { metric: "tokens", label: "Tokens" },
  { metric: "cost", label: "Cost" },
];

/** The workforce's `counts`: the tasks on every line, in every step and at every end state. */
export type WorkflowCounts = Immutable<Infer<typeof Wire.workflowCounts>>;

/** The parts of the workforce's `stepStats` the figures read. */
export type StepStatsResult = Immutable<Infer<typeof Wire.stepStats>>;

/** How long the tasks in front of a step have waited, in milliseconds. */
export interface Waits {
  readonly median: number;
  readonly longest: number;
}

/**
 * The words on the diagram's badges, keyed by the graph step ID and the end state's name:
 * on each step, on the line into each step (its queue), and on each end state. An element with no words gets no badge.
 */
export interface Badges {
  readonly steps: Readonly<Record<string, string>>;
  readonly queues: Readonly<Record<string, string>>;
  readonly ends: Readonly<Record<string, string>>;
}

export const tokensOf = (spend: StepStatsResult["spend"]): number => spend.fresh + spend.cacheWrite + spend.cacheRead + spend.output;

/** When a step's figures leave its older runs out: from when they count, and none when they count every run. */
export const countedSinceOf = (stats: StepStatsResult): Option.Option<number> => Option.fromUndefinedOr(stats.countedSince);

/** Says which steps' slices count only their newest runs; nothing when every slice counts all of them. */
const leftOutNote = (names: ReadonlyArray<string>): string =>
  Arr.match(names, {
    onEmpty: () => "",
    onNonEmpty: (all) => {
      const who = all.length === 1 ? "it has" : "they have";
      return `<p class="jive-note">Only the newest runs are counted for ${escape(all.join(", "))}: ${who} more runs than one read can count, so older ones are left out.</p>`;
    },
  });

/** Tokens and cost apply to agent steps, and to sub-workflow steps whose inner workflow has agent steps. */
export const spendsTokens = (step: GraphStep, innerGraphs: ReadonlyMap<string, WorkflowGraph>): boolean =>
  step.kind === "agent" ||
  Option.exists(
    Option.flatMap(Option.fromUndefinedOr(step.workflow), ({ name }) => Option.fromUndefinedOr(innerGraphs.get(name))),
    (inner) => inner.steps.some((each) => each.kind === "agent"),
  );

/** Every line into `step`: its whole queue. */
export const linesInto = (graph: WorkflowGraph, step: string) => graph.lines.filter((line) => "step" in line.to && line.to.step === step);

const tasksIn = (maybePlace: Option.Option<{ readonly tasks: number }>): number => Option.match(maybePlace, { onNone: () => 0, onSome: ({ tasks }) => tasks });
export const tasksOnLine = (counts: WorkflowCounts, line: string): number => tasksIn(Arr.findFirst(counts.lines, (each) => each.line === line));
/** Each step's tasks moved to it by hand, waiting in its own queue: none from a server that doesn't say. */
const movedOf = (counts: WorkflowCounts) => Option.getOrElse(Option.fromUndefinedOr(counts.manual), () => []);
export const tasksMovedTo = (counts: WorkflowCounts, step: string): number => tasksIn(Arr.findFirst(movedOf(counts), (each) => each.step === step));
export const tasksMoved = (counts: WorkflowCounts): number => movedOf(counts).reduce((sum, each) => sum + each.tasks, 0);

/** The median and longest of how long tasks have waited, given when each entered its queue; none for an empty queue. */
export const findWaits = (entered: ReadonlyArray<number>, now: number): Option.Option<Waits> => {
  const waits = entered.map((at) => now - at).sort((a, b) => a - b);
  return Option.all({ median: Arr.get(waits, Math.ceil(waits.length / 2) - 1), longest: Arr.last(waits) });
};

/** What the figures are worked out from. `stats` and `waits` are needed only for the metrics that read them. */
export interface FiguresInput {
  readonly metric: Metric;
  readonly graph: WorkflowGraph;
  readonly innerGraphs: ReadonlyMap<string, WorkflowGraph>;
  readonly counts: WorkflowCounts;
  readonly stats: ReadonlyMap<string, StepStatsResult>;
  readonly waits: ReadonlyMap<string, Waits>;
  readonly stepName: (step: string) => string;
  readonly dark: boolean;
}

/** The badges and the pie of the selected metric. */
export const figuresOf = (input: FiguresInput): { readonly badges: Badges; readonly pie: string } => {
  const steps: Record<string, string> = {};
  const queues: Record<string, string> = {};
  const ends: Record<string, string> = {};
  const slices: Array<PieSlice> = [];
  /** The steps whose slice counts only their newest runs. */
  const leftOut: Array<string> = [];
  const sliceOfStats = (step: GraphStep, stats: StepStatsResult, slice: Pick<PieSlice, "value" | "words">) => {
    slices.push({ maybeStep: Option.some(step.id), label: input.stepName(step.id), ...slice });
    if (Option.isSome(countedSinceOf(stats))) leftOut.push(input.stepName(step.id));
  };
  const pieOf = (title: string, wordsOf: (value: number) => string, empty: string) =>
    pieHtml({ title, slices: topSlices({ slices, wordsOf }), dark: input.dark, empty }) + leftOutNote(leftOut);
  const done = (pie: string) => {
    for (const count of input.counts.steps) {
      if (Option.isNone(Option.fromUndefinedOr(count.blockedReason))) continue;
      steps[count.step] = Option.match(Record.get(steps, count.step), { onNone: () => "Blocked", onSome: (figure) => `Blocked · ${figure}` });
    }
    return { badges: { steps, queues, ends }, pie };
  };

  if (input.metric === "tasks") {
    for (const step of input.graph.steps) {
      const running = tasksIn(Arr.findFirst(input.counts.steps, (each) => each.step === step.id));
      const waiting = linesInto(input.graph, step.id).reduce((total, line) => total + tasksOnLine(input.counts, line.id), 0);
      steps[step.id] = taskCountText({ status: "running", maybeValue: Option.some(running) });
      queues[step.id] = taskCountText({ status: "queued", maybeValue: Option.some(waiting) });
      slices.push({ maybeStep: Option.some(step.id), label: input.stepName(step.id), value: running, words: `${running} ${running === 1 ? "task" : "tasks"}` });
    }
    for (const end of input.counts.ends) ends[end.end] = `${end.tasks}`;
    return done(pieOf("Tasks in each step now", (n) => `${n} tasks`, "No task is in a step now."));
  }

  if (input.metric === "time") {
    for (const step of input.graph.steps) {
      const maybeFinished = Option.filter(Option.fromUndefinedOr(input.stats.get(step.id)), (own) => own.calls - own.running > 0);
      if (Option.isSome(maybeFinished)) {
        const { perTask, wallSeconds } = maybeFinished.value;
        steps[step.id] = `median ${duration(perTask.wallSeconds.median * 1000)}`;
        sliceOfStats(step, maybeFinished.value, { value: wallSeconds, words: duration(wallSeconds * 1000) });
      }
      const maybeWaits = Option.fromUndefinedOr(input.waits.get(step.id));
      if (Option.isSome(maybeWaits)) queues[step.id] = `waited median ${duration(maybeWaits.value.median)}, longest ${duration(maybeWaits.value.longest)}`;
    }
    return done(pieOf("Time spent in each step", (seconds) => duration(seconds * 1000), "No step has finished a run yet."));
  }

  // Tokens and cost: only steps that spend them get a badge, and a queue gets none.
  for (const step of input.graph.steps) {
    const maybeOwn = Option.fromUndefinedOr(input.stats.get(step.id));
    if (Option.isNone(maybeOwn) || !spendsTokens(step, input.innerGraphs)) continue;
    const { spend } = maybeOwn.value;
    const value = input.metric === "tokens" ? tokensOf(spend) : spend.costUsd;
    const words = input.metric === "tokens" ? tokenWords(value) : dollars(value);
    steps[step.id] = words;
    sliceOfStats(step, maybeOwn.value, { value, words });
  }
  return input.metric === "tokens"
    ? done(pieOf("Tokens by step", tokenWords, "No agent step has spent tokens yet."))
    : done(pieOf("Cost by step", dollars, "No agent step has spent anything yet."));
};
