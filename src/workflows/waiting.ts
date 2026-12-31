import type { GenericQueryCtx } from "convex/server";
import { type Infer, v } from "convex/values";
import { Array as Arr, Option } from "effect";
import { type Budgets, budgetOfStepKind, inputPlacesOf, type WorkflowGraph } from "../graph";
import { graphHashOf } from "../registration-summary";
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

/** A step as the wait reads it: the budget its runs count against, and the places of its queues. */
export interface WaitedStep {
  readonly budget: keyof Budgets;
  readonly places: ReadonlyArray<string>;
}

/** A step of `graph` as the wait reads it; none for a step the graph doesn't have or that runs no budget (a sub-workflow step). Pure. */
export const findWaitedStep = (graph: WorkflowGraph, step: string): Option.Option<WaitedStep> =>
  Option.flatMap(
    Arr.findFirst(graph.steps, (one) => one.id === step),
    ({ kind }) => {
      const budget = budgetOfStepKind(kind);
      return budget === "none" ? Option.none() : Option.some({ budget, places: inputPlacesOf(graph, step) });
    },
  );

/**
 * The steps of `steps` that could hand out a task now, in the order asked, each with the flows at the head of its queues.
 * Each workflow named is asked once, for all of its steps, through its component (`worker.takeableSteps`), with what its
 * installed graph says of them. The component reads its registration summary instead of its row while that is the graph
 * registered, and otherwise only what could change the answer. A step of a workflow not installed here, or not registered,
 * is left out: `take` gives nothing for it either. As a live query it changes only when one of those reads does.
 */
export const readTakeableSteps = async (
  ctx: Pick<GenericQueryCtx<WorkflowModel>, "runQuery">,
  list: ReadonlyArray<InstalledWorkflow>,
  steps: Infer<typeof waitingArguments.steps>,
): Promise<Array<TakeableStep>> => {
  const headsByWorkflow = new Map<string, ReadonlyMap<string, ReadonlyArray<string>>>();
  for (const workflow of Arr.dedupe(steps.map((one) => one.workflow))) {
    const maybeInstalled = Arr.findFirst(list, ({ definition }) => definition.name === workflow);
    if (Option.isNone(maybeInstalled)) continue;
    const named = steps.filter((one) => one.workflow === workflow).map(({ step }) => step);
    const { component, definition } = maybeInstalled.value;
    const installed = {
      graphHash: graphHashOf(definition.graph),
      steps: named.flatMap((step) =>
        Option.toArray(Option.map(findWaitedStep(definition.graph, step), ({ budget, places }) => ({ step, budget, places: [...places] }))),
      ),
    };
    const maybeTakeable = Option.fromNullOr(await ctx.runQuery(component.worker.takeableSteps, { workflow, steps: named, installed }));
    const takeable = Option.getOrElse(maybeTakeable, () => []);
    headsByWorkflow.set(workflow, new Map(takeable.map(({ step, heads }) => [step, heads])));
  }
  return steps.flatMap(({ workflow, step }) => {
    const maybeHeads = Option.flatMap(Option.fromUndefinedOr(headsByWorkflow.get(workflow)), (byStep) => Option.fromUndefinedOr(byStep.get(step)));
    return Option.match(maybeHeads, { onNone: () => [], onSome: (heads) => [{ workflow, step, heads: [...heads] }] });
  });
};
