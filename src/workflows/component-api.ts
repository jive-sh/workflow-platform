import type { FunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import type { ActivityRuntime } from "../activity";
import type { budgetsValidator } from "../graph";
import type * as Wire from "./component-validators";

type NullValue = Infer<typeof Wire.nullValue>;

/**
 * The workflow-platform component API surface used by host view, overview, resource-use, and model-selection modules.
 * Kept inside `src/` so the published library builds cleanly with `rootDir: "src"`, and verified structurally against
 * the generated component API in tests.
 */
export interface WorkflowComponentApi {
  readonly workflows: {
    readonly get: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof Wire.workflowGetResult>>;
    readonly counts: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof Wire.workflowCountsResult>>;
    readonly setPaused: FunctionReference<"mutation", "internal", { workflow: string; paused: boolean }, NullValue>;
    readonly setRunLimit: FunctionReference<"mutation", "internal", Infer<typeof Wire.setRunLimitArgs>, NullValue>;
    readonly setBudgets: FunctionReference<"mutation", "internal", { workflow: string; budgets: Infer<typeof budgetsValidator> }, NullValue>;
  };
  readonly steps: {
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
  };
  readonly worker: {
    readonly runOf: FunctionReference<"query", "internal", { run: string }, Infer<typeof Wire.workerRunOfResult>>;
    readonly take: FunctionReference<"mutation", "internal", Infer<typeof Wire.workerTakeArgs>, Infer<typeof Wire.workerTakeResult>>;
  };
}
