import {
  makeFunctionReference,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
  type FunctionReturnType,
  type GenericDataModel,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v, type ObjectType } from "convex/values";
import { Option, Record, Struct } from "effect";
import type { activityModelGroups } from "../activity-models";
import { budgetsValidator, generativeResourceNames, placeRefValidator } from "../graph";
import * as SpendingLimit from "../spending-limit";
import { requireWorkflowPerson, type AuthorizeWorkflowPerson, type WorkflowAuthCtx } from "./access";
import type { modelGroupsArguments } from "./functions";
import { workflowsPaused, writeWorkflowPause, type AdmissionModel } from "./admission";
import type { WorkflowComponentApi } from "./component-api";
import { WORKFLOW_FUNCTIONS_MODULE } from "./install";
import { installedWorkflowsOf, readInstalledOverview, type OrganizationWorkflow } from "./installed";
import { readSpendingLimit, setSpendingLimit, type SpendingModel } from "./spending-limit";

const query: QueryBuilder<GenericDataModel, "public"> = queryGeneric;
const mutation: MutationBuilder<GenericDataModel, "public"> = mutationGeneric;
const admissionQuery: QueryBuilder<AdmissionModel, "public"> = queryGeneric;
const admissionMutation: MutationBuilder<AdmissionModel, "public"> = mutationGeneric;
const spendingQuery: QueryBuilder<SpendingModel, "public"> = queryGeneric;
const spendingMutation: MutationBuilder<SpendingModel, "public"> = mutationGeneric;

/** A run as the component lists it, of a step or of a task. */
type Run =
  | FunctionReturnType<WorkflowComponentApi["steps"]["stepRuns"]>["page"][number]
  | NonNullable<FunctionReturnType<WorkflowComponentApi["tasks"]["get"]>>["stepRuns"][number];
/** Historical labels come from the claim. Keep the private resource reference inside the component. */
const memberRun = <One extends Run>(run: One) => ({
  ...Struct.omit(run, ["modelChoice"]),
  ...Record.getSomes({ modelChoice: Option.map(Option.fromUndefinedOr(run.modelChoice), ({ model, connector }) => ({ model, connector })) }),
});

type Counts = FunctionReturnType<WorkflowComponentApi["workflows"]["counts"]>;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

export const WORKFLOW_VIEW_DEFAULTS = { workflowModule: WORKFLOW_FUNCTIONS_MODULE } as const;

export interface WorkflowViewFunctionsInput {
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly components: Readonly<Record<string, object>>;
  readonly authorizePerson: AuthorizeWorkflowPerson;
  /** The Convex module exporting the organization's `counts` and `modelGroups` internal queries (defaults to `"workflows"` via `WORKFLOW_VIEW_DEFAULTS`). */
  readonly workflowModule: string;
}

/**
 * WHAT A MEMBER SEES of the organization's workflows: the reads the dashboard makes (`workflow`, `activityRuntime`,
 * `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`), each under the same name and arguments, and `list`, every
 * installed workflow with its counts. Each answers only a person authorized for this organization; a worker's or a CI
 * job's token reads nothing. They change nothing, except the owner controls that change run limits, budgets, spending
 * limits, or pause workflow admission.
 */
export const workflowViewFunctions = (input: WorkflowViewFunctionsInput) => {
  const { list, installed } = installedWorkflowsOf(input);
  const componentOf = (name: string): WorkflowComponentApi => installed(name).component;
  const member = (ctx: WorkflowAuthCtx, maybeSessionToken: Option.Option<string>) =>
    requireWorkflowPerson(ctx, input.authorizePerson, { ownerOnly: false, maybeSessionToken });
  const owner = (ctx: WorkflowAuthCtx, maybeSessionToken: Option.Option<string>) =>
    requireWorkflowPerson(ctx, input.authorizePerson, { ownerOnly: true, maybeSessionToken });
  /** The organization's own readings of a workflow, which know the accounts its connectors have. */
  const own = {
    counts: makeFunctionReference<"query", { workflow: string }, Counts>(`${input.workflowModule}:counts`),
    modelGroups: makeFunctionReference<
      "query",
      ObjectType<typeof modelGroupsArguments>,
      ReturnType<typeof Option.getOrNull<ReturnType<typeof activityModelGroups>>>
    >(`${input.workflowModule}:modelGroups`),
  };

  return {
    workflowPause: admissionQuery({
      args: { sessionToken: v.optional(v.string()) },
      returns: v.boolean(),
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        return workflowsPaused(ctx);
      },
    }),
    /** The flag and all registered component gates change in the same transaction. */
    setWorkflowPause: admissionMutation({
      args: { paused: v.boolean(), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, Option.fromUndefinedOr(args.sessionToken));
        await writeWorkflowPause(ctx, args.paused);
        for (const { component, definition } of list) {
          await ctx.runMutation(component.workflows.setPaused, { workflow: definition.name, paused: args.paused });
        }
        return answerNull();
      },
    }),
    /** Every installed workflow, in install order, with its version, its tasks queued, in steps and at each end state, and its budgets. */
    list: query({
      args: { sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        return readInstalledOverview(ctx, list);
      },
    }),
    /** The graph a workflow runs now and its version, as registered. */
    workflow: query({
      args: { workflow: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        return ctx.runQuery(componentOf(args.workflow).workflows.get, Struct.omit(args, ["sessionToken"]));
      },
    }),
    activityRuntime: query({
      args: { workflow: v.string(), asOf: v.number(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        const maybeSessionToken = Option.fromUndefinedOr(args.sessionToken);
        const maybeAccount = await member(ctx, maybeSessionToken);
        const { component, definition } = installed(args.workflow);
        const runtime = await ctx.runQuery(component.steps.activityRuntime, Struct.omit(args, ["sessionToken"]));
        const hasGroups = Option.isSome(Option.fromUndefinedOr(definition.graph.modelGroups));
        if (!hasGroups || Option.isNone(Option.fromNullOr(runtime))) return runtime;
        const maybeGroups = Option.fromNullOr(
          await ctx.runQuery(own.modelGroups, {
            workflow: args.workflow,
            ...Record.getSomes({
              account: maybeAccount,
              sessionToken: Option.isNone(maybeAccount) ? maybeSessionToken : Option.none(),
            }),
          }),
        );
        return { ...runtime, ...Record.getSomes({ modelGroups: maybeGroups }) };
      },
    }),
    /** The tasks on each line, in each step and at each end state of a workflow. */
    counts: query({
      args: { workflow: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        const {
          component,
          definition: { graph },
        } = installed(args.workflow);
        const usesModels = graph.steps.some(
          (step) => Option.isSome(Option.fromUndefinedOr(step.modelGroup)) || generativeResourceNames(graph, step).length > 0,
        );
        const queryArgs = Struct.omit(args, ["sessionToken"]);
        return usesModels ? await ctx.runQuery(own.counts, queryArgs) : await ctx.runQuery(component.workflows.counts, queryArgs);
      },
    }),
    /** The tasks at one place of a workflow's diagram (a line, a step, the queue in front of a step or an end state), oldest first, a page at a time. */
    tasksAt: query({
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator, sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        return ctx.runQuery(componentOf(args.workflow).places.tasksAt, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /** One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`. */
    stepStats: query({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        return ctx.runQuery(componentOf(args.workflow).steps.stepStats, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /** One step's runs, newest first, a page at a time. */
    stepRuns: query({
      args: {
        workflow: v.string(),
        step: v.string(),
        since: v.optional(v.number()),
        paginationOpts: paginationOptsValidator,
        sessionToken: v.optional(v.string()),
      },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        const runs = await ctx.runQuery(componentOf(args.workflow).steps.stepRuns, Struct.omit(args, ["sessionToken"]));
        return { ...runs, page: runs.page.map(memberRun) };
      },
    }),
    /** Controls how many tasks can be admitted to one workflow at once; an owner's call only. */
    setRunLimit: mutation({
      args: { workflow: v.string(), limit: v.union(v.number(), v.null()), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, Option.fromUndefinedOr(args.sessionToken));
        await ctx.runMutation(componentOf(args.workflow).workflows.setRunLimit, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    /** Sets how many of a workflow's agent steps and code steps may run at once; an owner's call only. */
    setBudgets: mutation({
      args: { workflow: v.string(), budgets: budgetsValidator, sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, Option.fromUndefinedOr(args.sessionToken));
        if (!(Number.isInteger(args.budgets.agents) && Number.isInteger(args.budgets.cpu) && args.budgets.agents >= 0 && args.budgets.cpu >= 0)) {
          throw new ConvexError({ tag: "InvalidBudgets", message: "Each limit is a whole number, 0 or more." });
        }
        await ctx.runMutation(componentOf(args.workflow).workflows.setBudgets, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    /** The organization's spending limit, its newest reading and whether it holds every agent step back now. */
    spendingLimit: spendingQuery({
      args: { sessionToken: v.optional(v.string()) },
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        return readSpendingLimit(ctx);
      },
    }),
    setSpendingLimit: spendingMutation({
      args: { limit: v.number(), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, Option.fromUndefinedOr(args.sessionToken));
        if (!SpendingLimit.isValidSpendingLimit(args.limit)) {
          throw new ConvexError({ tag: "InvalidSpendingLimit", message: "The spending limit is a number, 0 or more." });
        }
        await setSpendingLimit(ctx, { limit: args.limit, at: Date.now() });
        return answerNull();
      },
    }),
    /** One task's record, for its name in a panel. */
    task: query({
      args: { workflow: v.string(), task: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, Option.fromUndefinedOr(args.sessionToken));
        const maybeTask = Option.fromNullOr(await ctx.runQuery(componentOf(args.workflow).tasks.get, { task: args.task }));
        if (Option.isNone(maybeTask)) return;
        const { stepRuns, ...task } = maybeTask.value;
        return { ...task, stepRuns: stepRuns.map(memberRun) };
      },
    }),
  };
};
