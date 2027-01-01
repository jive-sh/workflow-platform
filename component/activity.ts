import { Option, Schema } from "effect";
import { getDocumentSize } from "convex/values";
import type { DatabaseReader } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { lineIdOf, type LineStart, manualStepOfPlace, placeAtStartOf, retentionOf } from "../src/graph";
import { activityOfGraph } from "../src/activity-graph";
import { type CompletionRead, summarizeHistory, summarizeLive } from "../src/activity-summary";
import { activityFinishedOf } from "../src/activity-parts";
import type { ActivityAttempt, ActivityCompletion, ActivityFinished, ActivityHistory, ActivityNow, ActivityRuntime, ActivityTask } from "../src/activity";
import { isTrue, optionalField } from "../src/optional-field";
import { findWorkflow, manualQueuesRange, type WorkflowRow } from "./store";

/**
 * WHAT THE ACTIVITY PAGE READS of a workflow, in three reads over one set of helpers: `readActivityNow`, the tasks in its
 * queues and steps now, which a page follows live; `readActivityFinished`, the tasks that finished it in the last week
 * with their runs, which a page reads once when it shows them; and `readActivityRuntime`, both in one answer, for pages
 * from before the split. Each is one consistent snapshot, and never returns task payloads, worker identifiers, notes or
 * transcripts.
 */

/** The runs that have ended: Convex sorts the ones without the field, given by its missing value, before every time. */
const encodeEndedAt = Schema.encodeSync(Schema.Tuple([Schema.Literal("endedAt"), Schema.OptionFromUndefinedOr(Schema.Number)]));

/** The most index ranges one read may open. */
const MOST_RANGES = 2048;

/**
 * What a read may still take of the Convex transaction limits: half of them, leaving the rest for the caller and the next
 * document (https://docs.convex.dev/production/state/limits). The workflow's own row counts from the start.
 */
const readBudgetOf = (row: WorkflowRow) => {
  let ranges = 1;
  let rows = 1;
  let bytes = getDocumentSize(row);
  return {
    /** Opens one more index range, or says that none is left. */
    range: () => ++ranges <= MOST_RANGES,
    rangesLeft: () => MOST_RANGES - ranges,
    fits: (doc: Parameters<typeof getDocumentSize>[0]) => ++rows <= 16_000 && (bytes += getDocumentSize(doc)) <= 8 * 1024 * 1024,
  };
};
type ReadBudget = ReturnType<typeof readBudgetOf>;

/** The places of a workflow's graph the page shows, by the queue or step each is. */
const activityPlacesOf = (row: WorkflowRow) => {
  const graph = row.graph;
  const definition = activityOfGraph(graph);
  const places = new Map(graph.lines.flatMap((line) => ("step" in line.to ? [[placeAtStartOf(line), { id: line.id, step: line.to.step }] as const] : [])));
  const terminals = new Map(
    Option.getOrElse(Option.fromUndefinedOr(definition.ends), () => []).flatMap((one) => {
      const place = `end:${Option.getOrElse(Option.fromUndefinedOr(one.originalId), () => one.id)}`;
      return places.has(place) ? [] : [[place, one.id] as const];
    }),
  );
  /** The line whose queue a place is, when it leads into a step. */
  const lineFrom = (place: string) => Option.fromUndefinedOr(places.get(place));
  const lineInto = (place: string, step: string) =>
    Option.map(
      Option.filter(lineFrom(place), (one) => one.step === step),
      ({ id }) => id,
    );
  const active = new Map(graph.steps.map(({ id }) => [`step:${id}`, id]));
  return { definition, places, terminals, lineFrom, lineInto, active };
};
type ActivityPlaces = ReturnType<typeof activityPlacesOf>;

type RunningTask = NonNullable<ActivityHistory["running"]>[number];
type QueuedTask = ActivityTask & ({ edge: string } | { step: string });

/** A read of some of a workflow's places, within what is left of the budget. */
interface PlacesRead {
  readonly workflow: string;
  readonly at: ActivityPlaces;
  readonly budget: ReadBudget;
}

/** The tasks in a workflow's queues and steps now, and the flows they were read from. */
interface LiveFlows {
  readonly running: ReadonlyArray<RunningTask>;
  readonly queued: ReadonlyArray<QueuedTask>;
  readonly flows: ReadonlyArray<Doc<"flows">>;
}

/**
 * The live queues: the manual-entry queues, each line into a step and each step, with the run of each task a step runs.
 * None when they don't fit whole in the budget: a partial scan is never presented as a count.
 */
const readLiveFlows = async (db: DatabaseReader, input: PlacesRead): Promise<Option.Option<LiveFlows>> => {
  const { workflow, at, budget } = input;
  const running: RunningTask[] = [];
  const queued: QueuedTask[] = [];
  const flows: Doc<"flows">[] = [];
  // A task moved to a step by hand waits in the step's manual-entry queue, which is no line of the diagram: one range.
  if (!budget.range()) return Option.none();
  const manualFlows = await manualQueuesRange(db, workflow).take(4096);
  if (manualFlows.length === 4096) return Option.none();
  for (const flow of manualFlows) {
    if (!budget.fits(flow)) return Option.none();
    flows.push(flow);
    for (const step of Option.toArray(manualStepOfPlace(flow.place))) {
      queued.push({ id: flow.task, runId: flow._id, title: flow.task, since: flow.enteredAt, details: flow.startedBy, step });
    }
  }
  for (const place of [...at.places.keys(), ...at.active.keys()]) {
    if (!budget.range()) return Option.none();
    const atPlace = await db
      .query("flows")
      .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow).eq("place", place))
      .take(4096);
    if (atPlace.length === 4096) return Option.none();
    for (const flow of atPlace) {
      if (!budget.fits(flow)) return Option.none();
      flows.push(flow);
      const task = { id: flow.task, runId: flow._id, title: flow.task, since: flow.enteredAt, details: flow.startedBy };
      const maybeStep = Option.fromUndefinedOr(at.active.get(place));
      const maybeResume = Option.fromUndefinedOr(flow.resumeFrom);
      if (Option.isSome(maybeStep) && Option.isNone(maybeResume)) {
        if (!budget.range()) return Option.none();
        const maybeRun = Option.fromNullOr(
          await db
            .query("stepRuns")
            .withIndex("by_flow_status", (q) => q.eq("flow", flow._id).eq("status", "running"))
            .unique(),
        );
        if (Option.isSome(maybeRun) && !budget.fits(maybeRun.value)) return Option.none();
        running.push({
          ...task,
          step: maybeStep.value,
          ...optionalField(
            "queuedAt",
            Option.map(maybeRun, (run) => run.takenFrom.enteredAt),
          ),
          ...optionalField(
            "edge",
            Option.flatMap(maybeRun, (run) => at.lineInto(run.takenFrom.place, maybeStep.value)),
          ),
        });
      } else {
        const maybeQueue = at.lineFrom(Option.match(maybeResume, { onNone: () => place, onSome: (resumeFrom) => resumeFrom.place }));
        if (Option.isSome(maybeQueue)) queued.push({ ...task, edge: maybeQueue.value.id });
      }
    }
  }
  return Option.some<LiveFlows>({ running, queued, flows });
};

/** The flows that reached an end state from `from` on, or none when they don't fit whole in the budget. */
const readEndedFlows = async (db: DatabaseReader, input: PlacesRead & { readonly from: number }) => {
  const { workflow, at, from, budget } = input;
  const flows: Doc<"flows">[] = [];
  for (const place of at.terminals.keys()) {
    if (!budget.range()) return Option.none<ReadonlyArray<Doc<"flows">>>();
    const atEnd = await db
      .query("flows")
      .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow).eq("place", place).gte("enteredAt", from))
      .take(4096);
    if (atEnd.length === 4096) return Option.none<ReadonlyArray<Doc<"flows">>>();
    for (const flow of atEnd) {
      if (!budget.fits(flow)) return Option.none<ReadonlyArray<Doc<"flows">>>();
      flows.push(flow);
    }
  }
  return Option.some<ReadonlyArray<Doc<"flows">>>(flows);
};

/**
 * Prioritize whole finished runs. An unread run invalidates only windows containing its finish. `whole` holds the flows
 * that finished by `asOf` whose runs are all in `runs`, so that one with none there had none.
 */
async function activityRuns(
  db: DatabaseReader,
  input: {
    workflow: string;
    from: number;
    asOf: number;
    flows: ReadonlyArray<Doc<"flows">>;
    completed: ReadonlySet<string>;
    ranges: number;
    fits: (run: Doc<"stepRuns">) => boolean;
  },
) {
  const { workflow, from, asOf, flows, completed, fits } = input;
  let remaining = input.ranges;
  const runs: Doc<"stepRuns">[] = [];
  const finished = flows.filter((flow) => completed.has(flow._id) && flow.enteredAt <= asOf);
  const whole = new Set<string>();
  if (finished.length <= remaining) {
    const read = async (flow: Doc<"flows">) => {
      if (remaining-- <= 0) return false;
      const start = runs.length;
      const batch = await db
        .query("stepRuns")
        .withIndex("by_flow_ended", (q) =>
          q
            .eq("flow", flow._id)
            .gt(...encodeEndedAt(["endedAt", Option.none()]))
            .lte("endedAt", asOf),
        )
        .take(1024);
      if (batch.length === 1024) {
        runs.length = start;
        return false;
      }
      for (const run of batch) {
        if (!fits(run)) {
          // A prefix could hide a retry or an earlier visit. Keep only complete histories.
          runs.length = start;
          return false;
        }
        runs.push(run);
      }
      return true;
    };
    finished.sort((a, b) => b.enteredAt - a.enteredAt);
    for (const flow of finished) {
      if (!(await read(flow))) return { runs, local: false, whole };
      whole.add(flow._id);
    }
    // Local arrivals and completions also need unfinished work and finishes after asOf.
    const count = runs.length;
    for (const flow of flows) {
      if (completed.has(flow._id) && flow.enteredAt <= asOf) continue;
      if (!(await read(flow))) {
        runs.length = count;
        return { runs, local: false, whole };
      }
    }
    return { runs, local: true, whole };
  }

  // Dense archives can contain more finished runs than index ranges. Keep the single
  // workflow scan for them, plus any histories that began before the seven-day window.
  const unavailable = { runs: [], local: false, whole };
  if (remaining-- <= 0) return unavailable;
  const windowRuns = await db
    .query("stepRuns")
    .withIndex("by_workflow_ended", (q) => q.eq("workflow", workflow).gte("endedAt", from).lte("endedAt", asOf))
    .take(4096);
  if (windowRuns.length === 4096) return unavailable;
  for (const run of windowRuns) {
    if (!fits(run)) return unavailable;
    runs.push(run);
  }
  for (const flow of flows) {
    if (flow._creationTime >= from) continue;
    if (remaining-- <= 0) return unavailable;
    const earlierRuns = await db
      .query("stepRuns")
      .withIndex("by_flow_ended", (q) =>
        q
          .eq("flow", flow._id)
          .gt(...encodeEndedAt(["endedAt", Option.none()]))
          .lt("endedAt", from),
      )
      .take(1024);
    if (earlierRuns.length === 1024) return unavailable;
    for (const run of earlierRuns) {
      if (!fits(run)) return unavailable;
      runs.push(run);
    }
  }
  // A finished flow's runs all ended by its finish: those since `from` are in the scan, and earlier ones were read above.
  for (const flow of finished) whole.add(flow._id);
  return { runs, local: true, whole };
}

/**
 * Since when a workflow still holds every run: a retention pass deletes only runs that ended before its time less what
 * the step keeps (`retention.ts`), and the last was at `lastPruned`. Every run when no pass has run or no step is pruned.
 */
const runsKeptSinceOf = (row: WorkflowRow): number => {
  const days = row.graph.steps.filter((step) => step.kind !== "workflow").map((step) => retentionOf(row.graph, step.id).days);
  return Option.match(Option.fromUndefinedOr(row.lastPruned), {
    onNone: () => -Infinity,
    onSome: ({ at }) => at - Math.min(...days) * 86_400_000,
  });
};

/** The tasks imported into `workflow`, or none when they don't fit whole in the budget. */
const readImportedTasks = async (db: DatabaseReader, input: { readonly workflow: string; readonly budget: ReadBudget }) => {
  if (!input.budget.range()) return Option.none<ReadonlySet<string>>();
  const sources = await db
    .query("importSources")
    .withIndex("by_source", (q) => q.eq("workflow", input.workflow))
    .take(4096);
  if (sources.length === 4096 || !sources.every(input.budget.fits)) return Option.none<ReadonlySet<string>>();
  return Option.some<ReadonlySet<string>>(new Set(sources.map((source) => source.task)));
};

/**
 * The history of `flows` over the week to `asOf`: when each was admitted, how each that `ended` finished, and the
 * attempts of their runs, with whether the runs of the unfinished ones were read too (`local`). A finished flow has every
 * run when they were read whole, it was created after the runs retention may have deleted, as their runs start later,
 * and its task wasn't imported, as an imported task's earlier runs were elsewhere.
 */
const readHistory = async (
  db: DatabaseReader,
  input: {
    readonly row: WorkflowRow;
    readonly at: ActivityPlaces;
    readonly asOf: number;
    readonly from: number;
    readonly flows: ReadonlyArray<Doc<"flows">>;
    readonly ended: ReadonlySet<string>;
    readonly budget: ReadBudget;
  },
) => {
  const { row, at, asOf, from, flows, ended, budget } = input;
  const workflow = row.name;
  const completions: ActivityCompletion[] = [];
  const arrivals: number[] = [];
  let completeArrivals = true;
  // Native flows predating admittedAt were inserted at admission. Imports instead
  // preserve the source time on the task, or deliberately have no known admission.
  const needsImports = flows.some((flow) => Option.isNone(Option.fromUndefinedOr(flow.admittedAt)));
  const maybeImported = needsImports ? await readImportedTasks(db, { workflow, budget }) : Option.none<ReadonlySet<string>>();
  const imported = Option.getOrElse(maybeImported, () => new Set<string>());
  let importsComplete = !needsImports || Option.isSome(maybeImported);
  const origins = new Map<string, { task: string; from: LineStart; at: number }>();
  for (const flow of flows) {
    let maybeQueuedAt = Option.fromUndefinedOr(flow.admittedAt);
    if (Option.isSome(maybeQueuedAt)) {
      origins.set(flow._id, { task: flow.task, from: { event: flow.startedBy }, at: maybeQueuedAt.value });
    } else if (importsComplete) {
      if (!imported.has(flow.task)) maybeQueuedAt = Option.some(Math.min(Math.floor(flow._creationTime), flow.enteredAt));
      else if (budget.range()) {
        const maybeOriginal = Option.filter(Option.fromNullOr(await db.get(flow.task)), budget.fits);
        maybeQueuedAt = Option.flatMap(maybeOriginal, (original) => Option.fromUndefinedOr(original.createdAt));
        if (Option.isNone(maybeOriginal)) importsComplete = false;
      }
    }
    if (Option.isNone(maybeQueuedAt)) completeArrivals = false;
    else arrivals.push(maybeQueuedAt.value);
    const maybeEnd = Option.fromUndefinedOr(at.terminals.get(flow.place));
    if (Option.isSome(maybeEnd))
      completions.push({
        taskId: flow.task,
        runId: flow._id,
        ...optionalField("queuedAt", maybeQueuedAt),
        endedAt: flow.enteredAt,
        end: maybeEnd.value,
      });
  }
  const { runs, local, whole } = await activityRuns(db, {
    workflow,
    from,
    asOf,
    flows,
    completed: ended,
    fits: budget.fits,
    ranges: importsComplete ? budget.rangesLeft() : 0,
  });
  const keptSince = runsKeptSinceOf(row);
  const created = new Map<string, number>(flows.map((flow) => [flow._id, flow._creationTime]));
  const ran = new Set<string>(runs.map((run) => run.flow));
  const isKeptWhole = (completion: ActivityCompletion) =>
    whole.has(completion.runId) && Option.exists(Option.fromUndefinedOr(created.get(completion.runId)), (at) => at >= keptSince);
  // A task imported into the workflow ran its earlier steps elsewhere. Which tasks were is read only when one may have had
  // no run here, and a task is taken to have every run only when it is known not to be one.
  const maybeBegunElsewhere =
    Option.isSome(maybeImported) || !completions.some((completion) => isKeptWhole(completion) && !ran.has(completion.runId))
      ? maybeImported
      : await readImportedTasks(db, { workflow, budget });
  const completionsRead: CompletionRead[] = completions.map((completion) => ({
    ...completion,
    hasEveryRun: isKeptWhole(completion) && Option.exists(maybeBegunElsewhere, (tasks) => !tasks.has(completion.taskId)),
  }));
  // Replay in take order so retries keep the last successful origin.
  const inTakeOrder = [...runs].sort((a, b) => a._creationTime - b._creationTime);
  const attempts: ActivityAttempt[] = inTakeOrder.flatMap((run) => {
    const maybeEndedAt = Option.fromUndefinedOr(run.endedAt);
    if (Option.isNone(maybeEndedAt)) return [];
    const endedAt = maybeEndedAt.value;
    const maybeEdge = at.lineInto(run.takenFrom.place, run.step);
    // A line encodes both endpoints. A bare end-state queue may have been retargeted.
    const retired =
      !at.places.has(run.takenFrom.place) &&
      run.version !== row.version &&
      Option.exists(
        Option.fromUndefinedOr(origins.get(run.flow)),
        (origin) =>
          origin.task === run.task &&
          origin.at === run.takenFrom.enteredAt &&
          origin.at <= run.startedAt &&
          run.takenFrom.place === `line:${lineIdOf({ from: origin.from, to: { step: run.step } })}`,
      );
    if (run.status === "ended") {
      const maybeEndState = Option.fromUndefinedOr(run.endState);
      if (Option.isNone(maybeEndState)) origins.delete(run.flow);
      else origins.set(run.flow, { task: run.task, from: { step: run.step, endState: maybeEndState.value }, at: endedAt });
    }
    // A run whose started processes' CPU is unknown has no CPU figure, as one no worker measured has none.
    const maybeCpu = Option.map(Option.fromUndefinedOr(run.used.childCpuSeconds), (child) => run.used.ownCpuSeconds + child);
    const maybeCpuShown = Option.filter(maybeCpu, (cpu) => isTrue(Option.fromUndefinedOr(run.metered)) || cpu > 0);
    return [
      {
        taskId: run.task,
        runId: run.flow,
        step: run.step,
        queuedAt: run.takenFrom.enteredAt,
        startedAt: run.startedAt,
        endedAt,
        settled: run.status === "ended" || ended.has(run.flow),
        ...optionalField("edge", maybeEdge),
        ...(Option.isNone(maybeEdge) && retired ? { retiredEdge: true as const } : {}),
        ...optionalField(
          "cpuMs",
          Option.map(maybeCpuShown, (cpu) => cpu * 1000),
        ),
        ...optionalField("usage", Option.fromUndefinedOr(run.usage)),
        ...(isTrue(Option.fromUndefinedOr(run.usageIncomplete)) ? { usageIncomplete: true } : {}),
      },
    ];
  });
  return { attempts, completions: completionsRead, maybeArrivals: completeArrivals ? Option.some(arrivals) : Option.none(), local };
};

/** The workflow's registered row, or the error the page has always had for a workflow that isn't registered. */
const registeredRow = async (db: DatabaseReader, workflow: string) => {
  const maybeRow = await findWorkflow(db, workflow);
  if (Option.isNone(maybeRow)) throw new Error(`workflow ${workflow} is not registered`);
  return maybeRow.value;
};

const WEEK_MS = 7 * 86_400_000;

/** The tasks of `workflow` in its queues and steps now, with no history. */
export const readActivityNow = async (db: DatabaseReader, input: { readonly workflow: string }): Promise<ActivityNow> => {
  const row = await registeredRow(db, input.workflow);
  const at = activityPlacesOf(row);
  const maybeLive = await readLiveFlows(db, { workflow: input.workflow, at, budget: readBudgetOf(row) });
  return summarizeLive({
    workflow: at.definition,
    maybeRunning: Option.map(maybeLive, (live) => live.running),
    maybeQueued: Option.map(maybeLive, (live) => live.queued),
  });
};

/**
 * The windows of `workflow` ending at `asOf`, over the tasks that finished it in them. It reads only flows at an end state
 * and their runs, never a flow that is unfinished, so only a task finishing, or leaving an end, changes what it read.
 * Arrivals (`count`) and the local completions of steps and edges (`completed`) need every unfinished flow's runs, so
 * they are null here; no page shows them.
 */
export const readActivityFinished = async (db: DatabaseReader, input: { readonly workflow: string; readonly asOf: number }): Promise<ActivityFinished> => {
  const { workflow, asOf } = input;
  const row = await registeredRow(db, workflow);
  const at = activityPlacesOf(row);
  const from = asOf - WEEK_MS;
  const budget = readBudgetOf(row);
  const maybeEnded = await readEndedFlows(db, { workflow, at, from, budget });
  if (Option.isNone(maybeEnded)) {
    return activityFinishedOf(
      summarizeHistory(
        {
          workflow: at.definition,
          asOf,
          maybeModelGroups: Option.none(),
          maybeAttempts: Option.none(),
          maybeCompletions: Option.none(),
          maybeArrivals: Option.none(),
          maybeRunning: Option.none(),
          maybeQueued: Option.none(),
        },
        { metrics: "finished", localCounts: "unavailable" },
      ),
    );
  }
  const flows = maybeEnded.value;
  const history = await readHistory(db, { row, at, asOf, from, flows, ended: new Set(flows.map((flow) => flow._id)), budget });
  return activityFinishedOf(
    summarizeHistory(
      {
        workflow: at.definition,
        asOf,
        maybeModelGroups: Option.none(),
        maybeAttempts: Option.some(history.attempts),
        maybeCompletions: Option.some(history.completions),
        maybeArrivals: Option.none(),
        maybeRunning: Option.none(),
        maybeQueued: Option.none(),
      },
      { metrics: "finished", localCounts: "unavailable" },
    ),
  );
};

/**
 * The tasks of `workflow` now and its windows ending at `asOf`, in one answer: what `activityRuntime` has always
 * answered. Its live queues are read first; history is left out where the budget doesn't hold it whole.
 */
export const readActivityRuntime = async (db: DatabaseReader, input: { readonly workflow: string; readonly asOf: number }): Promise<ActivityRuntime> => {
  const { workflow, asOf } = input;
  const row = await registeredRow(db, workflow);
  const at = activityPlacesOf(row);
  const from = asOf - WEEK_MS;
  const budget = readBudgetOf(row);
  const unread = (maybeLive: Option.Option<LiveFlows>) =>
    summarizeHistory(
      {
        workflow: at.definition,
        asOf,
        maybeModelGroups: Option.none(),
        maybeAttempts: Option.none(),
        maybeCompletions: Option.none(),
        maybeArrivals: Option.none(),
        maybeRunning: Option.map(maybeLive, (live) => live.running),
        maybeQueued: Option.map(maybeLive, (live) => live.queued),
      },
      { metrics: "finished", localCounts: "available" },
    );
  const maybeLive = await readLiveFlows(db, { workflow, at, budget });
  if (Option.isNone(maybeLive)) return unread(maybeLive);
  const live = maybeLive.value;
  const maybeEnded = await readEndedFlows(db, { workflow, at, from, budget });
  if (Option.isNone(maybeEnded)) return unread(maybeLive);
  const ended = maybeEnded.value;
  const history = await readHistory(db, {
    row,
    at,
    asOf,
    from,
    flows: [...live.flows, ...ended],
    ended: new Set(ended.map((flow) => flow._id)),
    budget,
  });
  return summarizeHistory(
    {
      workflow: at.definition,
      asOf,
      maybeModelGroups: Option.none(),
      maybeAttempts: Option.some(history.attempts),
      maybeCompletions: Option.some(history.completions),
      maybeRunning: Option.some(live.running),
      maybeQueued: Option.some(live.queued),
      maybeArrivals: history.maybeArrivals,
    },
    { metrics: "finished", localCounts: history.local ? "available" : "unavailable" },
  );
};
