import { ConvexError, v } from "convex/values";
import { Option, Schema, Struct } from "effect";
import { budgetsValidator, graphValidator, reviewValidator, workforceHooksValidator, workflowPackageValidator } from "../src/graph";
import { internal } from "./_generated/api";
import { type DatabaseReader, internalMutation, mutation, query } from "./_generated/server";
import * as Engine from "./engine";
import { runEngine } from "./runEngine";
import { runLimitsOf } from "./admission";
import { optionalField } from "../src/optional-field";
import type { RegistrationSummary } from "../src/registration-summary";
import { readWorkflowPlaceTotals } from "./placeCounts";
import { maybeRegistrationSummary } from "../src/workflows/component-validators";
import { everyRow } from "../src/rows";
import { findRegistrationSummary, findWorkflow, registrationSummaryOf, writeWorkflowRow } from "./store";

/** The limits as `counts` answers them: null where there is none. */
const encodeRunLimits = Schema.encodeSync(
  Schema.Struct({
    limit: Schema.OptionFromNullOr(Schema.Number),
    per: Schema.OptionFromNullOr(Schema.Struct({ field: Schema.String, limit: Schema.Number })),
  }),
);

/**
 * Registers a workflow, or replaces its graph and the package it comes from; tasks already in it keep their places. Its
 * budgets stay as they were.
 */
export const register = mutation({
  args: {
    graph: graphValidator,
    review: v.optional(reviewValidator),
    hooks: v.optional(workforceHooksValidator),
    package: v.optional(workflowPackageValidator),
    paused: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(
      ctx,
      Engine.register({
        graph: args.graph,
        maybeReview: Option.fromUndefinedOr(args.review),
        maybeHooks: Option.fromUndefinedOr(args.hooks),
        maybePackage: Option.fromUndefinedOr(args.package),
        maybePaused: Option.fromUndefinedOr(args.paused),
      }),
    );
  },
});

/** Holds new steps and timer turns; a resume wakes queues that can advance without a worker. */
export const setPaused = mutation({
  args: { workflow: v.string(), paused: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { workflow, paused }) => {
    const maybeRow = await findWorkflow(ctx.db, workflow);
    if (Option.isNone(maybeRow) || Option.contains(Option.fromUndefinedOr(maybeRow.value.paused), true) === paused) return;
    const row = maybeRow.value;
    await writeWorkflowRow(ctx.db, { kind: "replace", row: { ...Struct.omit(row, ["paused"]), ...(paused ? { paused } : {}) } });
    if (!paused) await ctx.scheduler.runAfter(0, internal.workflows.advance, { workflow });
  },
});

export const advance = internalMutation({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, { workflow }) => {
    if (Option.isSome(await findWorkflow(ctx.db, workflow))) await runEngine(ctx, Engine.advance(workflow));
  },
});

export const setBudgets = mutation({
  args: { workflow: v.string(), budgets: budgetsValidator },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.setBudgets(args));
  },
});

/** Overrides the workflow-wide cap, or restores the workflow definition with null. */
export const setRunLimit = mutation({
  args: { workflow: v.string(), limit: v.union(v.number(), v.null()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeLimit = Option.fromNullOr(args.limit);
    if (Option.exists(maybeLimit, (limit) => !Number.isSafeInteger(limit) || limit < 1)) {
      throw new ConvexError({ tag: "InvalidRunLimit", message: "The run limit must be a whole number of at least 1." });
    }
    await runEngine(ctx, Engine.setRunLimit({ workflow: args.workflow, maybeLimit }));
  },
});

/** What `get` answers of a workflow: none if not registered. */
export const readRegistered = async (db: DatabaseReader, name: string) =>
  Option.map(await findWorkflow(db, name), (workflow) => ({
    graph: workflow.graph,
    version: workflow.version,
    budgets: workflow.budgets,
    ...optionalField("package", Option.fromUndefinedOr(workflow.package)),
  }));

/**
 * The graph a workflow runs now, with its `version` (the one every new step run records), its budgets and the package
 * its registration said it comes from (absent when it named none); null if not registered.
 */
export const get = query({
  args: { workflow: v.string() },
  returns: v.union(
    v.null(),
    v.object({ graph: graphValidator, version: v.string(), budgets: budgetsValidator, package: v.optional(workflowPackageValidator) }),
  ),
  handler: async (ctx, args) => {
    const maybeRegistered = await readRegistered(ctx.db, args.workflow);
    if (Option.isNone(maybeRegistered)) return;
    return maybeRegistered.value;
  },
});

/**
 * A workflow's registration without its graph (`RegistrationSummary`), for a caller that only decides whether to ask
 * anything of it: its copy, or what its row says where no copy was written yet. None if not registered.
 */
export const readRegistrationSummary = async (db: DatabaseReader, name: string): Promise<Option.Option<RegistrationSummary>> => {
  const maybeSummary = await findRegistrationSummary(db, name);
  if (Option.isSome(maybeSummary)) return Option.some(Struct.omit(maybeSummary.value, ["_id", "_creationTime", "name"]));
  const maybeWorkflow = await findWorkflow(db, name);
  if (Option.isNone(maybeWorkflow)) return Option.none();
  return Option.some(registrationSummaryOf(maybeWorkflow.value));
};

/** `readRegistrationSummary`, for the organization's code; null if not registered. */
export const registrationSummary = query({
  args: { workflow: v.string() },
  returns: maybeRegistrationSummary,
  handler: async (ctx, args) => {
    const maybeSummary = await readRegistrationSummary(ctx.db, args.workflow);
    if (Option.isNone(maybeSummary)) return;
    return maybeSummary.value;
  },
});

/**
 * The number of tasks at every place of a workflow: on each line, in each step, at each end state. A line out of an
 * end state counts the tasks waiting at that end state, since they are its queue. These are exact: a workflow whose tasks
 * can't all be counted is refused (`TooManyRows`), never answered with those that could.
 */
export const counts = query({
  args: { workflow: v.string() },
  returns: v.object({
    lines: v.array(v.object({ line: v.string(), tasks: v.number() })),
    steps: v.array(v.object({ step: v.string(), tasks: v.number() })),
    ends: v.array(v.object({ end: v.string(), tasks: v.number() })),
    budgets: v.object({ agents: v.object({ inUse: v.number(), limit: v.number() }), cpu: v.object({ inUse: v.number(), limit: v.number() }) }),
    runLimit: v.object({
      inProgress: v.number(),
      limit: v.union(v.number(), v.null()),
      overridden: v.boolean(),
      per: v.union(v.object({ field: v.string(), limit: v.number() }), v.null()),
    }),
  }),
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) throw new Error(`workflow ${args.workflow} is not registered`);
    const workflow = maybeWorkflow.value;
    const { maybeLimit, maybePer, overridden } = runLimitsOf(workflow);
    const { tasksAt, inProgress } = await readWorkflowPlaceTotals(ctx.db, workflow);
    const running = (budget: "agents" | "cpu") =>
      everyRow(`the running steps of ${args.workflow} in its ${budget} budget`, (most) =>
        ctx.db
          .query("stepRuns")
          .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", args.workflow).eq("budget", budget).eq("status", "running"))
          .take(most),
      );
    return {
      lines: workflow.graph.lines.map((line) => ({
        line: line.id,
        tasks: "end" in line.from ? tasksAt(`end:${line.from.end}`) : "end" in line.to ? 0 : tasksAt(`line:${line.id}`),
      })),
      steps: workflow.graph.steps.map((step) => ({ step: step.id, tasks: tasksAt(`step:${step.id}`) })),
      ends: workflow.graph.endStates.map((end) => ({ end, tasks: tasksAt(`end:${end}`) })),
      runLimit: {
        ...encodeRunLimits({ limit: maybeLimit, per: maybePer }),
        overridden,
        inProgress,
      },
      budgets: {
        agents: { inUse: (await running("agents")).length, limit: workflow.budgets.agents },
        cpu: { inUse: (await running("cpu")).length, limit: workflow.budgets.cpu },
      },
    };
  },
});

/** Deletes a workflow with all its tasks and records. Tasks of its sub-workflows stay in their own workflows. */
export const remove = mutation({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.remove(args));
  },
});
