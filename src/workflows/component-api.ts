import type { FunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import type { ActivityFinished, ActivityNow, ActivityRuntime } from "../activity";
import type { budgetsValidator } from "../graph";
import type * as ComputeWire from "../compute/component-validators";
import type * as PoolWire from "../worker-pool/validators";
import type * as Wire from "./component-validators";

type NullValue = Infer<typeof Wire.nullValue>;

/**
 * The workflow-platform component API surface used by host view, overview, resource-use, model-selection and workflow
 * function modules. Kept inside `src/` so the published library builds cleanly with `rootDir: "src"`, and verified
 * structurally against the generated component API in tests.
 */
export interface WorkflowComponentApi {
  readonly workflows: {
    readonly get: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof Wire.workflowGetResult>>;
    readonly counts: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof Wire.workflowCountsResult>>;
    readonly registrationSummary: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof Wire.maybeRegistrationSummary>>;
    readonly overview: FunctionReference<"query", "internal", Infer<typeof Wire.workflowOverviewArgs>, Infer<typeof Wire.workflowOverviewResult>>;
    readonly register: FunctionReference<"mutation", "internal", Infer<typeof Wire.workflowRegisterArgs>, NullValue>;
    readonly remove: FunctionReference<"mutation", "internal", { workflow: string }, NullValue>;
    readonly setPaused: FunctionReference<"mutation", "internal", { workflow: string; paused: boolean }, NullValue>;
    readonly setRunLimit: FunctionReference<"mutation", "internal", Infer<typeof Wire.setRunLimitArgs>, NullValue>;
    readonly setBudgets: FunctionReference<"mutation", "internal", { workflow: string; budgets: Infer<typeof budgetsValidator> }, NullValue>;
  };
  readonly steps: {
    readonly activityNow: FunctionReference<"query", "internal", { workflow: string }, ActivityNow>;
    readonly activityFinished: FunctionReference<"query", "internal", { workflow: string; asOf: number }, ActivityFinished>;
    readonly activityRuntime: FunctionReference<"query", "internal", { workflow: string; asOf: number }, ActivityRuntime>;
    readonly recentRuns: FunctionReference<"query", "internal", { workflow: string; step: string; limit: number }, Array<Infer<typeof Wire.recentRunResult>>>;
    readonly stepStats: FunctionReference<"query", "internal", Infer<typeof Wire.stepStatsArgs>, Infer<typeof Wire.stepStatsResult>>;
    readonly stepRuns: FunctionReference<"query", "internal", Infer<typeof Wire.stepRunsArgs>, Infer<typeof Wire.stepRunsResult>>;
  };
  readonly places: {
    readonly tasksAt: FunctionReference<"query", "internal", Infer<typeof Wire.tasksAtArgs>, Infer<typeof Wire.tasksAtResult>>;
  };
  readonly tasks: {
    readonly get: FunctionReference<"query", "internal", { task: string }, Infer<typeof Wire.taskGetResult>>;
    readonly status: FunctionReference<"query", "internal", { task: string }, Infer<typeof Wire.taskStatusResult>>;
    readonly create: FunctionReference<"mutation", "internal", Infer<typeof Wire.taskCreateArgs>, string>;
    readonly find: FunctionReference<"query", "internal", Infer<typeof Wire.taskFindArgs>, Infer<typeof Wire.taskFindResult>>;
    readonly list: FunctionReference<"query", "internal", Infer<typeof Wire.taskListArgs>, Infer<typeof Wire.taskListResult>>;
    readonly notesPage: FunctionReference<"query", "internal", Infer<typeof Wire.taskNotesPageArgs>, Infer<typeof Wire.taskNotesPageResult>>;
    readonly runTranscript: FunctionReference<"query", "internal", Infer<typeof Wire.runTranscriptArgs>, Infer<typeof Wire.runTranscriptResult>>;
    readonly moveTo: FunctionReference<"mutation", "internal", Infer<typeof Wire.taskMoveArgs>, Infer<typeof Wire.taskMoveResult>>;
    readonly moveToFront: FunctionReference<"mutation", "internal", Infer<typeof Wire.moveToFrontArgs>, Infer<typeof Wire.moveToFrontResult>>;
    readonly requeue: FunctionReference<"mutation", "internal", Infer<typeof Wire.requeueArgs>, NullValue>;
    readonly setFields: FunctionReference<"mutation", "internal", Infer<typeof Wire.setFieldsArgs>, NullValue>;
    readonly writeOther: FunctionReference<"mutation", "internal", Infer<typeof Wire.writeOtherArgs>, Infer<typeof Wire.writeOtherResult>>;
    readonly claimKey: FunctionReference<"mutation", "internal", Infer<typeof Wire.keyClaimArgs>, Infer<typeof Wire.keyClaimResult>>;
    readonly subWorkflowTaskOf: FunctionReference<"query", "internal", Infer<typeof Wire.subWorkflowTaskOfArgs>, Infer<typeof Wire.subWorkflowTaskOfResult>>;
    readonly unendedFirstSubWorkflowTaskOfNewestFlow: FunctionReference<
      "query",
      "internal",
      Infer<typeof Wire.unendedFirstSubWorkflowTaskOfNewestFlowArgs>,
      Infer<typeof Wire.subWorkflowTaskOfResult>
    >;
    readonly waitsToBeTaken: FunctionReference<"query", "internal", Infer<typeof Wire.waitsToBeTakenArgs>, boolean>;
    readonly recordSubWorkflowTask: FunctionReference<"mutation", "internal", Infer<typeof Wire.recordSubWorkflowTaskArgs>, NullValue>;
    readonly subWorkflowTaskEnded: FunctionReference<"mutation", "internal", Infer<typeof Wire.subWorkflowTaskEndedArgs>, NullValue>;
    readonly sweepSubWorkflowSteps: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof Wire.sweepSubWorkflowStepsArgs>,
      Infer<typeof Wire.sweepSubWorkflowStepsResult>
    >;
  };
  readonly events: {
    readonly startTimerTurn: FunctionReference<"mutation", "internal", Infer<typeof Wire.timerTurnArgs>, NullValue>;
    readonly refuseTimerTurn: FunctionReference<"mutation", "internal", Infer<typeof Wire.refuseTimerTurnArgs>, NullValue>;
    readonly deliverResourceEvent: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof Wire.deliverResourceEventArgs>,
      Infer<typeof Wire.deliverResourceEventResult>
    >;
  };
  readonly worker: {
    readonly admissiblePoolTasks: FunctionReference<
      "query",
      "internal",
      Infer<typeof Wire.admissiblePoolTasksArgs>,
      Infer<typeof Wire.admissiblePoolTasksResult>
    >;
    readonly runOf: FunctionReference<"query", "internal", { run: string }, Infer<typeof Wire.workerRunOfResult>>;
    readonly take: FunctionReference<"mutation", "internal", Infer<typeof Wire.workerTakeArgs>, Infer<typeof Wire.workerTakeResult>>;
    readonly oldestTakeable: FunctionReference<"mutation", "internal", Infer<typeof Wire.oldestTakeableArgs>, Infer<typeof Wire.oldestTakeableResult>>;
    readonly complete: FunctionReference<"mutation", "internal", Infer<typeof Wire.workerCompleteArgs>, Infer<typeof Wire.workerRunAnswer>>;
    readonly fail: FunctionReference<"mutation", "internal", Infer<typeof Wire.workerFailArgs>, NullValue>;
    readonly heartbeat: FunctionReference<"mutation", "internal", Infer<typeof Wire.workerHeartbeatArgs>, Infer<typeof Wire.workerRunAnswer>>;
    readonly waiting: FunctionReference<"query", "internal", Infer<typeof ComputeWire.waitingFor>, Infer<typeof ComputeWire.waitingAnswer>>;
    readonly takeableSteps: FunctionReference<"query", "internal", Infer<typeof Wire.takeableStepsArgs>, Infer<typeof Wire.takeableStepsResult>>;
  };
  readonly workerPool: {
    readonly register: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolRegisterArgs>,
      Infer<typeof PoolWire.workerPoolRegisterResult>
    >;
    readonly heartbeat: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolHeartbeatArgs>,
      Infer<typeof PoolWire.workerPoolHeartbeatResult>
    >;
    readonly drain: FunctionReference<"mutation", "internal", Infer<typeof PoolWire.workerPoolDrainArgs>, Infer<typeof PoolWire.workerPoolDrainResult>>;
    readonly unregister: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolUnregisterArgs>,
      Infer<typeof PoolWire.workerPoolUnregisterResult>
    >;
    readonly assignedTasks: FunctionReference<
      "query",
      "internal",
      Infer<typeof PoolWire.workerPoolAssignedTasksArgs>,
      Infer<typeof PoolWire.workerPoolAssignedTasksResult>
    >;
    readonly enqueueTask: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolEnqueueTaskArgs>,
      Infer<typeof PoolWire.workerPoolEnqueueTaskResult>
    >;
    readonly claimTask: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolClaimTaskArgs>,
      Infer<typeof PoolWire.workerPoolClaimTaskResult>
    >;
    readonly completeTask: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolCompleteTaskArgs>,
      Infer<typeof PoolWire.workerPoolCompleteTaskResult>
    >;
    readonly failTask: FunctionReference<
      "mutation",
      "internal",
      Infer<typeof PoolWire.workerPoolFailTaskArgs>,
      Infer<typeof PoolWire.workerPoolFailTaskResult>
    >;
    readonly getWorker: FunctionReference<
      "query",
      "internal",
      Infer<typeof PoolWire.workerPoolGetWorkerArgs>,
      Infer<typeof PoolWire.workerPoolGetWorkerResult>
    >;
  };
  readonly retention: {
    readonly pruneNow: FunctionReference<"action", "internal", Infer<typeof Wire.pruneNowArgs>, Infer<typeof Wire.pruneNowResult>>;
    readonly takeReleasedFiles: FunctionReference<"mutation", "internal", Record<string, never>, Infer<typeof Wire.takeReleasedFilesResult>>;
  };
}
