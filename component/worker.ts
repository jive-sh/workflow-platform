import { type Infer, type ObjectType, v } from "convex/values";
import { Array as Arr, Option, Predicate, Schema } from "effect";
import { affinityBranchValidator, formatAffinityKey, resolveAffinityBranch } from "../src/affinity-branch";
import { modelChoiceValidator } from "../src/model-selection";
import { isTrue, optionalField } from "../src/optional-field";
import {
  budgetOfStepKind,
  type Budgets,
  type GraphStep,
  inputPlacesOf,
  outsideFailureValidator,
  runAnswerValidator,
  skippedOtherValidator,
  stepMeasurementsValidator,
  taskFileValidator,
  taskNoteValidator,
} from "../src/graph";
import { machineWorkFor, takenBy, waitingAnswer, waitingFor } from "../src/compute/component-validators";
import { admissiblePoolTasksArgs, admissiblePoolTasksResult, takeableStepsArgs, takeableStepsResult } from "../src/workflows/component-validators";
import { couldHandOut, findWaitedStep, type WaitedStep } from "../src/workflows/waiting";
import { everyRow } from "../src/rows";
import { admissionPlaces, inProgressTasks, runLimitsOf } from "./admission";
import { readWorkflowPlaceTotals } from "./placeCounts";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type DatabaseReader, internalMutation, mutation, query } from "./_generated/server";
import * as Engine from "./engine";
import { runEngine } from "./runEngine";
import { findRegistrationSummary, findWorkflow, flowsInManualQueues, type FlowRow, type WorkflowRow } from "./store";

const offeredStep = { workflow: v.string(), step: v.string(), drainOnly: v.optional(v.boolean()) };
const offeredStepOf = (offered: ObjectType<typeof offeredStep>) => ({
  workflow: offered.workflow,
  step: offered.step,
  drainOnly: isTrue(Option.fromUndefinedOr(offered.drainOnly)),
});

/** Takes the task that has waited longest in front of any of the given steps whose workflow budget has room, or null. */
export const take = mutation({
  args: {
    worker: v.string(),
    steps: v.array(v.object({ ...offeredStep, modelChoice: v.optional(modelChoiceValidator) })),
    leaseMs: v.number(),
  },
  returns: v.union(
    v.null(),
    v.object({
      run: v.id("stepRuns"),
      workflow: v.string(),
      step: v.string(),
      task: v.object({ id: v.id("tasks"), fields: v.any(), files: v.array(taskFileValidator), notes: v.array(taskNoteValidator) }),
      lastFingerprint: v.optional(v.string()),
      modelChoice: v.optional(modelChoiceValidator),
      affinityBranch: v.optional(affinityBranchValidator),
    }),
  ),
  handler: async (ctx, args) => {
    const steps = args.steps.map((step) => ({ ...offeredStepOf(step), maybeModelChoice: Option.fromUndefinedOr(step.modelChoice) }));
    const maybeTaken = await runEngine(ctx, Engine.take({ worker: args.worker, steps, leaseMs: args.leaseMs }));
    if (Option.isNone(maybeTaken)) return;
    const { maybeModelChoice, maybeLastFingerprint, maybeAffinityBranch, ...taken } = maybeTaken.value;
    return {
      ...taken,
      ...optionalField("modelChoice", maybeModelChoice),
      ...optionalField("lastFingerprint", maybeLastFingerprint),
      ...optionalField("affinityBranch", maybeAffinityBranch),
    };
  },
});

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};
/** What `complete` and `heartbeat` answer: null, or the end state the run's task was withdrawn to (`runAnswerValidator`). */
const runAnswerOf = (maybeWithdrawnTo: Option.Option<string>) =>
  Option.match(maybeWithdrawnTo, { onNone: answerNull, onSome: (endState) => ({ withdrawn: { endState } }) });

/**
 * Reports a step's end state, with the task's new fields and files when the step changed them. Answers the withdrawal of
 * a task withdrawn while the step ran (`Engine.complete`).
 */
export const complete = mutation({
  args: {
    run: v.id("stepRuns"),
    workflow: v.string(),
    endState: v.string(),
    fields: v.optional(v.any()),
    files: v.optional(v.array(taskFileValidator)),
    measurements: v.optional(stepMeasurementsValidator),
    note: v.optional(v.string()),
    /** From a step that syncs a declared item list: every item on it, as encoded task fields. */
    listed: v.optional(v.array(v.any())),
    /** Writes to other tasks the workforce could not apply, each with why. */
    skippedOthers: v.optional(v.array(skippedOtherValidator)),
  },
  returns: runAnswerValidator,
  handler: async (ctx, args) => {
    const maybeWithdrawnTo = await runEngine(
      ctx,
      Engine.complete({
        run: args.run,
        workflow: args.workflow,
        endState: args.endState,
        maybeFields: Option.fromNullishOr(args.fields),
        maybeFiles: Option.fromUndefinedOr(args.files),
        maybeMeasurements: Option.fromUndefinedOr(args.measurements),
        maybeNote: Option.fromUndefinedOr(args.note),
        maybeListed: Option.fromUndefinedOr(args.listed),
        skippedOthers: Option.getOrElse(Option.fromUndefinedOr(args.skippedOthers), () => []),
      }),
    );
    return runAnswerOf(maybeWithdrawnTo);
  },
});

/** Reports a failed run; `outside` when an outside service failed it, so it is no try (`Engine.fail`). */
export const fail = mutation({
  args: { run: v.id("stepRuns"), error: v.string(), measurements: v.optional(stepMeasurementsValidator), outside: v.optional(outsideFailureValidator) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(
      ctx,
      Engine.fail({
        run: args.run,
        error: args.error,
        maybeMeasurements: Option.fromUndefinedOr(args.measurements),
        maybeOutside: Option.fromUndefinedOr(args.outside),
      }),
    );
  },
});

/** Extends a run's lease; answers the withdrawal of a task withdrawn while the step runs (`Engine.heartbeat`). */
export const heartbeat = mutation({
  args: { run: v.id("stepRuns"), leaseMs: v.number() },
  returns: runAnswerValidator,
  handler: async (ctx, args) => runAnswerOf(await runEngine(ctx, Engine.heartbeat(args))),
});

/** Managed workers also need retry promotion when no machine launcher is installed. */
export const releaseRetries = internalMutation({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, { workflow }): Promise<void> => {
    if (await runEngine(ctx, Engine.releaseRetries(workflow))) {
      await ctx.scheduler.runAfter(0, internal.worker.releaseRetries, { workflow });
    } else {
      await ctx.scheduler.runAfter(0, internal.workflows.advance, { workflow });
    }
  },
});

export const expireLease = internalMutation({
  args: { run: v.id("stepRuns") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.expireLease(args));
  },
});

/** When the task `take` would give entered its queue, or null; read inside the workforce's `take` transaction. */
export const oldestTakeable = mutation({
  args: { steps: v.array(v.object(offeredStep)) },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, args) => {
    const maybeEnteredAt = await runEngine(ctx, Engine.oldestTakeable({ steps: args.steps.map(offeredStepOf) }));
    if (Option.isNone(maybeEnteredAt)) return;
    return maybeEnteredAt.value;
  },
});

/** A flow's `notBefore` as an index range takes it: absent for a flow that waits for no retry time. */
const encodeNotBefore = Schema.encodeSync(Schema.Tuple([Schema.Literal("notBefore"), Schema.OptionFromUndefinedOr(Schema.Number)]));

/** The budget a step's runs count against, and its limit, or none for a step not registered or that runs no budget. */
const findStepBudget = (workflow: WorkflowRow, step: string): Option.Option<{ readonly budget: keyof Budgets; readonly limit: number }> =>
  Option.map(findWaitedStep(workflow.graph, step), ({ budget }) => ({ budget, limit: workflow.budgets[budget] }));

/** The flows at the head of a step's queues at `places`, the oldest ready task at each and an interrupted one: one indexed read each. */
const readHeads = async (
  db: DatabaseReader,
  { workflow, step, places }: { readonly workflow: string; readonly step: string; readonly places: ReadonlyArray<string> },
): Promise<Array<string>> => {
  const heads: Array<string> = [];
  for (const place of places) {
    const maybeHead = Option.fromNullOr(
      await db
        .query("flows")
        .withIndex("by_workflow_place_retry", (q) =>
          q
            .eq("workflow", workflow)
            .eq("place", place)
            .eq(...encodeNotBefore(["notBefore", Option.none()])),
        )
        .first(),
    );
    heads.push(...Option.toArray(Option.map(maybeHead, ({ _id }) => _id)));
  }
  const maybeInterrupted = Option.fromNullOr(
    await db
      .query("flows")
      .withIndex("by_resume", (q) => q.eq("workflow", workflow).eq("resumeFrom.step", step))
      .first(),
  );
  heads.push(...Option.toArray(Option.map(maybeInterrupted, ({ _id }) => _id)));
  return heads;
};

/** How many runs of `budget` are running, read no further than `limit` of them, since more can't change what it decides. */
const countRunning = async (db: DatabaseReader, workflow: string, { budget, limit }: { readonly budget: keyof Budgets; readonly limit: number }) =>
  (
    await db
      .query("stepRuns")
      .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", workflow).eq("budget", budget).eq("status", "running"))
      .take(Math.max(1, limit))
  ).length;

/**
 * What decides whether a machine of `step` could take a task now, for a warm machine's live watch (the launcher's
 * `waiting`): the workflow paused, the oldest ready task at each of the step's queues and an interrupted one, the runs
 * in the step's budget and its limit, and the tasks in progress of a workflow with an in-progress limit. Each read is
 * indexed and bounded, and none reads the clock, so a watcher's answer changes only when one of them does: a retry that
 * comes due shows once the launcher's turn releases it. Null for a workflow or step not registered.
 */
export const waiting = query({
  args: waitingFor.fields,
  returns: waitingAnswer,
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    const maybeBudget = Option.flatMap(maybeWorkflow, (workflow) => findStepBudget(workflow, args.step));
    if (Option.isNone(maybeWorkflow) || Option.isNone(maybeBudget)) return;
    const workflow = maybeWorkflow.value;
    const heads = await readHeads(ctx.db, { workflow: workflow.name, step: args.step, places: inputPlacesOf(workflow.graph, args.step) });
    const running = await countRunning(ctx.db, workflow.name, maybeBudget.value);
    const maybeInProgress = Option.isSome(Option.fromUndefinedOr(workflow.graph.inProgress))
      ? Option.some((await readWorkflowPlaceTotals(ctx.db, workflow)).inProgress)
      : Option.none<number>();
    return {
      paused: isTrue(Option.fromUndefinedOr(workflow.paused)),
      heads,
      running,
      limit: maybeBudget.value.limit,
      ...optionalField("inProgress", maybeInProgress),
    };
  },
});

/**
 * Of `steps` of one workflow, those that could hand out a task now (`couldHandOut`), each with the flows at the head of
 * its queues, for a signed-in person's machine's live wait (`workflowFunctions`' `waiting`). The workflow's row is read
 * once for all of them, and nothing is read that can't change the answer: no queue of a paused workflow or of a step
 * whose budget is 0, since `couldHandOut` refuses those whatever waits, and a budget's running runs only once a task
 * waits in front of one of its steps. So a run that ends while no task waits, or a task reaching an end state, never
 * makes a watcher's query run again; a task arriving, a run freeing a budget a task waits on, a resume or a budget
 * raised does. A step the workflow doesn't have, or that runs no budget (a sub-workflow step), is left out. None for a
 * workflow not registered.
 *
 * While the workflow is registered with the graph the app has installed (`installed`'s hash), the pause and the budgets
 * are read from its registration summary and the steps from `installed`, so the graph is never read and a write to the
 * row that changes neither (a timer's generation, a retention pass) never runs a watcher's query again. Otherwise the row
 * is read, as before. The answer is the same either way.
 */
export const findTakeableSteps = async (
  db: DatabaseReader,
  args: Infer<typeof takeableStepsArgs>,
): Promise<Option.Option<Array<{ readonly step: string; readonly heads: Array<string> }>>> => {
  const { workflow: name, steps } = args;
  const maybeWorkflow = await findWaitedWorkflow(db, { name, maybeInstalled: Option.fromUndefinedOr(args.installed) });
  if (Option.isNone(maybeWorkflow)) return Option.none();
  const workflow = maybeWorkflow.value;
  const { paused } = workflow;
  if (paused) return Option.some([]);
  const runningOf = new Map<keyof Budgets, number>();
  const takeable: Array<{ readonly step: string; readonly heads: Array<string> }> = [];
  for (const step of Arr.dedupe(steps)) {
    const maybeStep = Option.filter(workflow.findStep(step), ({ budget }) => workflow.budgets[budget] > 0);
    if (Option.isNone(maybeStep)) continue;
    const { budget, places } = maybeStep.value;
    const limit = workflow.budgets[budget];
    const heads = await readHeads(db, { workflow: name, step, places });
    if (heads.length === 0) continue;
    const maybeCounted = Option.fromUndefinedOr(runningOf.get(budget));
    const running = Option.isSome(maybeCounted) ? maybeCounted.value : await countRunning(db, name, { budget, limit });
    runningOf.set(budget, running);
    if (couldHandOut({ paused, heads, running, limit })) takeable.push({ step, heads });
  }
  return Option.some(takeable);
};

/** What the wait reads of a workflow: whether it is paused, its budgets, and each step it has as the wait reads it. */
interface WaitedWorkflow {
  readonly paused: boolean;
  readonly budgets: Budgets;
  readonly findStep: (step: string) => Option.Option<WaitedStep>;
}

/**
 * A workflow as the wait reads it: from its registration summary and the app's installed steps while the summary's graph
 * hash is the installed one's, and from its row otherwise, where there is no summary yet or the app runs another graph.
 * None for a workflow not registered.
 */
const findWaitedWorkflow = async (
  db: DatabaseReader,
  { name, maybeInstalled }: { readonly name: string; readonly maybeInstalled: Option.Option<NonNullable<Infer<typeof takeableStepsArgs>["installed"]>> },
): Promise<Option.Option<WaitedWorkflow>> => {
  if (Option.isSome(maybeInstalled)) {
    const installed = maybeInstalled.value;
    const maybeSummary = Option.filter(await findRegistrationSummary(db, name), ({ graphHash }) => graphHash === installed.graphHash);
    if (Option.isSome(maybeSummary)) {
      const { paused, budgets } = maybeSummary.value;
      return Option.some({
        paused,
        budgets,
        findStep: (step) =>
          Option.map(
            Arr.findFirst(installed.steps, (one) => one.step === step),
            ({ budget, places }) => ({ budget, places }),
          ),
      });
    }
  }
  return Option.map(await findWorkflow(db, name), (row) => ({
    paused: isTrue(Option.fromUndefinedOr(row.paused)),
    budgets: row.budgets,
    findStep: (step) => findWaitedStep(row.graph, step),
  }));
};

export const takeableSteps = query({
  args: takeableStepsArgs.fields,
  returns: takeableStepsResult,
  handler: async (ctx, args) => {
    const maybeTakeable = await findTakeableSteps(ctx.db, args);
    if (Option.isNone(maybeTakeable)) return;
    return maybeTakeable.value;
  },
});

/** Whether a worker has taken any run of a workflow, whatever became of it. The launcher reads it when a machine ends. */
export const hasTaken = query({
  args: takenBy.fields,
  returns: v.boolean(),
  handler: async (ctx, args) =>
    Option.isSome(
      Option.fromNullOr(
        await ctx.db
          .query("stepRuns")
          .withIndex("by_workflow_worker_status", (q) => q.eq("workflow", args.workflow).eq("worker", args.worker))
          .first(),
      ),
    ),
});

/**
 * Whether a task waits for one of a workflow's machine steps: a flow ready at one of the step's places, one whose retry
 * time has come there, or one interrupted in the step. The launcher's wake asks it of a workflow with no machine starting
 * or running, before it claims one, so an idle workflow costs a wake only these index reads, each of which finds nothing.
 * It reads neither the workflow nor its budgets: whether a machine may start is the claim's to decide.
 */
export const hasMachineWork = query({
  args: machineWorkFor.fields,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const now = Date.now();
    for (const { step, places } of args.steps) {
      for (const place of places) {
        const maybeReady = Option.fromNullOr(
          await ctx.db
            .query("flows")
            .withIndex("by_workflow_place_retry", (q) =>
              q
                .eq("workflow", args.workflow)
                .eq("place", place)
                .eq(...encodeNotBefore(["notBefore", Option.none()])),
            )
            .first(),
        );
        if (Option.isSome(maybeReady)) return true;
        const maybeDue = Option.fromNullOr(
          await ctx.db
            .query("flows")
            .withIndex("by_workflow_place_retry", (q) =>
              q
                .eq("workflow", args.workflow)
                .eq("place", place)
                .gt(...encodeNotBefore(["notBefore", Option.none()]))
                .lte("notBefore", now),
            )
            .first(),
        );
        if (Option.isSome(maybeDue)) return true;
      }
      const maybeInterrupted = Option.fromNullOr(
        await ctx.db
          .query("flows")
          .withIndex("by_resume", (q) => q.eq("workflow", args.workflow).eq("resumeFrom.step", step))
          .first(),
      );
      if (Option.isSome(maybeInterrupted)) return true;
    }
    return false;
  },
});

/** Which step a run is of, its task, and whether it is still running; the workforce reads it to check the step's access. */
export const runOf = query({
  args: { run: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      workflow: v.string(),
      step: v.string(),
      task: v.id("tasks"),
      status: v.string(),
      modelChoice: v.optional(modelChoiceValidator),
    }),
  ),
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("stepRuns", args.run));
    const maybeRun = Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeRun)) return;
    const run = maybeRun.value;
    const maybeModelChoice = Option.fromUndefinedOr(run.modelChoice);
    // A delayed scheduler must not extend the window in which a worker can use the account.
    const leased = run.status === "running" && Option.isSome(maybeModelChoice);
    const holdsLease =
      !leased ||
      Option.exists(
        Option.fromNullOr(
          await ctx.db
            .query("leases")
            .withIndex("by_run", (q) => q.eq("run", run._id))
            .unique(),
        ),
        (lease) => lease.expiresAt > Date.now(),
      );
    return {
      workflow: run.workflow,
      step: run.step,
      task: run.task,
      status: holdsLease ? run.status : "expired",
      ...optionalField("modelChoice", maybeModelChoice),
    };
  },
});

/** Hard upper bound on tasks returned by one `admissiblePoolTasks` query. */
const MAX_POOL_ADMISSION_LIMIT = 64;
/** Hard upper bound on same-timestamp tie-breaking skip window for cursor pagination. */
const MAX_POOL_ADMISSION_CURSOR_SKIP = 256;
/** Hard upper bound on flows fetched per place in one `admissiblePoolTasks` query. */
const MAX_POOL_ADMISSION_FETCH_PER_PLACE = 320;
/** How deep arrival queues look past per-field `inProgress` limits when admitting pool tasks. */
const POOL_ADMISSION_IN_PROGRESS_DEPTH = 50;

const compareFlowOrder = (a: FlowRow, b: FlowRow): number =>
  a.enteredAt - b.enteredAt || a._creationTime - b._creationTime || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0);

/**
 * Selects up to `limit` currently runnable tasks for `steps` of `workflow` that may be admitted into the first-party
 * worker pool under every engine-owned gate: workflow pause, workflow budgets (`agents`, `cpu`), `inProgress` run
 * limits, and retry `notBefore` delays. Strictly indexed and bounded (zero table scans).
 */
export const admissiblePoolTasks = query({
  args: admissiblePoolTasksArgs.fields,
  returns: admissiblePoolTasksResult,
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) return { tasks: [], more: false };
    const workflow = maybeWorkflow.value;
    if (isTrue(Option.fromUndefinedOr(workflow.paused))) return { tasks: [], more: false };

    const limit = Math.max(1, Math.min(MAX_POOL_ADMISSION_LIMIT, Math.floor(args.limit)));
    const requestedSteps: Array<{ readonly step: GraphStep; readonly budget: keyof Budgets }> = [];
    for (const stepId of Arr.dedupe(args.steps)) {
      const maybeStep = Arr.findFirst(workflow.graph.steps, (candidate) => candidate.id === stepId);
      if (Option.isNone(maybeStep)) continue;
      const budget = budgetOfStepKind(maybeStep.value.kind);
      if (budget === "none") continue;
      requestedSteps.push({ step: maybeStep.value, budget });
    }
    if (requestedSteps.length === 0) return { tasks: [], more: false };

    const maybeAdmittedSoFar = Option.fromUndefinedOr(args.admittedSoFar);
    const admittedAgents = Option.match(maybeAdmittedSoFar, { onNone: () => 0, onSome: (a) => Math.max(0, a.agents) });
    const admittedCpu = Option.match(maybeAdmittedSoFar, { onNone: () => 0, onSome: (a) => Math.max(0, a.cpu) });
    const admittedArrivals = Option.match(maybeAdmittedSoFar, { onNone: () => 0, onSome: (a) => Math.max(0, a.arrivals) });

    const room: { agents: number; cpu: number } = { agents: 0, cpu: 0 };
    for (const budget of ["agents", "cpu"] as const) {
      if (!requestedSteps.some((entry) => entry.budget === budget)) continue;
      const budgetLimit = workflow.budgets[budget];
      if (budgetLimit <= 0) continue;
      const running = await countRunning(ctx.db, workflow.name, { budget, limit: budgetLimit });
      const prior = budget === "agents" ? admittedAgents : admittedCpu;
      room[budget] = Math.max(0, budgetLimit - running - prior);
    }
    if (room.agents <= 0 && room.cpu <= 0) return { tasks: [], more: false };

    const now = Date.now();
    const maybeAfter = Option.fromUndefinedOr(args.after);
    const skipAtEnteredAt = Option.match(maybeAfter, {
      onNone: () => 0,
      onSome: (cursor) => Math.max(0, Math.min(MAX_POOL_ADMISSION_CURSOR_SKIP, Math.floor(cursor.sameEnteredAtSkip))),
    });
    const { maybeLimit, maybePer } = runLimitsOf(workflow);
    const hasRunLimit = Option.isSome(maybeLimit) || Option.isSome(maybePer);
    const fetchCount = Math.min(
      MAX_POOL_ADMISSION_FETCH_PER_PLACE,
      (hasRunLimit ? Math.max(limit, POOL_ADMISSION_IN_PROGRESS_DEPTH) : limit) + 1 + skipAtEnteredAt,
    );

    const isAfterCursor = (flow: FlowRow): boolean =>
      Option.match(maybeAfter, {
        onNone: () => true,
        onSome: (cursor) =>
          flow.enteredAt > cursor.enteredAt ||
          (flow.enteredAt === cursor.enteredAt &&
            (flow._creationTime > cursor.creationTime || (flow._creationTime === cursor.creationTime && flow._id > cursor.flowId))),
      });
    const isDueNow = (flow: FlowRow): boolean =>
      Option.match(Option.fromUndefinedOr(flow.notBefore), { onNone: () => true, onSome: (notBefore) => notBefore <= now });

    const seenFlows = new Set<Id<"flows">>();
    const candidates: Array<{ readonly step: GraphStep; readonly budget: keyof Budgets; readonly flow: FlowRow }> = [];

    for (const { step, budget } of requestedSteps) {
      if (room[budget] <= 0) continue;
      for (const place of inputPlacesOf(workflow.graph, step.id)) {
        const ready = Option.isSome(maybeAfter)
          ? await ctx.db
              .query("flows")
              .withIndex("by_workflow_place_retry", (q) =>
                q
                  .eq("workflow", workflow.name)
                  .eq("place", place)
                  .eq(...encodeNotBefore(["notBefore", Option.none()]))
                  .gte("enteredAt", maybeAfter.value.enteredAt),
              )
              .take(fetchCount)
          : await ctx.db
              .query("flows")
              .withIndex("by_workflow_place_retry", (q) =>
                q
                  .eq("workflow", workflow.name)
                  .eq("place", place)
                  .eq(...encodeNotBefore(["notBefore", Option.none()])),
              )
              .take(fetchCount);
        const due = await ctx.db
          .query("flows")
          .withIndex("by_workflow_place_retry", (q) =>
            q
              .eq("workflow", workflow.name)
              .eq("place", place)
              .gt(...encodeNotBefore(["notBefore", Option.none()]))
              .lte("notBefore", now),
          )
          .take(fetchCount);
        for (const flow of [...ready, ...due]) {
          if (seenFlows.has(flow._id) || !isDueNow(flow) || !isAfterCursor(flow)) continue;
          seenFlows.add(flow._id);
          candidates.push({ step, budget, flow });
        }
      }
      const bound = Option.isSome(maybeAfter)
        ? await ctx.db
            .query("flows")
            .withIndex("by_resume", (q) => q.eq("workflow", workflow.name).eq("resumeFrom.step", step.id).gte("enteredAt", maybeAfter.value.enteredAt))
            .take(fetchCount)
        : await ctx.db
            .query("flows")
            .withIndex("by_resume", (q) => q.eq("workflow", workflow.name).eq("resumeFrom.step", step.id))
            .take(fetchCount);
      for (const flow of bound) {
        if (seenFlows.has(flow._id) || !isDueNow(flow) || !isAfterCursor(flow)) continue;
        seenFlows.add(flow._id);
        candidates.push({ step, budget, flow });
      }
    }

    if (candidates.length === 0) return { tasks: [], more: false };
    candidates.sort((a, b) => compareFlowOrder(a.flow, b.flow));

    const places = admissionPlaces(workflow.graph);
    let maybeAdmission = Option.none<{ readonly admits: (flow: FlowRow, reserve: boolean) => Promise<boolean> }>();
    const loadAdmission = async () => {
      if (Option.isSome(maybeAdmission)) return maybeAdmission.value;
      const progressFlows: Array<FlowRow> = [];
      for (const place of places.progressPlaces) {
        progressFlows.push(
          ...(await everyRow(`the tasks of ${workflow.name} at ${place}`, (most) =>
            ctx.db
              .query("flows")
              .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow.name).eq("place", place))
              .take(most),
          )),
        );
      }
      progressFlows.push(...(await flowsInManualQueues(ctx.db, workflow.name)));
      const active = inProgressTasks(places, progressFlows);
      const reservedTasks = new Set<Id<"tasks">>();
      const perCounts = new Map<string, number>();
      const keyOf = async (taskId: Id<"tasks">, field: string): Promise<string> => {
        const maybeTask = Option.fromNullOr(await ctx.db.get(taskId));
        const fields: unknown = Option.match(maybeTask, { onNone: () => ({}), onSome: (row) => row.fields });
        return Predicate.hasProperty(fields, field) ? JSON.stringify(fields[field]) : "no value";
      };
      if (Option.isSome(maybePer)) {
        for (const taskId of active) {
          const key = await keyOf(taskId, maybePer.value.field);
          perCounts.set(key, Option.getOrElse(Option.fromUndefinedOr(perCounts.get(key)), () => 0) + 1);
        }
      }
      const admission = {
        admits: async (flow: FlowRow, reserve: boolean): Promise<boolean> => {
          if (!places.arrivalPlaces.has(flow.place)) return true;
          if (Option.isSome(maybeLimit) && active.size + reservedTasks.size + admittedArrivals >= maybeLimit.value) return false;
          if (Option.isSome(maybePer)) {
            const key = await keyOf(flow.task, maybePer.value.field);
            const current = Option.getOrElse(Option.fromUndefinedOr(perCounts.get(key)), () => 0);
            if (current >= maybePer.value.limit) return false;
            if (reserve) perCounts.set(key, current + 1);
          }
          if (reserve && !active.has(flow.task)) reservedTasks.add(flow.task);
          return true;
        },
      };
      maybeAdmission = Option.some(admission);
      return admission;
    };

    const selected: Array<{ readonly step: GraphStep; readonly budget: keyof Budgets; readonly flow: FlowRow; readonly isArrival: boolean }> = [];
    let more = false;
    for (const candidate of candidates) {
      if (room[candidate.budget] <= 0) continue;
      const isArrival = places.arrivalPlaces.has(candidate.flow.place);
      if (hasRunLimit && isArrival) {
        const admission = await loadAdmission();
        if (!(await admission.admits(candidate.flow, selected.length < limit))) continue;
      }
      if (selected.length >= limit) {
        more = true;
        break;
      }
      room[candidate.budget] -= 1;
      selected.push({ ...candidate, isArrival });
    }

    const tasks = [];
    for (const item of selected) {
      const maybeTask = Option.fromNullOr(await ctx.db.get(item.flow.task));
      if (Option.isNone(maybeTask) || Option.isSome(Option.fromUndefinedOr(maybeTask.value.withdrawn))) continue;
      const task = maybeTask.value;
      const maybeAffinityKey = Option.map(
        resolveAffinityBranch({
          maybeTaskAffinityBranch: Option.fromUndefinedOr(task.affinityBranch),
          maybeStepAffinityBranch: Option.fromUndefinedOr(item.step.affinityBranch),
        }),
        formatAffinityKey,
      );
      const maybeLatestRun = Option.fromNullOr(
        await ctx.db
          .query("stepRuns")
          .withIndex("by_task_step", (q) => q.eq("task", task._id).eq("step", item.step.id))
          .order("desc")
          .first(),
      );
      const latestCall = Option.match(maybeLatestRun, { onNone: () => 0, onSome: (run) => run.call });
      tasks.push({
        workflow: workflow.name,
        step: item.step.id,
        taskId: task._id,
        flowId: item.flow._id,
        enteredAt: item.flow.enteredAt,
        creationTime: item.flow._creationTime,
        budget: item.budget,
        isArrival: item.isArrival,
        dedupKey: `${item.flow._id}:${item.step.id}:${latestCall}`,
        ...optionalField("affinityKey", maybeAffinityKey),
      });
    }

    return { tasks, more };
  },
});

/** Only the host launcher supplies live reservations, as part of its claim mutation. */
export const machineDemand = mutation({
  args: {
    workflow: v.string(),
    refreshOnly: v.optional(v.boolean()),
    confirm: v.optional(v.string()),
    live: v.array(
      v.object({
        worker: v.string(),
        resource: v.string(),
        step: v.optional(v.string()),
        draining: v.optional(v.boolean()),
        proposed: v.optional(v.boolean()),
      }),
    ),
    available: v.array(v.object({ resource: v.string(), most: v.optional(v.number()), steps: v.array(v.string()) })),
  },
  returns: v.object({ start: v.array(v.string()), drain: v.array(v.string()), more: v.boolean() }),
  handler: (ctx, args) =>
    runEngine(
      ctx,
      Engine.machineDemand({
        workflow: args.workflow,
        refreshOnly: isTrue(Option.fromUndefinedOr(args.refreshOnly)),
        maybeConfirm: Option.fromUndefinedOr(args.confirm),
        live: args.live.map((row) => ({
          worker: row.worker,
          resource: row.resource,
          maybeStep: Option.fromUndefinedOr(row.step),
          draining: isTrue(Option.fromUndefinedOr(row.draining)),
          proposed: isTrue(Option.fromUndefinedOr(row.proposed)),
        })),
        available: args.available.map((row) => ({ resource: row.resource, maybeMost: Option.fromUndefinedOr(row.most), steps: row.steps })),
      }),
    ),
});
