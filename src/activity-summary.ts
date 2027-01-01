import { Array as Arr, Option, Predicate, Record, Schema, Struct } from "effect";
import type {
  ActivityAttempt,
  ActivityCompletion,
  ActivityHistory,
  ActivityHours,
  ActivityLive,
  ActivityMeasurements,
  ActivityNow,
  ActivityRuntime,
  ActivityStats,
  ActivityTask,
  ActivityUsage,
  ActivityUsageStats,
  ActivityWindow,
  ActivityWorkflow,
} from "./activity";
import { runtimeModelGroups } from "./activity-models";
import { isTrue, optionalField } from "./optional-field";

type RunningTask = NonNullable<ActivityHistory["running"]>[number];
type QueuedTask = NonNullable<ActivityHistory["queued"]>[number];

/**
 * A task that finished the workflow, and whether the attempts hold every run it had: its source read all of them, and
 * retention can have deleted none. A task with this set and no attempt had no run, such as one withdrawn while it waited;
 * without it, no attempt means its runs weren't read, and the figures its finish falls in are unknown.
 */
export type CompletionRead = ActivityCompletion & { readonly hasEveryRun: boolean };

/** A workflow's history as its source could read it: none where it could not read something whole. */
export interface HistoryRead {
  readonly workflow: ActivityWorkflow;
  readonly asOf: number;
  readonly maybeModelGroups: Option.Option<NonNullable<ActivityHistory["modelGroups"]>>;
  readonly maybeAttempts: Option.Option<readonly ActivityAttempt[]>;
  readonly maybeCompletions: Option.Option<readonly CompletionRead[]>;
  readonly maybeRunning: Option.Option<readonly RunningTask[]>;
  readonly maybeQueued: Option.Option<readonly QueuedTask[]>;
  /** First admission per workflow run, including unfinished runs. None when the source does not record arrivals. */
  readonly maybeArrivals: Option.Option<readonly number[]>;
}

export interface SummaryOptions {
  /**
   * Which runs each place reports: those that finished there during the window, or those that finished the workflow during it,
   * with their earlier attempts through that finish.
   */
  readonly metrics: "local" | "finished";
  /** Unavailable when only finished runs were read, so partial local arrivals and completions are never displayed. */
  readonly localCounts: "available" | "unavailable";
}

const isMeasured = (value: number): boolean => Number.isFinite(value) && value >= 0;

/**
 * An attempt as the summary counts it, read once. A Convex query has one second for its own code, and an attempt counts in
 * several places and windows, so what may be missing is a flag here beside a number that is read only when the flag is set.
 */
interface Visit {
  readonly run: string;
  readonly step: string;
  readonly maybeEdge: Option.Option<string>;
  readonly isOnRetiredEdge: boolean;
  readonly isSettled: boolean;
  readonly startedAt: number;
  readonly endedAt: number;
  /** When it was queued, or started where the source doesn't say. */
  readonly enteredAt: number;
  readonly hasWait: boolean;
  readonly hasCpu: boolean;
  readonly cpuMs: number;
  readonly hasUsage: boolean;
  readonly usage: readonly ActivityUsage[];
}

const visitOf = (attempt: ActivityAttempt, mustReportUsage: boolean): Visit => {
  const maybeQueuedAt = Option.fromUndefinedOr(attempt.queuedAt);
  const maybeCpu = Option.filter(Option.fromUndefinedOr(attempt.cpuMs), isMeasured);
  const usage = Option.getOrElse(Option.fromUndefinedOr(attempt.usage), () => []);
  return {
    run: runKey(attempt),
    step: attempt.step,
    maybeEdge: Option.fromUndefinedOr(attempt.edge),
    isOnRetiredEdge: isTrue(Option.fromUndefinedOr(attempt.retiredEdge)),
    isSettled: !Option.contains(Option.fromUndefinedOr(attempt.settled), false),
    startedAt: attempt.startedAt,
    endedAt: attempt.endedAt,
    enteredAt: Option.getOrElse(maybeQueuedAt, () => attempt.startedAt),
    hasWait: Option.exists(maybeQueuedAt, (queuedAt) => queuedAt <= attempt.startedAt),
    hasCpu: Option.isSome(maybeCpu),
    cpuMs: Option.getOrElse(maybeCpu, () => 0),
    hasUsage: !isTrue(Option.fromUndefinedOr(attempt.usageIncomplete)) && !(mustReportUsage && usage.length === 0),
    usage,
  };
};

/** One run's figures at a place. A figure counts only while its flag is set. */
interface Sample {
  readonly endedAt: number;
  readonly hasTime: boolean;
  readonly time: number;
  readonly hasWait: boolean;
  readonly wait: number;
  readonly hasCpu: boolean;
  readonly cpu: number;
  readonly hasUsage: boolean;
  readonly usage: readonly ActivityUsage[];
}

const runKey = ({ taskId, runId }: { readonly taskId: string; readonly runId: string }) => JSON.stringify([taskId, runId]);
/** A live task's run, as `runKey` names it; one whose source names no run matches no attempt. */
const liveKey = (task: ActivityTask) =>
  Option.match(Option.fromUndefinedOr(task.runId), { onNone: () => JSON.stringify([task.id]), onSome: (runId) => runKey({ taskId: task.id, runId }) });

const latest = (times: ReadonlyMap<string, number>, key: string) => Option.getOrElse(Option.fromUndefinedOr(times.get(key)), () => -Infinity);

/** Compute each task's figures before ranking tasks. Retry queues can preserve the original queue timestamp. */
const sampleOf = (visits: readonly Visit[], endedAt: number, maybeStart: Option.Option<number>): Sample => {
  const previous = new Map<string, number>();
  // The step of the visit before, which most visits try again, and when its last try ended.
  let step = "";
  let end = -Infinity;
  const usage: ActivityUsage[] = [];
  let wait = 0;
  let cpu = 0;
  let hasWait = visits.length > 0;
  let hasCpu = visits.length > 0;
  let hasUsage = true;
  for (const visit of visits) {
    if (visit.step !== step) {
      previous.set(step, end);
      step = visit.step;
      end = latest(previous, step);
    }
    if (visit.hasWait) wait += Math.max(0, visit.startedAt - Math.max(end, visit.enteredAt));
    else hasWait = false;
    end = Math.max(end, visit.endedAt);
    if (visit.hasCpu) cpu += visit.cpuMs;
    else hasCpu = false;
    if (visit.hasUsage) usage.push(...visit.usage);
    else hasUsage = false;
  }
  const time = endedAt - Option.getOrElse(maybeStart, () => endedAt);
  return {
    endedAt,
    hasTime: Option.isSome(maybeStart) && isMeasured(time),
    time,
    hasWait: hasWait && isMeasured(wait),
    wait,
    hasCpu: hasCpu && isMeasured(cpu),
    cpu,
    hasUsage,
    usage,
  };
};

/** Statistics of some values, which it sorts; none of no values. */
const statsOf = (values: number[]): Option.Option<ActivityStats> => {
  values.sort((a, b) => a - b);
  let total = 0;
  for (const value of values) total += value;
  const percentile = (fraction: number) => Arr.get(values, Math.ceil(values.length * fraction) - 1);
  return Option.map(Option.all({ p50: percentile(0.5), p90: percentile(0.9), p99: percentile(0.99) }), (percentiles) => ({
    total,
    average: total / values.length,
    ...percentiles,
  }));
};

type Account = Pick<Extract<ActivityUsage, { unit: "usd" }>, "provider" | "model" | "unit"> | Omit<Extract<ActivityUsage, { unit: "percent" }>, "value">;

/** The account a charge counts against; none when the charge names one only in part or has no measured value. */
const accountOf = (charge: ActivityUsage): Option.Option<Account> => {
  const { provider, model } = charge;
  if (!isMeasured(charge.value) || !provider || !model) return Option.none();
  if (charge.unit === "usd") return Option.some({ provider, model, unit: charge.unit });
  const { subscription, window } = charge;
  return subscription && window ? Option.some({ provider, model, unit: charge.unit, subscription, window }) : Option.none();
};

/** What a sample was charged on one account, added up. */
interface Charges {
  readonly account: Account;
  readonly values: number[];
  lastSample: Sample;
}

/** What runs used, by account; none when one run's usage isn't known whole, or when there is none. */
const usageOf = (samples: readonly Sample[]): Option.Option<ActivityUsageStats[]> => {
  const accounts = new Map<string, Charges>();
  for (const sample of samples) {
    if (!sample.hasUsage) return Option.none();
    for (const charge of sample.usage) {
      const maybeAccount = accountOf(charge);
      if (Option.isNone(maybeAccount)) return Option.none();
      const key = JSON.stringify(maybeAccount.value);
      const maybeCharges = Option.fromUndefinedOr(accounts.get(key));
      if (Option.isNone(maybeCharges)) {
        accounts.set(key, { account: maybeAccount.value, values: [charge.value], lastSample: sample });
        continue;
      }
      const charges = maybeCharges.value;
      const last = charges.values.length - 1;
      if (charges.lastSample === sample) charges.values[last] = Option.getOrElse(Arr.get(charges.values, last), () => 0) + charge.value;
      else charges.values.push(charge.value);
      charges.lastSample = sample;
    }
  }
  const stats = [...accounts.values()].flatMap(({ account, values }) => Option.toArray(Option.map(statsOf(values), (stats) => ({ ...account, stats }))));
  return stats.length === 0 ? Option.none() : Option.some(stats);
};

type Runs = ReadonlyMap<string, readonly Visit[]>;
const groupByRun = (visits: readonly Visit[]): Runs => Map.groupBy(visits, ({ run }) => run);
const itemsOf = <Item>(groups: ReadonlyMap<string, readonly Item[]>, key: string): readonly Item[] =>
  Option.getOrElse(Option.fromUndefinedOr(groups.get(key)), () => []);

interface Series {
  readonly maybeSamples: Option.Option<readonly Sample[]>;
  /** In Finished, sample dates are workflow finishes. Keep the place's own completion dates separately. */
  readonly maybeVisits: Option.Option<{ readonly maybeLocalEnds: Option.Option<readonly number[]>; readonly missingAt: number }>;
  readonly maybeArrivals: Option.Option<readonly number[]>;
  readonly maybeRunning: Option.Option<readonly ActivityTask[]>;
  readonly maybeQueued: Option.Option<readonly ActivityTask[]>;
}

const Missing = Schema.OptionFromNullOr(Schema.Never);
const Figures = Schema.Struct({
  count: Missing,
  completed: Missing,
  finishedThrough: Missing,
  time: Missing,
  wait: Missing,
  cpu: Missing,
  usage: Missing,
  running: Missing,
  queued: Missing,
});
/** Each figure and list as it is sent while it isn't available, which is null. Encoded once: a Schema is slow for a whole page. */
const UNAVAILABLE = Schema.encodeSync(Figures)(Record.map(Figures.fields, () => Option.none()));
type Figure = keyof typeof UNAVAILABLE;
/** A figure or list as it is sent. */
const sent = <const Key extends Figure, Value>(key: Key, maybeValue: Option.Option<Value>): Record<Key, NoInfer<Value> | (typeof UNAVAILABLE)[Key]> =>
  Option.match(maybeValue, { onNone: () => Struct.pick(UNAVAILABLE, [key]), onSome: (value) => Record.singleton(key, value) });

const MOST_TASKS = 50;
/** Tasks as they are sent: once each, by their public fields. */
const listed = (tasks: readonly ActivityTask[]): readonly ActivityTask[] => [
  ...new Map(
    tasks.map((task) => [
      task.id,
      {
        id: task.id,
        title: task.title,
        since: task.since,
        ...optionalField("details", Option.fromUndefinedOr(task.details)),
      },
    ]),
  ).values(),
];

const measurements = (asOf: number, series: Series): ActivityMeasurements => {
  const { maybeSamples, maybeVisits, maybeArrivals } = series;
  const window = (hours: ActivityHours): ActivityWindow => {
    const from = asOf - hours * 3_600_000;
    const within = (at: number) => at >= from && at <= asOf;
    const countWithin = (times: readonly number[]) => {
      let count = 0;
      for (const at of times) if (within(at)) count++;
      return count;
    };
    const maybeFinished = Option.filter(maybeSamples, () => !Option.exists(maybeVisits, ({ missingAt }) => within(missingAt)));
    const finished = Option.match(maybeFinished, { onNone: () => [], onSome: (samples) => samples.filter(({ endedAt }) => within(endedAt)) });
    const times: number[] = [];
    const waits: number[] = [];
    const cpus: number[] = [];
    // A figure one of the runs lacks isn't available for the window.
    let hasTimes = true;
    let hasWaits = true;
    let hasCpus = true;
    for (const sample of finished) {
      times.push(sample.time);
      waits.push(sample.wait);
      cpus.push(sample.cpu);
      hasTimes = hasTimes && sample.hasTime;
      hasWaits = hasWaits && sample.hasWait;
      hasCpus = hasCpus && sample.hasCpu;
    }
    const maybeCount = Option.as(maybeFinished, finished.length);
    const maybeCompleted = Option.match(maybeVisits, { onNone: () => maybeCount, onSome: ({ maybeLocalEnds }) => Option.map(maybeLocalEnds, countWithin) });
    return {
      ...sent("count", Option.map(maybeArrivals, countWithin)),
      ...sent("completed", maybeCompleted),
      ...(Option.isSome(maybeVisits) ? sent("finishedThrough", maybeCount) : {}),
      ...sent("time", hasTimes ? statsOf(times) : Option.none()),
      ...sent("wait", hasWaits ? statsOf(waits) : Option.none()),
      ...sent("cpu", hasCpus ? statsOf(cpus) : Option.none()),
      ...sent("usage", usageOf(finished)),
    };
  };
  return { ...liveOf(series), windows: { 1: window(1), 24: window(24), 168: window(168) } };
};

/** A window no history was read for: every figure unknown. */
export const UNREAD_WINDOW: ActivityWindow = Struct.pick(UNAVAILABLE, ["count", "completed", "time", "wait", "cpu", "usage"]);

/** A place's live tasks alone, taken from anything that holds them, a whole runtime's place included. */
export const liveTasksOf = (place: ActivityLive): ActivityLive => ({
  ...sent("running", Option.fromNullOr(place.running)),
  ...sent("queued", Option.fromNullOr(place.queued)),
  ...optionalField("runningCount", Option.fromUndefinedOr(place.runningCount)),
  ...optionalField("queuedCount", Option.fromUndefinedOr(place.queuedCount)),
});

/** A place's live tasks as they are sent: the first `MOST_TASKS` of each, and how many when there are more. */
const liveOf = (series: Pick<Series, "maybeRunning" | "maybeQueued">): ActivityLive => {
  const maybeRunning = Option.map(series.maybeRunning, listed);
  const maybeQueued = Option.map(series.maybeQueued, listed);
  const first = (maybeTasks: Option.Option<readonly ActivityTask[]>) => Option.map(maybeTasks, (tasks) => tasks.slice(0, MOST_TASKS));
  const beyond = (maybeTasks: Option.Option<readonly ActivityTask[]>) =>
    Option.map(
      Option.filter(maybeTasks, (tasks) => tasks.length > MOST_TASKS),
      (tasks) => tasks.length,
    );
  return {
    ...sent("running", first(maybeRunning)),
    ...sent("queued", first(maybeQueued)),
    ...optionalField("runningCount", beyond(maybeRunning)),
    ...optionalField("queuedCount", beyond(maybeQueued)),
  };
};

/** Where a place is on the diagram: a step's card, or the line (edge) into a step. */
interface Place {
  readonly kind: "edge" | "step";
  readonly id: string;
}

/**
 * The tasks a place shows: a step lists the tasks running in it, and tasks waiting in front of it on any of its edges or
 * in its manual-entry queue; an edge lists only those waiting on it, and never any running.
 */
const liveAt = (input: {
  readonly place: Place;
  readonly edgeOf: (id: string) => Option.Option<ActivityWorkflow["edges"][number]>;
  readonly maybeRunning: Option.Option<readonly RunningTask[]>;
  readonly maybeQueued: Option.Option<readonly QueuedTask[]>;
}) => {
  const { place, edgeOf } = input;
  const isStep = place.kind === "step";
  const waitsHere = (task: QueuedTask) => {
    if ("edge" in task) return isStep ? Option.exists(edgeOf(task.edge), (edge) => edge.to === place.id) : task.edge === place.id;
    return isStep && task.step === place.id;
  };
  return {
    maybeRunning: Option.map(input.maybeRunning, (tasks) => tasks.filter((task) => isStep && task.step === place.id)),
    maybeQueued: Option.map(input.maybeQueued, (tasks) => tasks.filter(waitsHere)),
    waitsHere,
  };
};

const edgesOf = (workflow: ActivityWorkflow) => {
  const edges = new Map(workflow.edges.map((edge) => [edge.id, edge]));
  return (id: string) => Option.fromUndefinedOr(edges.get(id));
};

/** The live tasks of a workflow and of each of its steps and edges, as `summarizeHistory` lists them, with no history. */
export const summarizeLive = (input: {
  readonly workflow: ActivityWorkflow;
  readonly maybeRunning: Option.Option<readonly RunningTask[]>;
  readonly maybeQueued: Option.Option<readonly QueuedTask[]>;
}): ActivityNow => {
  const { workflow, maybeRunning, maybeQueued } = input;
  const edgeOf = edgesOf(workflow);
  const at = (place: Place) => liveOf(liveAt({ place, edgeOf, maybeRunning, maybeQueued }));
  return {
    workflow: liveOf({ maybeRunning, maybeQueued }),
    steps: Object.fromEntries(workflow.steps.map(({ id }) => [id, at({ kind: "step", id })])),
    edges: Object.fromEntries(workflow.edges.map(({ id }) => [id, at({ kind: "edge", id })])),
  };
};

/** Summarizes what a source read of a workflow's runs, for its page and each of its steps, queues and ends. */
export const summarizeHistory = (history: HistoryRead, { metrics, localCounts }: SummaryOptions): ActivityRuntime => {
  const { workflow, asOf, maybeCompletions, maybeRunning, maybeQueued } = history;
  const inference = new Set(workflow.steps.filter((step) => step.kind === "agent" || step.kind === "decision").map((step) => step.id));
  const visits = Option.getOrElse(history.maybeAttempts, () => [])
    .filter((attempt) => attempt.startedAt <= attempt.endedAt && attempt.endedAt <= asOf)
    .map((attempt) => visitOf(attempt, inference.has(attempt.step)))
    .sort((a, b) => a.startedAt - b.startedAt);
  const hasAttempts = Option.isSome(history.maybeAttempts);
  const runs = groupByRun(visits);
  const byStep = Map.groupBy(visits, ({ step }) => step);
  const byEdge = Map.groupBy(
    visits.filter(({ maybeEdge }) => Option.isSome(maybeEdge)),
    ({ maybeEdge }) => Option.getOrElse(maybeEdge, () => ""),
  );
  const byFinish = metrics === "finished";
  const finishes = new Map<string, CompletionRead>();
  const edgeOf = edgesOf(workflow);
  const steps = new Set(workflow.steps.map(({ id }) => id));
  const incoming = Map.groupBy(byFinish ? workflow.edges.filter((edge) => steps.has(edge.from)) : [], (edge) => edge.to);
  // All windows end at asOf, so only the latest gap can affect their coverage.
  let missingAt = Option.isNone(maybeCompletions) || !hasAttempts ? asOf : -Infinity;
  const missingStepAt = new Map<string, number>();
  const missingEdgeAt = new Map<string, number>();
  if (byFinish) {
    for (const completion of Option.getOrElse(maybeCompletions, () => [])) {
      const key = runKey(completion);
      if (completion.endedAt <= asOf && !Option.exists(Option.fromUndefinedOr(finishes.get(key)), (known) => completion.endedAt <= known.endedAt)) {
        finishes.set(key, completion);
      }
    }
  }
  const maybeCompleted = Option.map(
    Option.map(maybeCompletions, (completions) => (byFinish ? [...finishes.values()] : completions)),
    (completions) =>
      completions.map((completion) => {
        const { endedAt } = completion;
        const maybeQueuedAt = Option.fromUndefinedOr(completion.queuedAt);
        const maybeStartedAt = Option.fromUndefinedOr(completion.startedAt);
        const group = itemsOf(runs, runKey(completion));
        const visits = byFinish ? group.filter((visit) => visit.endedAt <= endedAt) : group;
        let incomplete = byFinish && !visits.length && !completion.hasEveryRun;
        if (byFinish) {
          if (incomplete) missingAt = Math.max(missingAt, endedAt);
          const visited = new Set(visits.map((visit) => visit.step));
          const missing = new Set<string>();
          for (const visit of visits) {
            if (visit.isOnRetiredEdge && Option.isNone(visit.maybeEdge)) continue;
            const maybeEdge = Option.filter(Option.flatMap(visit.maybeEdge, edgeOf), (edge) => edge.to === visit.step);
            if (Option.isNone(maybeEdge)) {
              missingEdgeAt.set(visit.step, Math.max(latest(missingEdgeAt, visit.step), endedAt));
            } else if (steps.has(maybeEdge.value.from) && !visited.has(maybeEdge.value.from)) {
              missing.add(maybeEdge.value.from);
            }
          }
          // Retention can remove several earlier visits. Walk each possible predecessor once,
          // stopping at recorded visits even when a route loops back through them.
          if (missing.size) incomplete = true;
          for (const step of missing) {
            missingStepAt.set(step, Math.max(latest(missingStepAt, step), endedAt));
            for (const edge of itemsOf(incoming, step)) {
              if (!visited.has(edge.from)) missing.add(edge.from);
            }
          }
        }
        const sample = sampleOf(
          incomplete ? [] : visits,
          endedAt,
          Option.orElse(maybeQueuedAt, () => maybeStartedAt),
        );
        const maybeOwnWait = Option.map(Option.all({ started: maybeStartedAt, queued: maybeQueuedAt }), ({ started, queued }) => started - queued);
        return {
          ...sample,
          maybeEnd: Option.fromUndefinedOr(completion.end),
          hasUsage: sample.hasUsage && !incomplete,
          hasWait: sample.hasWait || Option.exists(maybeOwnWait, isMeasured),
          wait: sample.hasWait ? sample.wait : Option.getOrElse(maybeOwnWait, () => 0),
        };
      }),
  );
  const byPlace = (place: { readonly kind: "edge" | "step"; readonly id: string; readonly step: string }) => {
    const { kind, id, step } = place;
    const isStep = kind === "step";
    const trackVisits = byFinish && steps.has(step);
    const runsHere = (task: RunningTask) => (isStep ? task.step === id : Option.contains(Option.fromUndefinedOr(task.edge), id));
    const here = liveAt({ place: { kind, id }, edgeOf, maybeRunning, maybeQueued });
    const { waitsHere } = here;
    const local = hasAttempts && localCounts === "available";
    const groups = groupByRun(itemsOf(isStep ? byStep : byEdge, id));
    const arrivals: number[] = [];
    const localEnds: number[] = [];
    const samples: Sample[] = [];
    const lastEnd = (visits: readonly Visit[]) => visits.reduce((max, visit) => Math.max(max, visit.endedAt), 0);
    const isSettled = (group: readonly Visit[]) => Option.exists(Arr.last(group), (visit) => visit.isSettled);
    for (const [key, group] of groups) {
      if (!Arr.isReadonlyArrayNonEmpty(group)) continue;
      arrivals.push(group[0].enteredAt);
      const settled = isSettled(group);
      const localEnd = lastEnd(group);
      if (settled) localEnds.push(localEnd);
      if (!trackVisits) {
        if (settled) samples.push(sampleOf(group, localEnd, Option.some(group[0].startedAt)));
        continue;
      }
      const maybeFinish = Option.fromUndefinedOr(finishes.get(key));
      if (Option.isNone(maybeFinish)) continue;
      const { endedAt } = maybeFinish.value;
      const visits = group.filter((visit) => visit.endedAt <= endedAt && visit.step === step);
      if (!Arr.isArrayNonEmpty(visits)) continue;
      samples.push({ ...sampleOf(visits, lastEnd(visits), Option.some(visits[0].startedAt)), endedAt });
    }
    const live = new Map<string, number>();
    for (const task of Option.getOrElse(maybeQueued, () => [])) if (waitsHere(task)) live.set(liveKey(task), task.since);
    for (const task of Option.getOrElse(maybeRunning, () => [])) {
      if (runsHere(task))
        live.set(
          liveKey(task),
          Option.getOrElse(Option.fromUndefinedOr(task.queuedAt), () => task.since),
        );
    }
    for (const [task, at] of live) if (!Option.exists(Option.fromUndefinedOr(groups.get(task)), Predicate.not(isSettled))) arrivals.push(at);
    const ifLocal = <T>(value: T) => (local ? Option.some(value) : Option.none());
    return measurements(asOf, {
      maybeRunning: here.maybeRunning,
      maybeQueued: here.maybeQueued,
      maybeArrivals: ifLocal(arrivals),
      maybeSamples: hasAttempts && (local || trackVisits) ? Option.some(samples) : Option.none(),
      maybeVisits: trackVisits
        ? Option.some({
            maybeLocalEnds: ifLocal(localEnds),
            missingAt: Math.max(missingAt, latest(missingStepAt, step), isStep ? -Infinity : latest(missingEdgeAt, step)),
          })
        : Option.none(),
    });
  };
  return {
    asOf,
    ...optionalField(
      "modelGroups",
      Option.map(history.maybeModelGroups, (modelGroups) => runtimeModelGroups({ workflow, modelGroups })),
    ),
    workflow: measurements(asOf, { maybeSamples: maybeCompleted, maybeVisits: Option.none(), maybeArrivals: history.maybeArrivals, maybeRunning, maybeQueued }),
    steps: Object.fromEntries(workflow.steps.map(({ id }) => [id, byPlace({ kind: "step", id, step: id })])),
    edges: Object.fromEntries(workflow.edges.map(({ id, to }) => [id, byPlace({ kind: "edge", id, step: to })])),
    ends: Object.fromEntries(
      Option.getOrElse(Option.fromUndefinedOr(workflow.ends), () => []).map(({ id }) => {
        const maybeSamples = Option.map(maybeCompleted, (completed) => completed.filter((sample) => Option.contains(sample.maybeEnd, id)));
        const maybeArrivals = Option.map(maybeSamples, (samples) => samples.map((sample) => sample.endedAt));
        return [
          id,
          measurements(asOf, { maybeSamples, maybeVisits: Option.none(), maybeArrivals, maybeRunning: Option.some([]), maybeQueued: Option.some([]) }),
        ];
      }),
    ),
  };
};
