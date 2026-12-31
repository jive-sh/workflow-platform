import type { GenericDataModel, GenericQueryCtx } from "convex/server";
import { Option } from "effect";
import { findEntryStep } from "../graph";
import type { InstalledWorkflow } from "./installed";

type ComponentReads = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;

/**
 * Why a timer's turn would make no progress, when its first step is a sub-workflow step: the newest task that timer
 * started there still has its first sub-workflow task to be taken, so the turn's own tasks would only wait behind it,
 * repeating its work. Tasks are taken in the order they were made, so the turn starts again once that task is taken,
 * which is never before every earlier turn's tasks have been. Only the workforce sees both workflows' components: the
 * parent's says which task that is (`unendedFirstSubWorkflowTaskOfNewestFlow`), and the sub-workflow's whether a step
 * has taken it (`waitsToBeTaken`). At most four reads, none of them more than one row.
 */
export const whyEarlierTurnWaitsInSubWorkflowStep = async (
  ctx: ComponentReads,
  input: {
    readonly installed: (name: string) => InstalledWorkflow;
    readonly workflow: string;
    readonly event: string;
  },
): Promise<Option.Option<string>> => {
  const { definition, component } = input.installed(input.workflow);
  const maybeStep = findEntryStep(definition.graph, input.event);
  if (Option.isNone(maybeStep)) return Option.none();
  const step = maybeStep.value;
  const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
  if (Option.isNone(maybeSubWorkflow)) return Option.none();
  const subWorkflow = maybeSubWorkflow.value.name;
  const maybeFirst = Option.fromNullishOr(
    await ctx.runQuery(component.tasks.unendedFirstSubWorkflowTaskOfNewestFlow, { workflow: input.workflow, step: step.id, startedBy: input.event }),
  );
  if (Option.isNone(maybeFirst)) return Option.none();
  const maybeTask = Option.fromUndefinedOr(maybeFirst.value.task);
  const waits = Option.isNone(maybeTask) || (await ctx.runQuery(input.installed(subWorkflow).component.tasks.waitsToBeTaken, { task: maybeTask.value }));
  return waits ? Option.some(`an earlier turn still waits in ${step.id} for ${subWorkflow} to take its tasks`) : Option.none();
};
