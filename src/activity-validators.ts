import { v } from "convex/values";

/**
 * What an activity diagram draws and measures, as JSON: an organization's query answers with it, and a machine sends it over
 * its socket. A field that may be missing is missing there, and null is a value that is not known. `activity.ts` holds the
 * types these state, and a reader makes an Option of such a field where it reads it.
 */

/** A property only another member of a union has. */
export const absent = v.optional(v.union());
export const texts = v.array(v.string());
/** What a source may not know: null says so, and an empty list or a zero is a reading. */
export const orNull = v.null();

/** A name kept as it was where the diagram had to change it to tell two elements apart. */
export const originalId = v.optional(v.string());

export const input = v.union(
  v.object({ originalId, id: v.string(), name: v.literal("event"), resource: v.string(), eventTypes: texts }),
  v.object({ originalId, id: v.string(), name: v.literal("timer"), schedule: v.string() }),
  v.object({ originalId, id: v.string(), name: v.literal("enqueue") }),
);

export const effect = v.union(
  v.object({ op: v.union(v.literal("action"), v.literal("event")), resource: v.string(), name: v.string() }),
  v.object({ op: v.literal("enqueue"), target: v.string() }),
);

export const modelWindow = v.object({
  window: v.string(),
  /** Remaining percentage points. Zero is a reading, null is an unknown reading. */
  remainingPercent: v.union(v.number(), orNull),
  /** When the window starts over, in Unix milliseconds. Omitted when the provider does not say. */
  resetsAt: v.optional(v.number()),
});

export const subscription = v.object({
  /** A position in this report, never an account, resource or connection ID. */
  id: v.number(),
  /** The public plan name, such as Claude Max. Omitted when the provider does not say. */
  plan: v.optional(v.string()),
});

export const modelFields = {
  icon: v.string(),
  name: v.string(),
  /** A permitted display name, never a resource key, account path or connection ID. */
  connector: v.optional(v.string()),
  /** Authorized snapshots only. Null means unavailable, [] means unsupported. */
  windows: v.optional(v.union(v.array(modelWindow), orNull)),
  /** Authorized snapshots only. Omitted by older reports and when no connector is bound. */
  subscription: v.optional(subscription),
};
export const model = v.object(modelFields);

export const modelGroup = v.object({ kind: v.union(v.literal("agent"), v.literal("decision")), title: v.optional(v.string()), choices: v.array(model) });

export const runtimeModelGroup = v.object({
  /** A worker reading expires at this Unix millisecond even if the subscription sends no further updates. */
  choices: v.array(v.object({ ...modelFields, reportExpiresAt: v.optional(v.number()) })),
  /** Zero-based preference for new work. Null means no eligible choice. */
  active: v.union(v.number(), orNull),
});

export const classifier = v.object({ ...modelFields, kind: v.literal("classification") });

export const nodeFields = { originalId, id: v.string(), title: v.string() };
export const node = v.object(nodeFields);

export const descriptionFields = { title: v.string(), description: v.string(), effects: v.optional(v.array(effect)), question: v.optional(v.string()) };
export const description = v.object(descriptionFields);

export const runnableActivity = v.union(
  v.object({ ...descriptionFields, kind: v.literal("decision"), classifiers: v.optional(v.array(classifier)) }),
  v.object({ ...descriptionFields, kind: v.optional(v.literal("human")), classifiers: absent }),
);

export const stepFields = { ...nodeFields, ...descriptionFields };
export const step = v.union(
  v.object({ ...stepFields, kind: v.union(v.literal("code"), v.literal("human")), modelGroup: absent, models: absent, workflow: absent }),
  v.object({ ...stepFields, kind: v.literal("agent"), modelGroup: v.optional(v.string()), models: v.optional(v.array(model)), workflow: absent }),
  v.object({ ...stepFields, kind: v.literal("decision"), modelGroup: v.optional(v.string()), models: v.array(classifier), workflow: absent }),
  /** A call waits for this child to finish. An independent enqueue is an effect. */
  v.object({ ...stepFields, kind: v.literal("subworkflow"), workflow: v.string(), modelGroup: absent, models: absent }),
);

export const edge = v.object({ id: v.string(), from: v.string(), to: v.string(), guard: v.optional(v.string()) });

export const workflow = v.object({
  ...nodeFields,
  modelGroups: v.optional(v.record(v.string(), modelGroup)),
  inputs: v.array(input),
  steps: v.array(step),
  edges: v.array(edge),
  ends: v.optional(v.array(node)),
});

export const taskFields = { ...nodeFields, runId: v.optional(v.string()), since: v.number(), details: v.optional(v.string()) };
export const task = v.object(taskFields);

export const stats = v.object({
  /** Retained for older readers that require the sum. */
  total: v.number(),
  /** Mean of the samples ranked below. Older snapshots omit it, and each account can have a different sample count. */
  average: v.optional(v.number()),
  p50: v.number(),
  p90: v.number(),
  p99: v.number(),
});

export const accountFields = <Unit extends "usd" | "percent">(unit: Unit) => ({ provider: v.string(), model: v.string(), unit: v.literal(unit) });
/** Attributable consumption, in percentage points of this subscription and quota window. */
export const percentFields = { ...accountFields("percent"), subscription: v.string(), window: v.string() };
export const usdFields = { ...accountFields("usd"), subscription: absent, window: absent };
export const account = v.union(v.object(usdFields), v.object(percentFields));

export const usage = v.union(v.object({ ...usdFields, value: v.number() }), v.object({ ...percentFields, value: v.number() }));
export const usageStats = v.union(v.object({ ...usdFields, stats }), v.object({ ...percentFields, stats }));

export const count = v.union(v.number(), orNull);
export const measured = v.union(stats, orNull);
export const window = v.object({
  count,
  completed: count,
  /** Distinct runs that finished the workflow in this window and ever visited this step or queue. */
  finishedThrough: v.optional(count),
  time: measured,
  wait: measured,
  cpu: measured,
  usage: v.union(v.array(usageStats), orNull),
});

/** What a place has now: its first tasks running and waiting, and how many when it lists only some. */
export const liveFields = {
  running: v.union(v.array(task), orNull),
  queued: v.union(v.array(task), orNull),
  runningCount: v.optional(v.number()),
  queuedCount: v.optional(v.number()),
};
export const live = v.object(liveFields);
export const windows = v.object({ 1: window, 24: window, 168: window });
export const measurements = v.object({ ...liveFields, windows });

export const runtimeModelGroups = v.record(v.string(), runtimeModelGroup);
export const places = v.record(v.string(), measurements);

/** A runtime's tasks as they are now, with no history: what a page follows live. */
export const now = v.object({
  modelGroups: v.optional(runtimeModelGroups),
  workflow: live,
  steps: v.record(v.string(), live),
  edges: v.record(v.string(), live),
});

/** A place's history alone. */
export const finishedPlace = v.object({ windows });
export const finishedPlaces = v.record(v.string(), finishedPlace);
/** A runtime's history alone: the windows ending at `asOf`, over the tasks that finished the workflow in them. */
export const finished = v.object({
  asOf: v.number(),
  workflow: finishedPlace,
  steps: finishedPlaces,
  edges: finishedPlaces,
  ends: v.optional(finishedPlaces),
});
export const runtime = v.object({
  asOf: v.number(),
  /** Omitted groups have no current routing report. Past invocations keep their recorded choice. */
  modelGroups: v.optional(runtimeModelGroups),
  workflow: measurements,
  steps: places,
  edges: places,
  ends: v.optional(places),
});

export const attempt = v.object({
  runId: v.string(),
  taskId: v.string(),
  step: v.string(),
  edge: v.optional(v.string()),
  /** The recorded input is proven to be outside the current graph. Omit when the origin is unknown. */
  retiredEdge: v.optional(v.literal(true)),
  queuedAt: v.optional(v.number()),
  startedAt: v.number(),
  endedAt: v.number(),
  cpuMs: v.optional(v.number()),
  usage: v.optional(v.array(usage)),
  usageIncomplete: v.optional(v.boolean()),
  /** False on an attempt that returns to the queue for retry. */
  settled: v.optional(v.boolean()),
});

export const completion = v.object({
  runId: v.string(),
  taskId: v.string(),
  queuedAt: v.optional(v.number()),
  startedAt: v.optional(v.number()),
  endedAt: v.number(),
  end: v.optional(v.string()),
});

export const history = v.object({
  workflow,
  modelGroups: v.optional(runtimeModelGroups),
  asOf: v.number(),
  attempts: v.union(v.array(attempt), orNull),
  completions: v.union(v.array(completion), orNull),
  running: v.union(v.array(v.object({ ...taskFields, step: v.string(), edge: v.optional(v.string()), queuedAt: v.optional(v.number()) })), orNull),
  queued: v.union(v.array(v.union(v.object({ ...taskFields, edge: v.string() }), v.object({ ...taskFields, step: v.string() }))), orNull),
  /** First admission per workflow run, including unfinished runs. Omit if the source does not record arrivals. */
  arrivals: v.optional(v.array(v.number())),
});
