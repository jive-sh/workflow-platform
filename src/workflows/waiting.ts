import type { GenericQueryCtx } from "convex/server";
import { type Infer, v } from "convex/values";
import { Array as Arr, Option } from "effect";
import type { InstalledWorkflow } from "./installed";
import type { WorkflowModel } from "./installation";

/** The steps a long-lived worker serves, as it names them to `take`. */
export const waitingArguments = { steps: v.array(v.object({ workflow: v.string(), step: v.string() })) };

/** One served step that could hand out a task now, with the flows at the head of its queues: no task's content. */
export const takeableStep = v.object({ workflow: v.string(), step: v.string(), heads: v.array(v.string()) });
export const takeableSteps = v.array(takeableStep);
export type TakeableStep = Infer<typeof takeableStep>;

/** What a workflow's component answers about one step (`worker.waiting`), as far as `couldHandOut` reads it. */
export interface StepState {
  readonly paused: boolean;
  readonly heads: ReadonlyArray<string>;
  readonly running: number;
  readonly limit: number;
}

/**
 * Whether a step could hand out a task now: its workflow isn't paused, a task waits at the head of one of its queues, and
 * its budget has room. What this can't see (a model account, the spending hold, the in-progress limit, a version) only
 * `take` decides, so a worker this answer sent to `take` that is given nothing asks again later. Pure.
 */
export const couldHandOut = (state: StepState): boolean => !state.paused && state.heads.length > 0 && state.running < state.limit;

/**
 * The steps of `steps` that could hand out a task now, in the order asked, each read through its workflow's component
 * (`worker.waiting`), whose reads are indexed and bounded. A step of a workflow not installed here, or not registered, is
 * left out: `take` gives nothing for it either. As a live query it changes only when one of those reads does.
 */
export const readTakeableSteps = async (
  ctx: Pick<GenericQueryCtx<WorkflowModel>, "runQuery">,
  list: ReadonlyArray<InstalledWorkflow>,
  steps: Infer<typeof waitingArguments.steps>,
): Promise<Array<TakeableStep>> => {
  const takeable: Array<TakeableStep> = [];
  for (const { workflow, step } of steps) {
    const maybeInstalled = Arr.findFirst(list, ({ definition }) => definition.name === workflow);
    if (Option.isNone(maybeInstalled)) continue;
    const maybeState = Option.fromNullOr(await ctx.runQuery(maybeInstalled.value.component.worker.waiting, { workflow, step }));
    if (Option.isSome(maybeState) && couldHandOut(maybeState.value)) takeable.push({ workflow, step, heads: maybeState.value.heads });
  }
  return takeable;
};
