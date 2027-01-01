import { paginationOptsValidator } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { modelChoiceValidator } from "../src/model-selection";
import { getDocumentSize, v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { defaultRetention, noSpend, skippedOtherValidator, type StepSpend, stepSpendValidator, taskFileValidator } from "../src/graph";
import { lineIdOf, type LineStart, manualStepOfPlace, placeAtStartOf } from "../src/graph";
import { activityOfGraph } from "../src/activity-graph";
import { summarizeHistory } from "../src/activity-summary";
import type { ActivityAttempt, ActivityCompletion, ActivityHistory, ActivityTask } from "../src/activity";
import { isTrue, optionalField } from "../src/optional-field";
import { everyRow } from "../src/rows";
import { findWorkflow, manualQueuesRange } from "./store";

/** The runs that have ended: Convex sorts the ones without the field, given by its missing value, before every time. */
const encodeEndedAt = Schema.encodeSync(Schema.Tuple([Schema.Literal("endedAt"), Schema.OptionFromUndefinedOr(Schema.Number)]));

/** Prioritize whole finished runs. An unread run invalidates only windows containing its finish. */
async function activityRuns(
  ctx: QueryCtx,
  input: {
    workflow: string;
    from: number;
    asOf: number;
    flows: Doc<"flows">[];
    completed: Set<string>;
    ranges: number;
    fits: (run: Doc<"stepRuns">) => boolean;
  },
) {
  const { workflow, from, asOf, flows, completed, fits } = input;
  let remaining = input.ranges;
  const runs: Doc<"stepRuns">[] = [];
  const finished = flows.filter((flow) => completed.has(flow._id) && flow.enteredAt <= asOf);
  if (finished.length <= remaining) {
    const read = async (flow: Doc<"flows">) => {
      if (remaining-- <= 0) return false;
      const start = runs.length;
      const batch = await ctx.db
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
      if (!(await read(flow))) return { runs, local: false };
    }
    // Local arrivals and completions also need unfinished work and finishes after asOf.
    const count = runs.length;
    for (const flow of flows) {
      if (completed.has(flow._id) && flow.enteredAt <= asOf) continue;
      if (!(await read(flow))) {
        runs.length = count;
        return { runs, local: false };
      }
    }
    return { runs, local: true };
  }

  // Dense archives can contain more finished runs than index ranges. Keep the single
  // workflow scan for them, plus any histories that began before the seven-day window.
  const unavailable = { runs: [], local: false };
  if (remaining-- <= 0) return unavailable;
  const windowRuns = await ctx.db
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
    const earlierRuns = await ctx.db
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
  return { runs, local: true };
}

/** A single consistent snapshot. Never return task payloads, worker identifiers, notes or transcripts. */
export const activityRuntime = query({
  args: { workflow: v.string(), asOf: v.number() },
  handler: async (ctx, { workflow, asOf }) => {
    const maybeRow = await findWorkflow(ctx.db, workflow);
    if (Option.isNone(maybeRow)) throw new Error(`workflow ${workflow} is not registered`);
    const row = maybeRow.value;
    const graph = row.graph;
    const definition = activityOfGraph(graph);
    const from = asOf - 7 * 86_400_000;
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
    const running: NonNullable<ActivityHistory["running"]>[number][] = [];
    const queued: (ActivityTask & ({ edge: string } | { step: string }))[] = [];
    const completions: ActivityCompletion[] = [];
    const arrivals: number[] = [];
    let completeArrivals = true;
    // Leave half of the Convex transaction limits for the caller and the next document.
    // https://docs.convex.dev/production/state/limits
    let ranges = 1,
      rows = 1,
      bytes = getDocumentSize(row);
    const fits = (doc: Parameters<typeof getDocumentSize>[0]) => ++rows <= 16_000 && (bytes += getDocumentSize(doc)) <= 8 * 1024 * 1024;
    const flowsInWindow: Doc<"flows">[] = [];
    const completedFlows = new Set<string>();
    // Read the live queues before historical data. Never present a partial scan as a count.
    let liveComplete = false;
    const incompleteFlows = () =>
      summarizeHistory(
        {
          workflow: definition,
          asOf,
          maybeModelGroups: Option.none(),
          maybeAttempts: Option.none(),
          maybeCompletions: Option.none(),
          maybeArrivals: Option.none(),
          maybeRunning: liveComplete ? Option.some(running) : Option.none(),
          maybeQueued: liveComplete ? Option.some(queued) : Option.none(),
        },
        { metrics: "finished", localCounts: "available" },
      );
    // A task moved to a step by hand waits in the step's manual-entry queue, which is no line of the diagram: one range.
    if (++ranges > 2048) return incompleteFlows();
    const manualFlows = await manualQueuesRange(ctx.db, workflow).take(4096);
    if (manualFlows.length === 4096) return incompleteFlows();
    for (const flow of manualFlows) {
      if (!fits(flow)) return incompleteFlows();
      flowsInWindow.push(flow);
      for (const step of Option.toArray(manualStepOfPlace(flow.place))) {
        queued.push({ id: flow.task, runId: flow._id, title: flow.task, since: flow.enteredAt, details: flow.startedBy, step });
      }
    }
    for (const place of [...places.keys(), ...active.keys(), ...terminals.keys()]) {
      if (++ranges > 2048) return incompleteFlows();
      const isEnd = terminals.has(place);
      if (isEnd) liveComplete = true;
      const flows = await ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => {
          const at = q.eq("workflow", workflow).eq("place", place);
          return isEnd ? at.gte("enteredAt", from) : at;
        })
        .take(4096);
      if (flows.length === 4096) return incompleteFlows();
      for (const flow of flows) {
        if (!fits(flow)) return incompleteFlows();
        flowsInWindow.push(flow);
        if (isEnd) {
          completedFlows.add(flow._id);
          continue;
        }
        const task = { id: flow.task, runId: flow._id, title: flow.task, since: flow.enteredAt, details: flow.startedBy };
        const maybeStep = Option.fromUndefinedOr(active.get(place));
        const maybeResume = Option.fromUndefinedOr(flow.resumeFrom);
        if (Option.isSome(maybeStep) && Option.isNone(maybeResume)) {
          if (++ranges > 2048) return incompleteFlows();
          const maybeRun = Option.fromNullOr(
            await ctx.db
              .query("stepRuns")
              .withIndex("by_flow_status", (q) => q.eq("flow", flow._id).eq("status", "running"))
              .unique(),
          );
          if (Option.isSome(maybeRun) && !fits(maybeRun.value)) return incompleteFlows();
          running.push({
            ...task,
            step: maybeStep.value,
            ...optionalField(
              "queuedAt",
              Option.map(maybeRun, (run) => run.takenFrom.enteredAt),
            ),
            ...optionalField(
              "edge",
              Option.flatMap(maybeRun, (run) => lineInto(run.takenFrom.place, maybeStep.value)),
            ),
          });
        } else {
          const maybeQueue = lineFrom(Option.match(maybeResume, { onNone: () => place, onSome: (resumeFrom) => resumeFrom.place }));
          if (Option.isSome(maybeQueue)) queued.push({ ...task, edge: maybeQueue.value.id });
        }
      }
    }
    // Native flows predating admittedAt were inserted at admission. Imports instead
    // preserve the source time on the task, or deliberately have no known admission.
    const imported = new Set<string>();
    const needsImports = flowsInWindow.some((flow) => Option.isNone(Option.fromUndefinedOr(flow.admittedAt)));
    let importsComplete = !needsImports || ++ranges <= 2048;
    if (needsImports && importsComplete) {
      const sources = await ctx.db
        .query("importSources")
        .withIndex("by_source", (q) => q.eq("workflow", workflow))
        .take(4096);
      if (sources.length === 4096) {
        importsComplete = false;
      } else {
        for (const source of sources) {
          if (!fits(source)) {
            importsComplete = false;
            break;
          }
          imported.add(source.task);
        }
      }
    }
    const origins = new Map<string, { task: string; from: LineStart; at: number }>();
    for (const flow of flowsInWindow) {
      let maybeQueuedAt = Option.fromUndefinedOr(flow.admittedAt);
      if (Option.isSome(maybeQueuedAt)) {
        origins.set(flow._id, { task: flow.task, from: { event: flow.startedBy }, at: maybeQueuedAt.value });
      } else if (importsComplete) {
        if (!imported.has(flow.task)) maybeQueuedAt = Option.some(Math.min(Math.floor(flow._creationTime), flow.enteredAt));
        else if (++ranges <= 2048) {
          const maybeOriginal = Option.filter(Option.fromNullOr(await ctx.db.get(flow.task)), fits);
          maybeQueuedAt = Option.flatMap(maybeOriginal, (original) => Option.fromUndefinedOr(original.createdAt));
          if (Option.isNone(maybeOriginal)) importsComplete = false;
        }
      }
      if (Option.isNone(maybeQueuedAt)) completeArrivals = false;
      else arrivals.push(maybeQueuedAt.value);
      const maybeEnd = Option.fromUndefinedOr(terminals.get(flow.place));
      if (Option.isSome(maybeEnd))
        completions.push({
          taskId: flow.task,
          runId: flow._id,
          ...optionalField("queuedAt", maybeQueuedAt),
          endedAt: flow.enteredAt,
          end: maybeEnd.value,
        });
    }
    const { runs, local } = await activityRuns(ctx, {
      workflow,
      from,
      asOf,
      flows: flowsInWindow,
      completed: completedFlows,
      fits,
      ranges: importsComplete ? 2048 - ranges : 0,
    });
    // Replay in take order so retries keep the last successful origin.
    runs.sort((a, b) => a._creationTime - b._creationTime);
    const attempts: ActivityAttempt[] = runs.flatMap((run) => {
      const maybeEndedAt = Option.fromUndefinedOr(run.endedAt);
      if (Option.isNone(maybeEndedAt)) return [];
      const endedAt = maybeEndedAt.value;
      const maybeEdge = lineInto(run.takenFrom.place, run.step);
      // A line encodes both endpoints. A bare end-state queue may have been retargeted.
      const retired =
        !places.has(run.takenFrom.place) &&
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
          settled: run.status === "ended" || completedFlows.has(run.flow),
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
    return summarizeHistory(
      {
        workflow: definition,
        asOf,
        maybeModelGroups: Option.none(),
        maybeAttempts: Option.some(attempts),
        maybeCompletions: Option.some(completions),
        maybeRunning: Option.some(running),
        maybeQueued: Option.some(queued),
        maybeArrivals: completeArrivals ? Option.some(arrivals) : Option.none(),
      },
      { metrics: "finished", localCounts: local ? "available" : "unavailable" },
    );
  },
});

const spreadValidator = v.object({ median: v.number(), p90: v.number() });

/** The nearest-rank percentile of `values`, or 0 when there are none, as these queries have always answered. */
const percentile = (values: ReadonlyArray<number>, fraction: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return Option.getOrElse(Arr.get(sorted, Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))), () => 0);
};

const spreadOf = (values: ReadonlyArray<number>) => ({ median: percentile(values, 0.5), p90: percentile(values, 0.9) });

const countOf = (counts: ReadonlyMap<string, number>, key: string): number => Option.getOrElse(Option.fromUndefinedOr(counts.get(key)), () => 0);

const tokensOf = (run: Doc<"stepRuns">) => run.spend.fresh + run.spend.cacheWrite + run.spend.cacheRead + run.spend.output;

/**
 * The size a read of `stepStats` assumes for each run until it has read a larger one. This library's worker sends a run
 * of a few KB, about 25 KB with the 20,000-byte note it may add, so 64 KB covers that with room to spare.
 */
const ASSUMED_RUN_BYTES = 64 * 1024;

/** The bytes of runs `stepStats` counts: half of the 16 MiB Convex lets a transaction read, as `activityRuntime` counts. */
const STEP_STATS_MOST_BYTES = 8 * 1024 * 1024;

/** The bytes `stepStats` reads at most, the runs read past `STEP_STATS_MOST_BYTES` included: 1 MiB is left for its caller. */
const STEP_STATS_MOST_READ_BYTES = 15 * 1024 * 1024;

/**
 * Where a newest-first read of a step's runs goes on: from the runs that started at `startedAt`, all of them; or, with
 * `maybeCreationTime`, those of that moment made before it, then the runs that started before.
 */
interface RunPosition {
  readonly startedAt: number;
  readonly maybeCreationTime: Option.Option<number>;
}

/**
 * A step's runs that started in `[since, until)`, oldest first: every one, or the newest that come to no more than
 * `defaultRetention.keepAtLeastRuns` runs and `STEP_STATS_MOST_BYTES`, with `maybeCountedSince`, from when every run
 * is among them. Runs that started at the same moment are all kept or all left out, so the runs kept are exactly those
 * that started in `[countedSince, until)`; a run starts at a whole millisecond (`Date.now()` in the store), so that is
 * one millisecond after the newest run left out started.
 *
 * It reads newest first, as many runs at a time as fit in what is left of `STEP_STATS_MOST_READ_BYTES` at
 * `ASSUMED_RUN_BYTES` each, or at four times the largest run read so far once that is more. A step of 100 runs takes one
 * read, and 10,000 small runs about 50. Each read is one index range: it reads again the runs of the moment the last
 * read ended in, as one more run that started then may be unread. Only a read whose runs all started at one moment,
 * as a sub-workflow step's can, goes on after its last run, by two ranges.
 *
 * A run can be larger than that. Worker access lets one hold about 430 KB (src/worker-access/limits.ts): a 20,000-byte
 * note, 200,000 bytes of measurements, and skipped writes that keep the names of the other tasks as the worker sent
 * them, up to the 200,000 bytes all its writes to other tasks may take; a failed run holds an error and an outside
 * failure of 20,000 bytes each instead of the note. The organization's own `complete` and `fail`, called by its code or
 * with its deploy key, check no size, so there a run can hold up to Convex's 1 MiB. So the read still fails when, going
 * back in time, the runs of one read together pass what is left of Convex's 16 MiB: about forty runs of the worker's
 * largest, or sixteen of 1 MiB, right after runs of 16 KB or less. A run that large takes a step that writes hundreds
 * of files, or names tasks that don't exist with very long names, and a stretch of them older than small ones is rarer
 * still, so the read is sized for the runs steps make; bounding a run's size where it is written would make it safe
 * outright.
 *
 * A query that iterates or paginates can't be used: the audit refuses the first, and the second, in a query a page
 * follows live, reads its whole first range again on every change, past any byte bound.
 */
const newestRunsThatFit = async (
  ctx: QueryCtx,
  input: { readonly workflow: string; readonly step: string; readonly since: number; readonly until: number },
): Promise<{ readonly runs: ReadonlyArray<Doc<"stepRuns">>; readonly maybeCountedSince: Option.Option<number> }> => {
  const { workflow, step, since, until } = input;
  const startedBefore = (before: number, most: number) =>
    ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", workflow).eq("step", step).gte("startedAt", since).lt("startedAt", before))
      .order("desc")
      .take(most);
  /** Up to `most` runs, newest first, from `position`. */
  const runsFrom = (position: RunPosition, most: number) =>
    Option.match(position.maybeCreationTime, {
      onNone: () =>
        ctx.db
          .query("stepRuns")
          .withIndex("by_workflow_step_started", (q) =>
            q.eq("workflow", workflow).eq("step", step).gte("startedAt", since).lte("startedAt", position.startedAt),
          )
          .order("desc")
          .take(most),
      onSome: async (creationTime) => {
        const sameMoment = await ctx.db
          .query("stepRuns")
          .withIndex("by_workflow_step_started", (q) =>
            q.eq("workflow", workflow).eq("step", step).eq("startedAt", position.startedAt).lt("_creationTime", creationTime),
          )
          .order("desc")
          .take(most);
        return sameMoment.length === most ? sameMoment : [...sameMoment, ...(await startedBefore(position.startedAt, most - sameMoment.length))];
      },
    });
  const newestFirst: Array<Doc<"stepRuns">> = [];
  let bytes = 0;
  let largest = 0;
  let maybePosition = Option.none<RunPosition>();
  while (true) {
    // One more than are counted, to see whether there are more. Counting stops at 8 MiB, and no run is over 1 MiB, so
    // what is left of 15 MiB holds at least one run at four times the largest: `most` is at least 1.
    const perRun = Math.max(ASSUMED_RUN_BYTES, 4 * largest);
    const most = Math.min(defaultRetention.keepAtLeastRuns - newestFirst.length + 1, Math.floor((STEP_STATS_MOST_READ_BYTES - bytes) / perRun));
    const runs = await Option.match(maybePosition, { onNone: () => startedBefore(until, most), onSome: (position) => runsFrom(position, most) });
    for (const run of runs) {
      const size = getDocumentSize(run);
      bytes += size;
      largest = Math.max(largest, size);
      if (newestFirst.length === defaultRetention.keepAtLeastRuns || bytes > STEP_STATS_MOST_BYTES) {
        const kept = newestFirst.filter((each) => each.startedAt > run.startedAt);
        return { runs: kept.toReversed(), maybeCountedSince: Option.some(run.startedAt + 1) };
      }
      newestFirst.push(run);
    }
    const maybeLast = Arr.last(runs);
    if (runs.length < most || Option.isNone(maybeLast)) return { runs: newestFirst.toReversed(), maybeCountedSince: Option.none() };
    const last = maybeLast.value;
    // The runs of the last one's moment come last, newest first; the next read gives them again, with any left unread.
    const ofItsMoment = runs.filter((run) => run.startedAt === last.startedAt).length;
    const isOneMoment = ofItsMoment === runs.length;
    if (!isOneMoment) newestFirst.splice(newestFirst.length - ofItsMoment);
    maybePosition = Option.some({ startedAt: last.startedAt, maybeCreationTime: isOneMoment ? Option.some(last._creationTime) : Option.none() });
  }
};

/**
 * One step's figures over the runs that started in `[since, until)`: how many runs, how they ended, what they spent,
 * and, per task (a task's runs added up, retries included), the spread of wall time, CPU and tokens over the tasks
 * whose runs have all finished. It counts the newest runs, up to 10,000 (as many as a step keeps by default) and 8 MiB
 * of them. When the range holds more, the answer has `countedSince`: it covers exactly the runs that started in
 * `[countedSince, until)`, and asking with `until: countedSince` gives the ones before. An answer that counts every run
 * has no `countedSince`, and is what it was before 6.7.0.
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
    /**
     * The CPU of the worker's own work and of the processes that ended while the runs ran, added up. `child` adds up the
     * runs that know theirs; `childUnknownRuns`, present only when there are some, counts the runs that don't.
     */
    cpuSeconds: v.object({ own: v.number(), child: v.number(), childUnknownRuns: v.optional(v.number()) }),
    peakMemoryMb: v.number(),
    filesWritten: v.number(),
    agents: v.array(v.object({ agent: v.string(), runs: v.number() })),
    tasks: v.number(),
    perTask: v.object({ wallSeconds: spreadValidator, cpuSeconds: spreadValidator, tokens: spreadValidator }),
    /** Present only when runs in the range were left out: the figures cover the runs that started from then on. */
    countedSince: v.optional(v.number()),
  }),
  handler: async (ctx, args) => {
    const until = Option.getOrElse(Option.fromUndefinedOr(args.until), () => Number.MAX_SAFE_INTEGER);
    const { runs, maybeCountedSince } = await newestRunsThatFit(ctx, { workflow: args.workflow, step: args.step, since: args.since, until });
    const count = (what: (run: Doc<"stepRuns">) => Option.Option<string>) => {
      const counts = new Map<string, number>();
      for (const key of Arr.getSomes(runs.map(what))) counts.set(key, countOf(counts, key) + 1);
      return [...counts.entries()];
    };
    const sum = (what: (run: Doc<"stepRuns">) => number) => runs.reduce((total, run) => total + what(run), 0);
    /** A run's started processes' CPU, where it is known. */
    const childCpuOf = (run: Doc<"stepRuns">) => Option.getOrElse(Option.fromUndefinedOr(run.used.childCpuSeconds), () => 0);
    const childUnknownRuns = runs.filter((run) => Option.isNone(Option.fromUndefinedOr(run.used.childCpuSeconds))).length;

    const byTask = new Map<string, Array<Doc<"stepRuns">>>();
    for (const run of runs) byTask.set(run.task, [...Option.getOrElse(Option.fromUndefinedOr(byTask.get(run.task)), () => []), run]);
    const wallMs = (run: Doc<"stepRuns">) =>
      Option.match(Option.fromUndefinedOr(run.endedAt), { onNone: () => 0, onSome: (endedAt) => endedAt - run.startedAt });
    const finishedTasks = [...byTask.values()].filter((taskRuns) => taskRuns.every((run) => Option.isSome(Option.fromUndefinedOr(run.endedAt))));
    const perTask = (what: (run: Doc<"stepRuns">) => number) => finishedTasks.map((taskRuns) => taskRuns.reduce((total, run) => total + what(run), 0));

    return {
      calls: runs.length,
      running: runs.filter((run) => run.status === "running").length,
      failed: runs.filter((run) => run.status === "failed").length,
      endStates: count((run) => Option.fromUndefinedOr(run.endState)).map(([endState, total]) => ({ endState, runs: total })),
      spend: {
        fresh: sum((run) => run.spend.fresh),
        cacheWrite: sum((run) => run.spend.cacheWrite),
        cacheRead: sum((run) => run.spend.cacheRead),
        output: sum((run) => run.spend.output),
        requests: sum((run) => run.spend.requests),
        costUsd: sum((run) => run.spend.costUsd),
        compiles: sum((run) => run.spend.compiles),
      },
      wallSeconds: sum((run) => wallMs(run) / 1000),
      cpuSeconds: { own: sum((run) => run.used.ownCpuSeconds), child: sum(childCpuOf), ...(childUnknownRuns > 0 ? { childUnknownRuns } : {}) },
      peakMemoryMb: runs.reduce((peak, run) => Math.max(peak, run.used.peakMemoryMb), 0),
      filesWritten: sum((run) => run.used.filesWritten),
      agents: count((run) => Option.fromUndefinedOr(run.agent)).map(([agent, total]) => ({ agent, runs: total })),
      tasks: byTask.size,
      perTask: {
        wallSeconds: spreadOf(perTask((run) => wallMs(run) / 1000)),
        cpuSeconds: spreadOf(perTask((run) => run.used.ownCpuSeconds + childCpuOf(run))),
        tokens: spreadOf(perTask(tokensOf)),
      },
      ...optionalField("countedSince", maybeCountedSince),
    };
  },
});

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
    const until = Option.getOrElse(Option.fromUndefinedOr(args.until), () => Number.MAX_SAFE_INTEGER);
    const tasks = await everyRow(`the tasks step ${args.parent.step} of ${args.parent.workflow} made`, (most) =>
      ctx.db
        .query("tasks")
        .withIndex("by_parent_step", (q) => q.eq("parent.workflow", args.parent.workflow).eq("parent.step", args.parent.step))
        .take(most),
    );
    let spend: StepSpend = noSpend;
    const tokensByParentTask = new Map<string, number>();
    for (const task of tasks) {
      const maybeParent = Option.fromUndefinedOr(task.parent);
      if (Option.isNone(maybeParent)) continue;
      const parentTask = maybeParent.value.task;
      const runs = await everyRow(`the runs of task ${task._id}`, (most) =>
        ctx.db
          .query("stepRuns")
          .withIndex("by_task", (q) => q.eq("task", task._id))
          .take(most),
      );
      for (const run of runs.filter((candidate) => candidate.startedAt >= args.since && candidate.startedAt < until)) {
        spend = {
          fresh: spend.fresh + run.spend.fresh,
          cacheWrite: spend.cacheWrite + run.spend.cacheWrite,
          cacheRead: spend.cacheRead + run.spend.cacheRead,
          output: spend.output + run.spend.output,
          requests: spend.requests + run.spend.requests,
          costUsd: spend.costUsd + run.spend.costUsd,
          compiles: spend.compiles + run.spend.compiles,
        };
        tokensByParentTask.set(parentTask, countOf(tokensByParentTask, parentTask) + tokensOf(run));
      }
    }
    return { spend, parentTasks: tokensByParentTask.size, perParentTaskTokens: spreadOf([...tokensByParentTask.values()]) };
  },
});

const runResult = {
  status: v.string(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator),
};

const resultOf = (run: Doc<"stepRuns">) => ({
  status: run.status,
  ...optionalField("endedAt", Option.fromUndefinedOr(run.endedAt)),
  ...optionalField("endState", Option.fromUndefinedOr(run.endState)),
  ...optionalField("error", Option.fromUndefinedOr(run.error)),
  ...optionalField("modelChoice", Option.fromUndefinedOr(run.modelChoice)),
});

/** An authorized host can inspect several steps in one query without consuming a pagination cursor. */
export const recentRuns = query({
  args: { workflow: v.string(), step: v.string(), limit: v.number() },
  returns: v.array(v.object(runResult)),
  handler: async (ctx, { workflow, step, limit }) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("limit must be an integer from 1 to 10");
    const runs = await ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", workflow).eq("step", step))
      .order("desc")
      .take(limit);
    return runs.map(resultOf);
  },
});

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
    const since = Option.getOrElse(Option.fromUndefinedOr(args.since), () => 0);
    const runs = await ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", args.workflow).eq("step", args.step).gte("startedAt", since))
      .order("desc")
      .paginate(args.paginationOpts);
    return {
      isDone: runs.isDone,
      continueCursor: runs.continueCursor,
      page: runs.page.map((run) => ({
        task: run.task,
        call: run.call,
        ...resultOf(run),
        startedAt: run.startedAt,
        ...optionalField("agent", Option.fromUndefinedOr(run.agent)),
        spend: run.spend,
        transcripts: run.transcripts,
        ...optionalField("skippedOthers", Option.fromUndefinedOr(run.skippedOthers)),
      })),
    };
  },
});
