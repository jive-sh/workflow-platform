import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import {
  budgetsValidator,
  graphValidator,
  parentRefValidator,
  placeRefValidator,
  skippedOtherValidator,
  stepSpendValidator,
  stepUsedValidator,
  taskFileValidator,
  taskNoteValidator,
  workflowPackageValidator,
} from "../graph";
import { modelChoiceValidator } from "../model-selection";

/** What host view, overview, resource-use, and model modules ask a workflow's component and are answered, as JSON. */

export const nullValue = v.null();

export const workflowGetResult = v.union(
  v.null(),
  v.object({
    graph: graphValidator,
    version: v.string(),
    budgets: budgetsValidator,
    package: v.optional(workflowPackageValidator),
  }),
);

export const workflowCountsResult = v.object({
  lines: v.array(v.object({ line: v.string(), tasks: v.number() })),
  steps: v.array(v.object({ step: v.string(), tasks: v.number() })),
  ends: v.array(v.object({ end: v.string(), tasks: v.number() })),
  budgets: v.object({
    agents: v.object({ inUse: v.number(), limit: v.number() }),
    cpu: v.object({ inUse: v.number(), limit: v.number() }),
  }),
  runLimit: v.object({
    inProgress: v.number(),
    limit: v.union(v.number(), v.null()),
    overridden: v.boolean(),
    per: v.union(v.object({ field: v.string(), limit: v.number() }), v.null()),
  }),
});

export const setRunLimitArgs = v.object({ workflow: v.string(), limit: v.union(v.number(), v.null()) });

export const recentRunResult = v.object({
  status: v.string(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator),
});

export const stepStatsArgs = v.object({ workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) });
const spreadValidator = v.object({ median: v.number(), p90: v.number() });
export const stepStatsResult = v.object({
  calls: v.number(),
  running: v.number(),
  failed: v.number(),
  endStates: v.array(v.object({ endState: v.string(), runs: v.number() })),
  spend: stepSpendValidator,
  wallSeconds: v.number(),
  cpuSeconds: v.object({ own: v.number(), child: v.number() }),
  peakMemoryMb: v.number(),
  filesWritten: v.number(),
  agents: v.array(v.object({ agent: v.string(), runs: v.number() })),
  tasks: v.number(),
  perTask: v.object({ wallSeconds: spreadValidator, cpuSeconds: spreadValidator, tokens: spreadValidator }),
});

export const stepRunsArgs = v.object({ workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator });
export const stepRunsResult = v.object({
  page: v.array(
    v.object({
      task: v.string(),
      call: v.number(),
      ...recentRunResult.fields,
      startedAt: v.number(),
      agent: v.optional(v.string()),
      spend: stepSpendValidator,
      transcripts: v.array(taskFileValidator),
      skippedOthers: v.optional(v.array(skippedOtherValidator)),
    }),
  ),
  isDone: v.boolean(),
  continueCursor: v.string(),
});

export const tasksAtArgs = v.object({ workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator });
export const tasksAtResult = v.object({
  page: v.array(
    v.object({
      task: v.string(),
      fields: v.any(),
      startedBy: v.string(),
      enteredAt: v.number(),
      note: v.optional(v.string()),
      run: v.optional(v.object({ worker: v.optional(v.string()), startedAt: v.number(), call: v.number(), heartbeatAt: v.optional(v.number()) })),
    }),
  ),
  isDone: v.boolean(),
  continueCursor: v.string(),
});

const taskStepRun = v.object({
  step: v.string(),
  status: v.string(),
  worker: v.optional(v.string()),
  startedAt: v.number(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  call: v.number(),
  version: v.string(),
  spend: stepSpendValidator,
  used: stepUsedValidator,
  agent: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator),
  files: v.array(v.string()),
  note: v.optional(v.string()),
  transcripts: v.array(taskFileValidator),
  skippedOthers: v.optional(v.array(skippedOtherValidator)),
});

export const taskGetResult = v.union(
  v.null(),
  v.object({
    id: v.string(),
    createdAt: v.optional(v.number()),
    workflow: v.string(),
    fields: v.any(),
    files: v.array(taskFileValidator),
    endedAs: v.optional(v.string()),
    parent: v.optional(parentRefValidator),
    places: v.array(v.object({ startedBy: v.string(), place: v.string() })),
    stepRuns: v.array(taskStepRun),
  }),
);

export const workerRunOfResult = v.union(
  v.null(),
  v.object({
    workflow: v.string(),
    step: v.string(),
    task: v.string(),
    status: v.string(),
    modelChoice: v.optional(modelChoiceValidator),
  }),
);

export const workerTakeArgs = v.object({
  worker: v.string(),
  steps: v.array(
    v.object({
      workflow: v.string(),
      step: v.string(),
      drainOnly: v.optional(v.boolean()),
      modelChoice: v.optional(modelChoiceValidator),
    }),
  ),
  leaseMs: v.number(),
});

export const workerTakenTask = v.object({
  run: v.string(),
  workflow: v.string(),
  step: v.string(),
  task: v.object({
    id: v.string(),
    fields: v.any(),
    files: v.array(taskFileValidator),
    notes: v.array(taskNoteValidator),
  }),
  lastFingerprint: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator),
});

export const workerTakeResult = v.union(v.null(), workerTakenTask);
