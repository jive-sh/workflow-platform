import type { GenericMutationCtx } from "convex/server";
import { v, type Infer, type ObjectType } from "convex/values";
import { Array as Arr, Option } from "effect";
import { optionalField } from "../optional-field";
import type { BoundRunnerGroup } from "../runner-groups";
import type { WorkerFunctionReference } from "../worker-access/settings";
import { workflowsPaused } from "./admission";
import { poolAdmissionAdmittedValidator, poolAdmissionCursorValidator } from "./component-validators";
import type { Installation, WorkflowModel } from "./installation";
import { readSpendingLimit } from "./spending-limit";

/** Maximum tasks admitted to `workerPool:enqueueTask` per host admission mutation transaction. */
export const POOL_ADMISSION_BATCH = 16;

/** Upper bound on chained batches scheduled by one admission wakeup (at most `16 * 16 = 256` tasks per wakeup). */
export const MAX_POOL_ADMISSION_BATCHES = 16;

/** Bound step target within a workflow mapped to its declared runner group. */
export interface BoundStepRunnerGroup {
  readonly step: string;
  readonly runnerGroup: string;
}

/** Indexed `(workflow, step) -> runnerGroup` lookup built from organization `runnerGroupBindings`. */
export interface RunnerGroupLookup {
  readonly hasWorkflow: (workflow: string) => boolean;
  readonly workflows: () => ReadonlyArray<string>;
  readonly stepsOf: (workflow: string) => ReadonlyArray<BoundStepRunnerGroup>;
  readonly findRunnerGroup: (workflow: string, step: string) => Option.Option<string>;
}

/**
 * Builds an indexed `(workflow, step) -> runnerGroup` lookup from verified `BoundRunnerGroup` declarations.
 * Rejects conflicting bindings that assign the same `(workflow, step)` to two different runner groups.
 */
export const runnerGroupLookupOf = (bindings: ReadonlyArray<BoundRunnerGroup>): RunnerGroupLookup => {
  const byWorkflow = new Map<string, Map<string, string>>();
  for (const binding of bindings) {
    const maybeSteps = Option.fromUndefinedOr(byWorkflow.get(binding.workflow));
    const steps = Option.getOrElse(maybeSteps, () => {
      const created = new Map<string, string>();
      byWorkflow.set(binding.workflow, created);
      return created;
    });
    const maybeExisting = Option.fromUndefinedOr(steps.get(binding.step));
    if (Option.isSome(maybeExisting) && maybeExisting.value !== binding.runnerGroup) {
      throw new Error(`Conflicting runner group bindings for ${binding.workflow}.${binding.step}: "${maybeExisting.value}" vs "${binding.runnerGroup}"`);
    }
    steps.set(binding.step, binding.runnerGroup);
  }
  return {
    hasWorkflow: (workflow) => byWorkflow.has(workflow),
    workflows: () => [...byWorkflow.keys()],
    stepsOf: (workflow) =>
      Option.match(Option.fromUndefinedOr(byWorkflow.get(workflow)), {
        onNone: () => [],
        onSome: (steps) => [...steps.entries()].map(([step, runnerGroup]) => ({ step, runnerGroup })),
      }),
    findRunnerGroup: (workflow, step) => Option.flatMap(Option.fromUndefinedOr(byWorkflow.get(workflow)), (steps) => Option.fromUndefinedOr(steps.get(step))),
  };
};

export const admitPoolWorkArgs = {
  workflow: v.string(),
  after: v.optional(poolAdmissionCursorValidator),
  admittedSoFar: v.optional(poolAdmissionAdmittedValidator),
  batch: v.optional(v.number()),
};

export const admitPoolWorkResult = v.object({
  admitted: v.number(),
  more: v.boolean(),
});

export type AdmitPoolWorkArgs = ObjectType<typeof admitPoolWorkArgs>;

export type AdmitPoolWorkResult = Infer<typeof admitPoolWorkResult>;

/**
 * Admits one bounded batch of currently runnable tasks for `workflow`'s runner-group-bound steps into
 * `workerPool:enqueueTask`, strictly enforcing organization pause, resource bindings, spending holds (blocking
 * `"agent"` steps while permitting `"code"` steps), workflow budgets, `inProgress` run limits, and retry `notBefore`
 * delays before any pool task is created.
 */
export const admitWorkflowPoolTasks = async (
  ctx: GenericMutationCtx<WorkflowModel>,
  input: {
    readonly installation: Installation;
    readonly runnerGroups: RunnerGroupLookup;
    readonly maybeWorkerPoolEnqueue: Option.Option<WorkerFunctionReference<"mutation">>;
    readonly admitPoolWorkRef: WorkerFunctionReference<"mutation">;
    readonly args: AdmitPoolWorkArgs;
  },
): Promise<AdmitPoolWorkResult> => {
  const { installation, runnerGroups, maybeWorkerPoolEnqueue, admitPoolWorkRef, args } = input;
  if (Option.isNone(maybeWorkerPoolEnqueue)) return { admitted: 0, more: false };
  const workerPoolEnqueue = maybeWorkerPoolEnqueue.value;
  if (!runnerGroups.hasWorkflow(args.workflow)) return { admitted: 0, more: false };

  const maybeInstalled = installation.declarations.findInstalled(args.workflow);
  if (Option.isNone(maybeInstalled)) return { admitted: 0, more: false };
  const { component, definition } = maybeInstalled.value;

  if (await workflowsPaused(ctx)) return { admitted: 0, more: false };
  if (Option.isSome(await installation.resources.findUnboundReason(ctx, args.workflow))) return { admitted: 0, more: false };

  const boundSteps = runnerGroups.stepsOf(args.workflow).flatMap((binding) => {
    const maybeStep = installation.declarations.findStep(args.workflow, binding.step);
    return Option.isSome(maybeStep) && maybeStep.value.kind !== "workflow"
      ? [{ step: binding.step, runnerGroup: binding.runnerGroup, kind: maybeStep.value.kind }]
      : [];
  });
  if (boundSteps.length === 0) return { admitted: 0, more: false };

  const hasBoundAgentStep = boundSteps.some((step) => step.kind === "agent");
  const isSpendingHeld = hasBoundAgentStep && (await readSpendingLimit(ctx)).holds;
  const eligibleSteps = isSpendingHeld ? boundSteps.filter((step) => step.kind !== "agent") : boundSteps;
  if (eligibleSteps.length === 0) return { admitted: 0, more: false };

  const maybeAfter = Option.fromUndefinedOr(args.after);
  const previousAdmitted = Option.getOrElse(Option.fromUndefinedOr(args.admittedSoFar), () => ({ agents: 0, cpu: 0, arrivals: 0 }));
  const batch = Option.getOrElse(Option.fromUndefinedOr(args.batch), () => 0);

  const admissible = await ctx.runQuery(component.worker.admissiblePoolTasks, {
    workflow: definition.name,
    steps: eligibleSteps.map(({ step }) => step),
    limit: POOL_ADMISSION_BATCH,
    ...optionalField("after", maybeAfter),
    ...(Option.isSome(Option.fromUndefinedOr(args.admittedSoFar)) ? { admittedSoFar: previousAdmitted } : {}),
  });

  if (admissible.tasks.length === 0) return { admitted: 0, more: false };

  let admittedAgents = previousAdmitted.agents;
  let admittedCpu = previousAdmitted.cpu;
  let admittedArrivals = previousAdmitted.arrivals;
  let admittedCount = 0;

  for (const candidate of admissible.tasks) {
    const maybeRunnerGroup = runnerGroups.findRunnerGroup(candidate.workflow, candidate.step);
    if (Option.isNone(maybeRunnerGroup)) continue;
    await ctx.runMutation(workerPoolEnqueue, {
      runnerGroup: maybeRunnerGroup.value,
      workflow: candidate.workflow,
      step: candidate.step,
      taskId: candidate.taskId,
      dedupKey: candidate.dedupKey,
      ...optionalField("affinityKey", Option.fromUndefinedOr(candidate.affinityKey)),
    });
    admittedCount += 1;
    if (candidate.budget === "agents") admittedAgents += 1;
    else admittedCpu += 1;
    if (candidate.isArrival) admittedArrivals += 1;
  }

  const maybeLast = Arr.last(admissible.tasks);
  const hasMore = admissible.more && Option.isSome(maybeLast) && batch + 1 < MAX_POOL_ADMISSION_BATCHES;
  if (hasMore && Option.isSome(maybeLast)) {
    const last = maybeLast.value;
    const countAtLastEnteredAt = admissible.tasks.filter((task) => task.enteredAt === last.enteredAt).length;
    const sameEnteredAtSkip = Option.match(maybeAfter, {
      onNone: () => countAtLastEnteredAt,
      onSome: (prev) => (prev.enteredAt === last.enteredAt ? prev.sameEnteredAtSkip + countAtLastEnteredAt : countAtLastEnteredAt),
    });
    await ctx.scheduler.runAfter(0, admitPoolWorkRef, {
      workflow: definition.name,
      after: {
        enteredAt: last.enteredAt,
        creationTime: last.creationTime,
        flowId: last.flowId,
        sameEnteredAtSkip,
      },
      admittedSoFar: { agents: admittedAgents, cpu: admittedCpu, arrivals: admittedArrivals },
      batch: batch + 1,
    });
  }

  return { admitted: admittedCount, more: hasMore };
};
