import { v, type VAny } from "convex/values";
import { graphValidator, taskFileValidator } from "../src/graph";
import { modelChoiceValidator } from "../src/model-selection";

/**
 * What a workforce's public queries take and answer, as JSON: the part of it a page reads. A field that may be missing is
 * missing there, and null is an answer that there is nothing. `live.ts` and `figures.ts` hold the types these state.
 */

const json: VAny<unknown> = v.any();
const fields = v.record(v.string(), json);

/** Where a page asks for tasks. */
export const place = v.union(
  v.object({ line: v.string() }),
  v.object({ step: v.string() }),
  v.object({ inFrontOf: v.string() }),
  v.object({ end: v.string() }),
);
export const paging = v.object({ numItems: v.number(), cursor: v.union(v.string(), v.null()) });

/** A task at a place, as the workforce's `tasksAt` returns it. */
export const taskRow = v.object({
  task: v.string(),
  fields,
  enteredAt: v.number(),
  note: v.optional(v.string()),
  run: v.optional(v.object({ worker: v.optional(v.string()), call: v.number() })),
});

const spend = v.object({ fresh: v.number(), cacheWrite: v.number(), cacheRead: v.number(), output: v.number(), costUsd: v.number() });

/** One run from the workforce's `stepRuns`, newest started first. */
export const stepRunRow = v.object({
  task: v.string(),
  call: v.number(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  agent: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator.pick("model", "connector")),
  spend,
  transcripts: v.array(taskFileValidator),
});

/** The workforce's `counts`: the tasks on every line, in every step and at every end state. */
export const workflowCounts = v.object({
  lines: v.array(v.object({ line: v.string(), tasks: v.number() })),
  steps: v.array(v.object({ step: v.string(), tasks: v.number(), blockedReason: v.optional(v.string()), modelPriority: v.optional(v.array(v.string())) })),
  ends: v.array(v.object({ end: v.string(), tasks: v.number() })),
  /** The tasks moved to each step by hand that wait in its own queue, which is no line: absent while none do, and from a server before 7.3.0. */
  manual: v.optional(v.array(v.object({ step: v.string(), tasks: v.number() }))),
});

/** The parts of the workforce's `stepStats` the figures read. */
export const stepStats = v.object({
  calls: v.number(),
  running: v.number(),
  endStates: v.array(v.object({ endState: v.string(), runs: v.number() })),
  spend,
  wallSeconds: v.number(),
  perTask: v.object({ wallSeconds: v.object({ median: v.number(), p90: v.number() }) }),
  /** Present only when the step had more runs than one read counts: the figures cover the runs that started from then on. */
  countedSince: v.optional(v.number()),
});

/** A workflow as it is registered, and a task's fields: null where there is none by that name. */
export const registered = v.union(v.object({ graph: graphValidator, version: v.string() }), v.null());
export const taskFields = v.union(v.object({ fields }), v.null());
