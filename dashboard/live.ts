import type { ConvexClient } from "convex/browser";
import type { DefaultFunctionArgs, FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import type { Infer } from "convex/values";
import { Array as Arr, Effect, Option, Predicate, Record, Result, Schedule, Schema } from "effect";
import { generativeResourceNames, type GraphLine, type GraphStep, type LineLimit, type TaskFile, type WorkflowGraph } from "../src/graph";
import { modelGroupOf } from "../src/graph-reads";
import { idWords, outcomeLabel } from "../src/outcome-labels";
import type { Immutable } from "../src/immutable";
import type { ActivityRuntime } from "../src/activity";
import type { ActivityData, ActivitySelection } from "./activity";
import { differenceWords } from "./compare";
import {
  countedSinceOf,
  figuresOf,
  linesInto,
  METRICS,
  type Metric,
  spendsTokens,
  type StepStatsResult,
  tasksMoved,
  tasksMovedTo,
  tasksOnLine,
  tokensOf,
  type WorkflowCounts,
} from "./figures";
import { escape, linePanel, type PlaceTasks, type StepRuns, stepPanelWithQueue } from "./panel";
import type * as Wire from "./query-validators";
import { accessWords, dollars, duration, modelChoiceWords, workflowWords } from "./words";

type Query<Args extends DefaultFunctionArgs, Result> = FunctionReference<"query", "public", Args, Result>;

type Place = Immutable<Infer<typeof Wire.place>>;
type Paging = Infer<typeof Wire.paging>;

/** A task at a place, as the workforce's `tasksAt` returns it. */
export type TaskRow = Immutable<Infer<typeof Wire.taskRow>>;

interface Page<Row> {
  readonly page: ReadonlyArray<Row>;
  readonly isDone: boolean;
  readonly continueCursor: string;
}

/** One run from the workforce's `stepRuns`, newest started first. */
export type StepRunRow = Immutable<Infer<typeof Wire.stepRunRow>>;

/** The workforce's public queries the view reads, as the app exports them (`api.workforce` in a Convex app). */
export interface WorkforceQueries {
  readonly workflow: Query<{ workflow: string }, Readonly<Infer<typeof Wire.registered>>>;
  readonly counts: Query<{ workflow: string }, WorkflowCounts>;
  readonly tasksAt: Query<{ workflow: string; place: Place; paginationOpts: Paging }, Page<TaskRow>>;
  readonly stepStats: Query<{ workflow: string; step: string; since: number }, StepStatsResult>;
  readonly stepRuns: Query<{ workflow: string; step: string; paginationOpts: Paging }, Page<StepRunRow>>;
  readonly task: Query<{ workflow: string; task: string }, Immutable<Infer<typeof Wire.taskFields>>>;
}

/** What to inspect and where, after `...INSPECTION_DEFAULTS`. */
export interface WorkflowInspectionOptions {
  readonly graph: WorkflowGraph;
  /** Where the workforce answers. With none, only the definition is shown. */
  readonly maybeLive: Option.Option<{ readonly client: ConvexClient; readonly queries: WorkforceQueries }>;
  readonly maybeCompare: ActivityData["maybeCompare"];
  readonly elements: {
    readonly panel: HTMLElement;
    readonly picker: HTMLSelectElement;
    readonly pie: HTMLElement;
  };
  readonly dark: boolean;
  /** A task's name in the panel, from its fields; with none it is shown by its id. */
  readonly findTaskName: (fields: Readonly<Record<string, unknown>>) => Option.Option<string>;
  /** Where a transcript can be opened from this page; none when it can't. */
  readonly findFileHref: (file: TaskFile) => Option.Option<string>;
  /** The organization's own worker services in words, beside the platform's. */
  readonly serviceWords: Readonly<Record<string, string>>;
  /**
   * The latest readings the activity diagram beside the panel shows (its `maybeRuntime`), so a step's model priority names
   * each choice's account as the diagram's model box does. With none, the panel names the models alone.
   */
  readonly findDiagramReadings: () => Option.Option<ActivityRuntime>;
}
/** Inspects a definition alone, in light colours, and shows tasks by their ids. */
export const INSPECTION_DEFAULTS = {
  maybeLive: Option.none(),
  maybeCompare: Option.none(),
  dark: false,
  findTaskName: () => Option.none<string>(),
  findFileHref: () => Option.none<string>(),
  serviceWords: {},
  findDiagramReadings: () => Option.none<ActivityRuntime>(),
} as const;

export interface WorkflowInspection {
  readonly select: (selection: ActivitySelection) => void;
  /** Stop following counts and release the three elements. The host owns the client. */
  readonly destroy: () => void;
}

const PAGE = 20;
const RUNS = 6;
/** The first page of a query, whose cursor is null. */
const firstPage = (numItems: number) => encodePage({ numItems, cursor: Option.none() });
const encodePage = Schema.encodeSync(Schema.Struct({ numItems: Schema.Number, cursor: Schema.OptionFromNullOr(Schema.String) }));

const readings = (client: ConvexClient, queries: WorkforceQueries, graph: WorkflowGraph) => {
  const workflow = graph.name;
  // Retry transient query failures. Changing selections or unmounting interrupts reads and their retries.
  const query = <Ref extends FunctionReference<"query">>(ref: Ref, args: FunctionArgs<Ref>) =>
    Effect.retry(
      Effect.tryPromise({
        try: (): Promise<FunctionReturnType<Ref>> => client.query(ref, args),
        // A reader sees this text, so an error gives its message without its class name in front.
        catch: (cause) => (Predicate.isError(cause) ? cause.message : String(cause)),
      }),
      { times: 3, schedule: Schedule.exponential(400) },
    );

  const children = new Map<string, WorkflowGraph>();
  /** The graph of a workflow a step runs, read once; none when it isn't registered. */
  const child = Effect.fn(function* (name: string) {
    const maybeKnown = Option.fromUndefinedOr(children.get(name));
    if (Option.isSome(maybeKnown)) return maybeKnown;
    const maybeRegistered = Option.fromNullOr(yield* query(queries.workflow, { workflow: name }));
    if (Option.isSome(maybeRegistered)) children.set(name, maybeRegistered.value.graph);
    return Option.map(maybeRegistered, ({ graph }) => graph);
  });
  const stats = (step: string) => query(queries.stepStats, { workflow, step, since: 0 });
  const tasks = (place: Place) => query(queries.tasksAt, { workflow, place, paginationOpts: firstPage(PAGE) });
  const runs = (workflow: string, step: string) => query(queries.stepRuns, { workflow, step, paginationOpts: firstPage(RUNS * 3) });
  return {
    child,
    children,
    stats,
    tasks,
    runs,
    counts: (workflow: string) => query(queries.counts, { workflow }),
    task: (workflow: string, task: string) => query(queries.task, { workflow, task }),
  };
};

type Readings = ReturnType<typeof readings>;

const activityOf = (step: GraphStep) => Option.fromUndefinedOr(step.activity);
const nameOf = (graph: WorkflowGraph, id: string) =>
  Option.match(
    Option.flatMap(
      Arr.findFirst(graph.steps, (step) => step.id === id),
      activityOf,
    ),
    { onNone: () => workflowWords(id), onSome: ({ title }) => title },
  );
/** The name of the workflow a step runs; none for a step of its own. */
const subWorkflowOf = (step: GraphStep) => Option.map(Option.fromUndefinedOr(step.workflow), ({ name }) => name);

const chart = Effect.fn(function* (options: WorkflowInspectionOptions, reader: Readings, counts: WorkflowCounts, metric: Metric) {
  const { graph } = options;
  const stats = new Map<string, StepStatsResult>();
  if (metric !== "tasks") {
    yield* Effect.forEach(
      graph.steps,
      (step) =>
        Effect.gen(function* () {
          const maybeName = subWorkflowOf(step);
          if (Option.isSome(maybeName) && metric !== "time") yield* reader.child(maybeName.value);
          stats.set(step.id, yield* reader.stats(step.id));
        }),
      { concurrency: "unbounded", discard: true },
    );
  }
  return figuresOf({
    metric,
    graph,
    counts,
    stats,
    innerGraphs: reader.children,
    waits: new Map(),
    dark: options.dark,
    stepName: (id) => nameOf(graph, id),
  }).pie;
});

const taskName = (options: WorkflowInspectionOptions, fields: TaskRow["fields"], id: string) => Option.getOrElse(options.findTaskName(fields), () => id);

const runBy = ({ call, ...run }: Option.Option.Value<ReturnType<typeof runOf>>) =>
  `${Option.match(Option.fromUndefinedOr(run.worker), { onNone: () => "run by the workforce", onSome: (worker) => `run by ${worker}` })}, try ${call}`;
const runOf = (row: TaskRow) => Option.fromUndefinedOr(row.run);

const placeTasks = (options: WorkflowInspectionOptions, total: number, rows: ReadonlyArray<TaskRow>): PlaceTasks => ({
  total,
  tasks: rows.map((row) => ({
    name: taskName(options, row.fields, row.task),
    enteredAt: row.enteredAt,
    maybeLastNote: Option.fromUndefinedOr(row.note),
    maybeDetail: Option.map(runOf(row), runBy),
  })),
});

const finishedRuns = Effect.fn(function* (options: WorkflowInspectionOptions, reader: Readings, graph: WorkflowGraph, step: GraphStep) {
  // The query gives newest starts first, including runs that haven't finished.
  const page = yield* reader.runs(graph.name, step.id);
  const finished = page.page
    .flatMap((run) => Option.toArray(Option.map(Option.fromUndefinedOr(run.endedAt), (endedAt) => ({ ...run, endedAt }))))
    .slice(0, RUNS);
  return yield* Effect.forEach(finished, (run) =>
    Effect.gen(function* () {
      const maybeRecord = Option.fromNullOr(yield* reader.task(graph.name, run.task));
      const maybeSpend = step.kind === "agent" ? Option.some(run.spend) : Option.none();
      return {
        taskName: Option.match(maybeRecord, { onNone: () => run.task, onSome: ({ fields }) => taskName(options, fields, run.task) }),
        call: run.call,
        endedAt: run.endedAt,
        maybeEndState: Option.map(Option.fromUndefinedOr(run.endState), (endState) => outcomeLabel({ graph, step: step.id, endState })),
        maybeError: Option.fromUndefinedOr(run.error),
        maybeAgent: Option.fromUndefinedOr(run.agent),
        maybeTokens: Option.map(maybeSpend, tokensOf),
        maybeCostUsd: Option.map(maybeSpend, ({ costUsd }) => costUsd),
        maybeModelChoice: Option.fromUndefinedOr(run.modelChoice),
        transcripts: run.transcripts.map((file) => ({ name: file.name, maybeHref: options.findFileHref(file) })),
      };
    }),
  );
});

const runsOf = Effect.fn(function* (
  options: WorkflowInspectionOptions,
  reader: Readings,
  step: GraphStep,
  maybeInner: Option.Option<WorkflowGraph>,
): Effect.fn.Return<StepRuns, string> {
  const maybeSubWorkflow = subWorkflowOf(step);
  if (Option.isNone(maybeSubWorkflow))
    return {
      runs: yield* finishedRuns(options, reader, options.graph, step),
      from: "The step's latest runs that have finished, newest first.",
    };
  const name = workflowWords(maybeSubWorkflow.value);
  if (Option.isNone(maybeInner)) return { runs: [], from: `The ${name} workflow is not registered.` };
  const inner = maybeInner.value;
  const agents = inner.steps.filter((each) => each.kind === "agent");
  const runs = yield* Effect.forEach(agents, (agent) => finishedRuns(options, reader, inner, agent), { concurrency: "unbounded" });
  return {
    runs: runs
      .flat()
      .sort((a, b) => b.endedAt - a.endedAt)
      .slice(0, RUNS),
    from: `The runs of the agent steps inside the ${name} workflow, which this step hands its tasks to.`,
  };
});

interface Live {
  readonly reader: Readings;
  readonly counts: WorkflowCounts;
}

const inspectStep = Effect.fn(function* (options: WorkflowInspectionOptions, step: GraphStep, name: string, maybeLive: Option.Option<Live>) {
  const extra = [...accessWords(step, options.serviceWords)];
  const maybeCount = Option.flatMap(maybeLive, ({ counts }) => Arr.findFirst(counts.steps, (each) => each.step === step.id));
  // An older step has no group: the workforce says which models it tries, and a version that isn't running which it may.
  const priority = Option.getOrElse(
    Option.flatMap(maybeCount, (count) => Option.fromUndefinedOr(count.modelPriority)),
    () => [],
  );
  const ungrouped = Option.isSome(maybeLive) ? priority : generativeResourceNames(options.graph, step);
  // A group's choices name their accounts where the diagram's latest readings show them.
  const maybeReadings = Option.flatMap(Option.fromUndefinedOr(step.modelGroup), (group) =>
    Option.flatMap(
      Option.flatMap(options.findDiagramReadings(), (runtime) => Option.fromUndefinedOr(runtime.modelGroups)),
      (groups) => Option.map(Record.get(groups, group), ({ choices }) => choices),
    ),
  );
  const models = Option.isNone(Option.fromUndefinedOr(step.modelGroup))
    ? ungrouped
    : Option.match(modelGroupOf(options.graph, step), { onNone: () => [], onSome: ({ choices }) => modelChoiceWords({ choices, maybeReadings }) });
  if (models.length) extra.push(`Model priority: ${models.join(" → ")}`);
  extra.unshift(
    ...Option.toArray(
      Option.filter(
        Option.map(activityOf(step), ({ description }) => description),
        (description) => description.length > 0,
      ),
    ),
  );
  const maybeSubWorkflow = subWorkflowOf(step);
  if (Option.isNone(maybeLive)) {
    const own = step.kind === "agent" ? "An agent step" : "A code step";
    const kind = Option.match(maybeSubWorkflow, { onNone: () => own, onSome: (workflow) => `Runs the ${workflowWords(workflow)} workflow` });
    const ends = step.endStates.map((endState) => `<li>${escape(outcomeLabel({ graph: options.graph, step: step.id, endState }))}</li>`).join("");
    return `<h2>Step: ${escape(name)}</h2>
      <p class="jive-sub">${escape(kind)}. This version isn't running, so it has no tasks or runs.</p>
      <h3>End states</h3><ul class="jive-ends">${ends}</ul>
      ${extra.map((line) => `<p class="jive-sub">${escape(line)}</p>`).join("")}`;
  }
  const { reader, counts } = maybeLive.value;
  const moved = tasksMovedTo(counts, step.id);
  // Only a step with tasks moved to it by hand reads its queue: they wait on no line, so no line's panel lists them.
  const readQueue = moved === 0 ? Effect.succeed(Option.none<Page<TaskRow>>()) : Effect.map(reader.tasks({ inFrontOf: step.id }), Option.some);
  const [page, stats, maybeQueue] = yield* Effect.all([reader.tasks({ step: step.id }), reader.stats(step.id), readQueue], { concurrency: "unbounded" });
  extra.unshift(
    ...Option.toArray(
      Option.map(
        Option.flatMap(maybeCount, (count) => Option.fromUndefinedOr(count.blockedReason)),
        (reason) => `Blocked: ${reason}`,
      ),
    ),
  );
  const notes: string[] = [];
  const maybeInner = Option.isSome(maybeSubWorkflow) ? yield* reader.child(maybeSubWorkflow.value) : Option.none();
  if (Option.isSome(maybeInner)) {
    const inside = yield* reader.counts(maybeInner.value.name);
    const movedInside = tasksMoved(inside);
    const waiting = inside.lines.reduce((sum, line) => sum + line.tasks, 0) + movedInside;
    const working = inside.steps.reduce((sum, each) => sum + each.tasks, 0);
    const waitingWords = movedInside === 0 ? `${waiting} waiting on its lines` : `${waiting} waiting, ${movedInside} of them moved to a step by hand`;
    extra.push(`Inside the ${name} workflow: ${waitingWords}, ${working} being worked on in its steps.`);
    notes.push(`Spend is the ${name} workflow's, for the tasks this step started there.`);
  }
  const spends = spendsTokens(step, reader.children);
  const spend = stats.spend;
  const runs = yield* Effect.result(runsOf(options, reader, step, maybeInner));
  const now = Date.now();
  const maybeCountedSince = countedSinceOf(stats);
  return stepPanelWithQueue({
    name,
    place: placeTasks(options, Option.match(maybeCount, { onNone: () => page.page.length, onSome: ({ tasks }) => tasks }), page.page),
    maybeStats: Option.some({
      calls: stats.calls,
      maybeTokens: spends ? Option.some({ input: spend.fresh + spend.cacheWrite + spend.cacheRead, output: spend.output }) : Option.none(),
      timePerTaskMs: { median: stats.perTask.wallSeconds.median * 1000, p90: stats.perTask.wallSeconds.p90 * 1000 },
      endStates: stats.endStates.map((end) => ({ end: outcomeLabel({ graph: options.graph, step: step.id, endState: end.endState }), runs: end.runs })),
      over: Option.match(maybeCountedSince, {
        onNone: () => "all runs so far",
        onSome: (countedSince) => `runs that started in the last ${duration(now - countedSince)}`,
      }),
      notes: [
        ...(Option.isSome(maybeCountedSince) ? ["This step has more runs than one read can count, so older runs are left out of these stats."] : []),
        ...notes,
        ...(spends ? [`Cost: ${dollars(spend.costUsd)}.`] : []),
        "Time per task counts the tasks whose runs here have all finished.",
      ],
    }),
    now,
    extra,
    maybeRuns: Option.some(Result.isSuccess(runs) ? runs.success : { runs: [], from: `Could not read the runs: ${runs.failure}` }),
    maybeQueue: Option.map(maybeQueue, (queue) => {
      const onLines = linesInto(options.graph, step.id).reduce((sum, line) => sum + tasksOnLine(counts, line.id), 0);
      return { moved, place: placeTasks(options, onLines + moved, queue.page) };
    }),
  });
});

const inspectLine = Effect.fn(function* (options: WorkflowInspectionOptions, line: GraphLine, maybeLive: Option.Option<Live>) {
  const { graph } = options;
  // Outcomes and end states as the diagram names them.
  const from =
    "event" in line.from
      ? `the event ${line.from.event}`
      : "step" in line.from
        ? `${nameOf(graph, line.from.step)} ending "${outcomeLabel({ graph, step: line.from.step, endState: line.from.endState })}"`
        : `the end state "${idWords(line.from.end)}"`;
  const into = "step" in line.to ? nameOf(graph, line.to.step) : `the end state "${idWords(line.to.end)}"`;
  const limitWords = ({ times, giveUp }: LineLimit) =>
    `At most ${times} times, then "${"step" in line.from ? outcomeLabel({ graph, step: line.from.step, endState: giveUp }) : giveUp}".`;
  const extra = [
    ...Option.toArray(Option.filter(Option.fromUndefinedOr(line.guard), (guard) => guard.length > 0)),
    ...Option.toArray(Option.map(Option.fromUndefinedOr(line.limit), limitWords)),
  ];
  if (Option.isNone(maybeLive) || "end" in line.to) {
    if (Option.isNone(maybeLive)) extra.push("This version isn't running, so nothing waits on it.");
    return `<h2>Line into ${escape(into)}</h2><p class="jive-sub">From ${escape(from)}.</p>${extra.map((text) => `<p class="jive-sub">${escape(text)}</p>`).join("")}`;
  }
  const { reader, counts } = maybeLive.value;
  const page = yield* reader.tasks({ line: line.id });
  return linePanel({ into, from, place: placeTasks(options, tasksOnLine(counts, line.id), page.page), now: Date.now(), extra });
});

const inspect = Effect.fn(function* (options: WorkflowInspectionOptions, selection: ActivitySelection, maybeLive: Option.Option<Live>) {
  const { key, label } = selection;
  const maybeDifference = Option.flatMap(options.maybeCompare, ({ differences }) => Option.fromUndefinedOr(differences.get(key)));
  const words = Option.match(maybeDifference, { onNone: () => [], onSome: differenceWords });
  const changes = Arr.match(words, {
    onEmpty: () => "",
    onNonEmpty: ([head, ...rest]) =>
      `<div class="jive-difference"><strong>${escape(head)}</strong>${rest.map((line) => `<p>${escape(line)}</p>`).join("")}</div>`,
  });
  const maybeStep = Arr.findFirst(options.graph.steps, (each) => key === `step:${each.id}`);
  if (Option.isSome(maybeStep)) return changes + (yield* inspectStep(options, maybeStep.value, label, maybeLive));
  const maybeLine = Arr.findFirst(options.graph.lines, (each) => key === `line:${each.id}`);
  if (Option.isSome(maybeLine)) return changes + (yield* inspectLine(options, maybeLine.value, maybeLive));
  return changes ? `<h2>${escape(label)}</h2>${changes}` : "";
});

/** A new selection or count supersedes an unfinished read in the same element. */
const latestRead = (show: (html: string) => void) => {
  let pending = new AbortController();
  const cancel = () => pending.abort();
  const start = (read: Effect.Effect<string, string>) => {
    cancel();
    pending = new AbortController();
    Effect.runFork(
      Effect.match(read, {
        onSuccess: show,
        onFailure: (cause) => show(`<p class="jive-empty">Could not read this from the workflow platform: ${escape(cause)}</p>`),
      }),
      { signal: pending.signal },
    );
  };
  return { start, cancel };
};

/** Inspect one graph using its original element keys. The host handles navigation and comments. */
export const mountWorkflowInspection = (options: WorkflowInspectionOptions): WorkflowInspection => {
  const {
    graph,
    elements: { panel, picker, pie },
  } = options;
  const maybeSource = options.maybeLive;
  let destroyed = false;
  /** The newest counts. None until the first come, and for a definition that is only shown. */
  let maybeLive = Option.none<Live>();
  let maybeSelected = Option.none<ActivitySelection>();
  let metric: Metric = "tasks";
  panel.classList.add("jive-panel");
  panel.classList.toggle("jive-dark", options.dark);
  panel.hidden = true;
  pie.classList.add("jive-pie-box");
  pie.hidden = picker.hidden = Option.isNone(maybeSource);
  pie.innerHTML = "";
  picker.innerHTML = Option.isSome(maybeSource) ? METRICS.map((each) => `<option value="${each.metric}">${each.label}</option>`).join("") : "";

  const close = () => {
    maybeSelected = Option.none();
    details.cancel();
    panel.hidden = true;
    panel.innerHTML = "";
  };
  const details = latestRead((html) => {
    panel.hidden = !html;
    panel.innerHTML = html ? `<button type="button" class="jive-close" aria-label="Close">Close</button>${html}` : "";
    for (const button of Option.toArray(Option.fromNullOr(panel.querySelector(".jive-close")))) button.addEventListener("click", close);
  });
  const breakdown = latestRead((html) => {
    pie.innerHTML = html;
  });
  const refreshPanel = () => {
    const isReady = Option.isNone(maybeSource) || Option.isSome(maybeLive);
    if (Option.isSome(maybeSelected) && isReady) details.start(inspect(options, maybeSelected.value, maybeLive));
  };
  const select = (selection: ActivitySelection) => {
    if (destroyed || selection.workflow !== graph.name) return;
    panel.hidden = true;
    maybeSelected = Option.some(selection);
    refreshPanel();
  };
  const refreshPie = () => {
    if (Option.isSome(maybeLive)) breakdown.start(chart(options, maybeLive.value.reader, maybeLive.value.counts, metric));
  };
  const onPick = () => {
    metric = Option.match(
      Arr.findFirst(METRICS, (each) => each.metric === picker.value),
      { onNone: () => "tasks", onSome: (picked) => picked.metric },
    );
    pie.innerHTML = "";
    refreshPie();
  };
  const onSlice = (event: Event) => {
    // The pie may be in another window's page, whose elements aren't instances of this one's Element.
    const maybeTarget = Option.filter(Option.fromNullOr(event.target), (target): target is Element => "closest" in target);
    const maybeSlice = Option.flatMap(maybeTarget, (target) => Option.fromNullOr(target.closest("[data-step]")));
    const maybeStep = Option.filter(
      Option.flatMap(maybeSlice, (slice) => Option.fromNullOr(slice.getAttribute("data-step"))),
      (step) => step.length > 0,
    );
    if (Option.isSome(maybeStep)) select({ workflow: graph.name, key: `step:${maybeStep.value}`, label: nameOf(graph, maybeStep.value) });
  };
  let unsubscribe = () => {};
  if (Option.isSome(maybeSource)) {
    const { client, queries } = maybeSource.value;
    const reader = readings(client, queries, graph);
    unsubscribe = client.onUpdate(
      queries.counts,
      { workflow: graph.name },
      (counts) => {
        if (destroyed) return;
        maybeLive = Option.some({ reader, counts });
        refreshPie();
        refreshPanel();
      },
      (error) => {
        if (destroyed) return;
        maybeLive = Option.none();
        breakdown.cancel();
        details.cancel();
        panel.hidden = true;
        pie.innerHTML = `<p class="jive-empty">Could not read workflow counts: ${escape(error.message)}</p>`;
      },
    );
    picker.addEventListener("change", onPick);
    pie.addEventListener("click", onSlice);
  }
  return {
    select,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      picker.removeEventListener("change", onPick);
      pie.removeEventListener("click", onSlice);
      close();
      breakdown.cancel();
      pie.innerHTML = picker.innerHTML = "";
      panel.classList.remove("jive-panel", "jive-dark");
      pie.classList.remove("jive-pie-box");
    },
  };
};
