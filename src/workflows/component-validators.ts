import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import {
  budgetsValidator,
  graphValidator,
  noteWriterValidator,
  outsideFailureValidator,
  parentRefValidator,
  placeRefValidator,
  reviewValidator,
  runAnswerValidator,
  skippedOtherValidator,
  stepMeasurementsValidator,
  stepReportedValidator,
  stepSpendValidator,
  stepUsedValidator,
  taskAtValidator,
  taskFileValidator,
  taskNoteValidator,
  withdrawalValidator,
  workflowPackageValidator,
  workforceHooksValidator,
} from "../graph";
import { affinityBranchValidator } from "../affinity-branch";
import { modelChoiceValidator } from "../model-selection";
import { registrationSummaryValidator } from "../registration-summary";
import { componentDeliverResourceEventResultValidator } from "../resource-events";

/** What host view, overview, resource-use, and model modules ask a workflow's component and are answered, as JSON. */

export const nullValue = v.null();

/** A workflow's registration without its graph (`workflows.registrationSummary`), or null for one not registered. */
export const maybeRegistrationSummary = v.union(v.null(), registrationSummaryValidator);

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
  /** The tasks an operator moved to each step that wait in its manual-entry queue (`manualPlaceOf`); absent while none do. */
  manual: v.optional(v.array(v.object({ step: v.string(), tasks: v.number() }))),
});

/**
 * What the organization's list shows of a workflow (`workflows.overview`), asked with the graph the app installs: its
 * version, the package it comes from and its `counts`; null for one not registered.
 */
export const workflowOverviewArgs = v.object({ workflow: v.string(), installed: graphValidator });
export const workflowOverviewResult = v.union(
  v.null(),
  v.object({ version: v.string(), package: v.optional(workflowPackageValidator), counts: workflowCountsResult }),
);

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
  usageIncompleteRuns: v.optional(v.number()),
  wallSeconds: v.number(),
  cpuSeconds: v.object({ own: v.number(), child: v.number(), childUnknownRuns: v.optional(v.number()) }),
  peakMemoryMb: v.number(),
  filesWritten: v.number(),
  agents: v.array(v.object({ agent: v.string(), runs: v.number() })),
  tasks: v.number(),
  perTask: v.object({ wallSeconds: spreadValidator, cpuSeconds: spreadValidator, tokens: spreadValidator }),
  countedSince: v.optional(v.number()),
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
      reported: v.optional(stepReportedValidator),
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
  reported: v.optional(stepReportedValidator),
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
    withdrawn: v.optional(withdrawalValidator),
    parent: v.optional(parentRefValidator),
    affinityBranch: v.optional(affinityBranchValidator),
    places: v.array(v.object({ startedBy: v.string(), place: v.string() })),
    stepRuns: v.array(taskStepRun),
    olderStepRunsLeftOut: v.optional(v.literal(true)),
  }),
);

/**
 * Where a task is now (the component's `tasks.status`), in one of four forms: withdrawn (to which end, when), ended at an
 * end state no line leaves (when its arrival flow got there, with the fields it ended with), in a step (since its arrival
 * flow entered it), or queued before a step.
 */
export const taskStatus = v.union(
  v.object({ state: v.literal("withdrawn"), endState: v.string(), at: v.number() }),
  v.object({ state: v.literal("ended"), endedAs: v.string(), at: v.number(), fields: v.any() }),
  v.object({ state: v.literal("inStep"), step: v.string(), since: v.number() }),
  v.object({ state: v.literal("queued"), step: v.string() }),
);
export const taskStatusResult = v.union(v.null(), ...taskStatus.members);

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
  affinityBranch: v.optional(affinityBranchValidator),
});

export const workerTakeResult = v.union(v.null(), workerTakenTask);

/** What `workflowFunctions` asks a workflow's component to register, change, give out and end, and is answered, as JSON. */

export const workflowRegisterArgs = v.object({
  graph: graphValidator,
  review: v.optional(reviewValidator),
  hooks: v.optional(workforceHooksValidator),
  package: v.optional(workflowPackageValidator),
  paused: v.optional(v.boolean()),
});

export const taskCreateArgs = v.object({
  workflow: v.string(),
  event: v.optional(v.string()),
  fields: v.any(),
  files: v.optional(v.array(taskFileValidator)),
  parent: v.optional(parentRefValidator),
  affinityBranch: v.optional(affinityBranchValidator),
});

export const taskFindArgs = v.object({ workflow: v.string(), where: v.optional(v.any()), at: v.optional(placeRefValidator), limit: v.number() });
export const taskFindResult = v.array(
  v.object({
    taskId: v.string(),
    fields: v.any(),
    files: v.array(taskFileValidator),
    notes: v.array(taskNoteValidator),
    at: taskAtValidator,
  }),
);

export const taskListArgs = v.object({ workflow: v.string(), paginationOpts: paginationOptsValidator });
export const taskListResult = v.object({
  page: v.array(v.object({ id: v.string(), createdAt: v.optional(v.number()), fields: v.any(), endedAs: v.optional(v.string()), at: taskAtValidator })),
  isDone: v.boolean(),
  continueCursor: v.string(),
});

export const taskNotesPageArgs = v.object({ workflow: v.string(), task: v.string(), paginationOpts: paginationOptsValidator });
export const taskNotesPageResult = v.union(v.null(), v.object({ page: v.array(taskNoteValidator), isDone: v.boolean(), continueCursor: v.string() }));

export const runTranscriptArgs = v.object({ workflow: v.string(), task: v.string(), step: v.string(), call: v.number(), transcript: v.number() });
export const runTranscriptResult = v.union(v.null(), v.object({ task: v.string(), file: taskFileValidator, run: v.string() }));

export const taskMoveArgs = v.object({ workflow: v.string(), task: v.string(), step: v.string() });
/** What a move answers (`Engine.moveTaskTo`). */
export const taskMoveResult = v.union(
  v.object({ status: v.literal("moved"), step: v.string() }),
  v.object({ status: v.literal("running"), step: v.string() }),
  v.object({ status: v.literal("notFound") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);

export const moveToFrontArgs = v.object({ workflow: v.string(), tasks: v.array(v.string()), note: v.string() });
export const moveToFrontResult = v.object({ moved: v.array(v.string()), notWaiting: v.array(v.string()) });

export const requeueArgs = v.object({ task: v.string(), event: v.string(), fields: v.optional(v.any()), note: v.string() });
export const setFieldsArgs = v.object({ task: v.string(), fields: v.any(), files: v.optional(v.array(taskFileValidator)) });

export const writeOtherArgs = v.object({
  task: v.string(),
  fields: v.optional(v.any()),
  files: v.optional(v.array(taskFileValidator)),
  note: v.string(),
  by: noteWriterValidator,
  requeue: v.optional(v.object({ event: v.string() })),
});
/** Why a write to another task was skipped, or null for one that was made. */
export const writeOtherResult = v.union(v.null(), v.string());

/** A running run's claim of a key for its task (`tasks.claimKey`): the task, and the end states a holder's claim is taken over from. */
export const keyClaimArgs = v.object({ workflow: v.string(), task: v.string(), key: v.string(), takeOverFrom: v.array(v.string()) });
/** The asking task holds the key, or another does and is there (`KeyClaim`). */
export const keyClaimResult = v.union(
  v.object({ kind: v.literal("held") }),
  v.object({ kind: v.literal("heldByOther"), taskId: v.string(), at: taskAtValidator }),
);

export const subWorkflowTaskOfArgs = v.object({ flow: v.string(), entryIndex: v.number() });
export const subWorkflowTaskOfResult = v.union(v.null(), v.object({ task: v.optional(v.string()) }));
export const unendedFirstSubWorkflowTaskOfNewestFlowArgs = v.object({ workflow: v.string(), step: v.string(), startedBy: v.string() });
export const waitsToBeTakenArgs = v.object({ task: v.string() });
export const recordSubWorkflowTaskArgs = v.object({ flow: v.string(), entryIndex: v.number(), task: v.string() });
export const subWorkflowTaskEndedArgs = v.object({
  flow: v.string(),
  entryIndex: v.number(),
  endState: v.string(),
  fields: v.any(),
  task: v.string(),
  workflow: v.string(),
});
export const sweepSubWorkflowStepsArgs = v.object({ workflow: v.string(), olderThanMs: v.number(), upTo: v.number() });
export const sweepSubWorkflowStepsResult = v.object({ restarted: v.number(), continued: v.number() });

const timerTurn = { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) };
export const timerTurnArgs = v.object(timerTurn);
export const refuseTimerTurnArgs = v.object({ ...timerTurn, reason: v.string() });
export const deliverResourceEventArgs = v.object({
  workflow: v.string(),
  event: v.string(),
  eventId: v.string(),
  fields: v.any(),
  files: v.optional(v.array(taskFileValidator)),
  occurredAt: v.optional(v.number()),
  affinityBranch: v.optional(affinityBranchValidator),
});
export const deliverResourceEventResult = componentDeliverResourceEventResultValidator;

export const workerCompleteArgs = v.object({
  run: v.string(),
  workflow: v.string(),
  endState: v.string(),
  fields: v.optional(v.any()),
  files: v.optional(v.array(taskFileValidator)),
  measurements: v.optional(stepMeasurementsValidator),
  note: v.optional(v.string()),
  listed: v.optional(v.array(v.any())),
  skippedOthers: v.optional(v.array(skippedOtherValidator)),
});
export const workerFailArgs = v.object({
  run: v.string(),
  error: v.string(),
  measurements: v.optional(stepMeasurementsValidator),
  outside: v.optional(outsideFailureValidator),
});
export const workerHeartbeatArgs = v.object({ run: v.string(), leaseMs: v.number() });
/** What the component's `complete` and `heartbeat` answer: null, or the end state the run's task was withdrawn to. */
export const workerRunAnswer = runAnswerValidator;
export const oldestTakeableArgs = v.object({ steps: v.array(v.object({ workflow: v.string(), step: v.string(), drainOnly: v.optional(v.boolean()) })) });
/** When the oldest task the steps may take entered its queue, or null for none. */
export const oldestTakeableResult = v.union(v.null(), v.number());
/**
 * Steps of one workflow a signed-in person's machine watches (`worker.takeableSteps`), and what the app's installed graph
 * says of them: its hash, and each step's budget and the places of its queues, leaving out a step it lacks or that runs no
 * budget. The component goes by `installed` only while the graph registered has that hash, and otherwise by its row.
 */
export const takeableStepsArgs = v.object({
  workflow: v.string(),
  steps: v.array(v.string()),
  installed: v.optional(
    v.object({
      graphHash: v.string(),
      steps: v.array(v.object({ step: v.string(), budget: v.union(v.literal("agents"), v.literal("cpu")), places: v.array(v.string()) })),
    }),
  ),
});
/** Those of them that could hand out a task now, each with the flows at the head of its queues; null for a workflow not registered. */
export const takeableStepsResult = v.union(v.null(), v.array(v.object({ step: v.string(), heads: v.array(v.string()) })));

/** Pagination cursor for bounded engine-to-pool admission batches (`worker.admissiblePoolTasks`). */
export const poolAdmissionCursorValidator = v.object({
  enteredAt: v.number(),
  creationTime: v.number(),
  flowId: v.string(),
  sameEnteredAtSkip: v.number(),
});

/** Budget and arrival slots already admitted by earlier batches in the same pool-admission wakeup. */
export const poolAdmissionAdmittedValidator = v.object({
  agents: v.number(),
  cpu: v.number(),
  arrivals: v.number(),
});

/** Arguments for `worker.admissiblePoolTasks`, selecting bounded runnable tasks for bound steps under engine gates. */
export const admissiblePoolTasksArgs = v.object({
  workflow: v.string(),
  steps: v.array(v.string()),
  limit: v.number(),
  after: v.optional(poolAdmissionCursorValidator),
  admittedSoFar: v.optional(poolAdmissionAdmittedValidator),
});

/** One runnable task the engine permits admitting into the first-party worker pool. */
export const admissiblePoolTaskValidator = v.object({
  workflow: v.string(),
  step: v.string(),
  taskId: v.string(),
  flowId: v.string(),
  enteredAt: v.number(),
  creationTime: v.number(),
  budget: v.union(v.literal("agents"), v.literal("cpu")),
  isArrival: v.boolean(),
  dedupKey: v.string(),
  affinityKey: v.optional(v.string()),
});

export const admissiblePoolTasksResult = v.object({
  tasks: v.array(admissiblePoolTaskValidator),
  more: v.boolean(),
});

export const pruneNowArgs = v.object({ workflow: v.string(), now: v.optional(v.number()) });
export const pruneNowResult = v.object({ runs: v.number(), turnTasks: v.number() });
/**
 * What `retention.takeReleasedFiles` answers: the released transcripts the organization may delete, each with the
 * workflow, task and id of its deleted run (none for a file 8.6.0 queued) and whether its task is gone with all its runs,
 * and whether more are queued.
 */
export const takeReleasedFilesResult = v.object({
  files: v.array(v.object({ workflow: v.string(), task: v.string(), ref: v.string(), run: v.optional(v.string()), taskGone: v.boolean() })),
  more: v.boolean(),
});
