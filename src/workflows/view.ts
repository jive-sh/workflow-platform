import {
  actionGeneric,
  createFunctionHandle,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
  type ActionBuilder,
  type FunctionHandle,
  type FunctionReturnType,
  type GenericDataModel,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { Array as Arr, Option, Record, Struct } from "effect";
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
import {
  findTranscriptPlace,
  noSuchTranscript,
  transcriptArgs,
  transcriptFileResult,
  transcriptPartOf,
  transcriptPartValidator,
  type TranscriptFileModel,
} from "./transcripts";

const query: QueryBuilder<GenericDataModel, "public"> = queryGeneric;
const mutation: MutationBuilder<GenericDataModel, "public"> = mutationGeneric;
const admissionQuery: QueryBuilder<AdmissionModel, "public"> = queryGeneric;
const admissionMutation: MutationBuilder<AdmissionModel, "public"> = mutationGeneric;
const spendingQuery: QueryBuilder<SpendingModel, "public"> = queryGeneric;
const spendingMutation: MutationBuilder<SpendingModel, "public"> = mutationGeneric;
const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;
const fileQuery: QueryBuilder<TranscriptFileModel, "internal"> = internalQueryGeneric;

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

export const WORKFLOW_VIEW_DEFAULTS = { workflowModule: WORKFLOW_FUNCTIONS_MODULE, viewModule: "workflowView" } as const;

export interface WorkflowViewFunctionsInput {
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly components: Readonly<Record<string, object>>;
  readonly authorizePerson: AuthorizeWorkflowPerson;
  /** The Convex module exporting the organization's `counts` and `modelGroups` internal queries (defaults to `"workflows"` via `WORKFLOW_VIEW_DEFAULTS`). */
  readonly workflowModule: string;
  /** The Convex module exporting these functions, where `transcript` finds `transcriptFile` (defaults to `"workflowView"`). */
  readonly viewModule: string;
}

/**
 * WHAT A MEMBER SEES of the organization's workflows: the reads the dashboard makes (`workflow`, `activityNow`,
 * `activityFinished`, `activityRuntime`, `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`), each under the same name
 * and arguments, `list`, every
 * installed workflow with its counts, and `tasks` and `taskNotes`, a workflow's tasks and one task's notes a page at a
 * time, and `transcript`, a run's transcript a part at a time. Each answers only a person authorized for this
 * organization; a worker's or a CI job's token reads nothing. Each reaches only the workflow it names, through its own
 * component, so another workflow's task is no task of it. They change nothing, except the owner controls that change run
 * limits, budgets, spending limits, pause workflow admission, create a task (`createTask`) and move a task to a step
 * (`moveTaskTo`).
 */
export const workflowViewFunctions = (input: WorkflowViewFunctionsInput) => {
  const { list, installed } = installedWorkflowsOf(input);
  const componentOf = (name: string): WorkflowComponentApi => installed(name).component;
  const member = (ctx: WorkflowAuthCtx, sessionToken: string) => requireWorkflowPerson(ctx, input.authorizePerson, { ownerOnly: false, sessionToken });
  const owner = (ctx: WorkflowAuthCtx, sessionToken: string) => requireWorkflowPerson(ctx, input.authorizePerson, { ownerOnly: true, sessionToken });
  /** The organization's own readings of a workflow, which know the accounts its connectors have. */
  const own = {
    admitPoolWork: makeFunctionReference<"mutation", { workflow: string }, unknown>(`${input.workflowModule}:admitPoolWork`),
    counts: makeFunctionReference<"query", { workflow: string }, Counts>(`${input.workflowModule}:counts`),
    createTask: makeFunctionReference<"mutation", { workflow: string; event: string; fields: unknown }, string>(`${input.workflowModule}:createTask`),
    modelGroups: makeFunctionReference<
      "query",
      ObjectType<typeof modelGroupsArguments>,
      ReturnType<typeof Option.getOrNull<ReturnType<typeof activityModelGroups>>>
    >(`${input.workflowModule}:modelGroups`),
    transcriptFile: makeFunctionReference<"query", ObjectType<typeof transcriptArgs>, Infer<typeof transcriptFileResult>>(`${input.viewModule}:transcriptFile`),
  };
  /**
   * An answer of the workflow's tasks now with the routing its workers report for its model groups, where the workflow has
   * model groups. An answer that is null, as a stand-in component may give, stays null.
   */
  const withModelGroups = async <Answer extends object>(
    ctx: GenericQueryCtx<GenericDataModel>,
    args: { readonly workflow: string; readonly sessionToken: string },
    answer: Answer,
  ) => {
    const hasGroups = Option.isSome(Option.fromUndefinedOr(installed(args.workflow).definition.graph.modelGroups));
    if (!hasGroups || Option.isNone(Option.fromNullOr(answer))) return answer;
    const maybeGroups = Option.fromNullOr(await ctx.runQuery(own.modelGroups, { workflow: args.workflow, sessionToken: args.sessionToken }));
    return { ...answer, ...Record.getSomes({ modelGroups: maybeGroups }) };
  };

  return {
    workflowPause: admissionQuery({
      args: { sessionToken: v.string() },
      returns: v.boolean(),
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return workflowsPaused(ctx);
      },
    }),
    /** The flag and all registered component gates change in the same transaction. */
    setWorkflowPause: admissionMutation({
      args: { paused: v.boolean(), sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        await writeWorkflowPause(ctx, args.paused);
        for (const { component, definition } of list) {
          await ctx.runMutation(component.workflows.setPaused, { workflow: definition.name, paused: args.paused });
        }
        return answerNull();
      },
    }),
    /** Every installed workflow, in install order, with its version, its tasks queued, in steps and at each end state, and its budgets. */
    list: query({
      args: { sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return readInstalledOverview(ctx, list);
      },
    }),
    /** The graph a workflow runs now and its version, as registered. */
    workflow: query({
      args: { workflow: v.string(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return ctx.runQuery(componentOf(args.workflow).workflows.get, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /** @deprecated Follow `activityNow`, and read `activityFinished` while the finished figures show (`steps.activityRuntime`). */
    activityRuntime: query({
      args: { workflow: v.string(), asOf: v.number(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const runtime = await ctx.runQuery(componentOf(args.workflow).steps.activityRuntime, Struct.omit(args, ["sessionToken"]));
        return withModelGroups(ctx, args, runtime);
      },
    }),
    /** The workflow's tasks now, with the routing of its model groups, for a page to follow live (`steps.activityNow`). */
    activityNow: query({
      args: { workflow: v.string(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const now = await ctx.runQuery(componentOf(args.workflow).steps.activityNow, Struct.omit(args, ["sessionToken"]));
        return withModelGroups(ctx, args, now);
      },
    }),
    /**
     * The workflow's windows ending at `asOf`, for a page to read once when it shows them and again at each five-minute
     * mark, never to follow (`steps.activityFinished`).
     */
    activityFinished: query({
      args: { workflow: v.string(), asOf: v.number(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return ctx.runQuery(componentOf(args.workflow).steps.activityFinished, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /** The tasks on each line, in each step and at each end state of a workflow. */
    counts: query({
      args: { workflow: v.string(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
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
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator, sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return ctx.runQuery(componentOf(args.workflow).places.tasksAt, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /**
     * One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`: the newest,
     * up to 10,000 and 8 MiB of them, with `countedSince` only when it left older ones out.
     */
    stepStats: query({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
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
        sessionToken: v.string(),
      },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const runs = await ctx.runQuery(componentOf(args.workflow).steps.stepRuns, Struct.omit(args, ["sessionToken"]));
        return { ...runs, page: runs.page.map(memberRun) };
      },
    }),
    /** Controls how many tasks can be admitted to one workflow at once; an owner's call only. */
    setRunLimit: mutation({
      args: { workflow: v.string(), limit: v.union(v.number(), v.null()), sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        await ctx.runMutation(componentOf(args.workflow).workflows.setRunLimit, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    /** Sets how many of a workflow's agent steps and code steps may run at once; an owner's call only. */
    setBudgets: mutation({
      args: { workflow: v.string(), budgets: budgetsValidator, sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        if (!(Number.isInteger(args.budgets.agents) && Number.isInteger(args.budgets.cpu) && args.budgets.agents >= 0 && args.budgets.cpu >= 0)) {
          throw new ConvexError({ tag: "InvalidBudgets", message: "Each limit is a whole number, 0 or more." });
        }
        await ctx.runMutation(componentOf(args.workflow).workflows.setBudgets, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    /** The organization's spending limit, its newest reading and whether it holds every agent step back now. */
    spendingLimit: spendingQuery({
      args: { sessionToken: v.string() },
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return readSpendingLimit(ctx);
      },
    }),
    setSpendingLimit: spendingMutation({
      args: { limit: v.number(), sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        if (!SpendingLimit.isValidSpendingLimit(args.limit)) {
          throw new ConvexError({ tag: "InvalidSpendingLimit", message: "The spending limit is a number, 0 or more." });
        }
        const wasHeld = (await readSpendingLimit(ctx)).holds;
        await setSpendingLimit(ctx, { limit: args.limit, at: Date.now() });
        if (wasHeld && !(await readSpendingLimit(ctx)).holds) {
          const maybeAdmitHandle = await createFunctionHandle(own.admitPoolWork).then(
            (handle) => Option.some(handle),
            () => Option.none<FunctionHandle<"mutation", { workflow: string }, unknown>>(),
          );
          if (Option.isSome(maybeAdmitHandle)) {
            for (const { definition } of list) {
              if (definition.graph.steps.some((step) => step.kind === "agent")) {
                await ctx.scheduler.runAfter(0, maybeAdmitHandle.value, { workflow: definition.name });
              }
            }
          }
        }
        return answerNull();
      },
    }),
    /** Every task of a workflow, newest first, a page at a time, each with its fields, the end it reached and where it is. */
    tasks: query({
      args: { workflow: v.string(), paginationOpts: paginationOptsValidator, sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return ctx.runQuery(componentOf(args.workflow).tasks.list, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /** Every note of one task of a workflow, oldest first, a page at a time; null for no such task of that workflow. */
    taskNotes: query({
      args: { workflow: v.string(), task: v.string(), paginationOpts: paginationOptsValidator, sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return ctx.runQuery(componentOf(args.workflow).tasks.notesPage, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /**
     * One part of a run's transcript, named by the run (its task, step and try `call`) and which of its transcripts
     * (`transcript`, from 0), never by a file reference: at most `TRANSCRIPT_PART_BYTES` of the text from byte `from` (0
     * when left out), cut between characters, with `next` to pass as `from` while any is left (`transcriptPartOf`). A
     * transcript nobody stored for that run's task on this server is refused as `TranscriptNotFound`, whatever the run's
     * record names. It answers with the text and makes no link to the file.
     */
    transcript: action({
      args: { ...transcriptArgs, from: v.optional(v.number()), sessionToken: v.string() },
      returns: transcriptPartValidator,
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const maybePlace = Option.fromNullOr(await ctx.runQuery(own.transcriptFile, Struct.omit(args, ["from", "sessionToken"])));
        if (Option.isNone(maybePlace)) throw noSuchTranscript();
        const place = maybePlace.value;
        if (place.at === "worker") return { outcome: "onWorker" as const, name: place.name };
        const maybeBlob = Option.fromNullOr(await ctx.storage.get(place.ref));
        const maybeBytes = Option.isSome(maybeBlob) ? Option.some(new Uint8Array(await maybeBlob.value.arrayBuffer())) : Option.none<Uint8Array>();
        return transcriptPartOf({ name: place.name, maybeBytes, from: Option.getOrElse(Option.fromUndefinedOr(args.from), () => 0) });
      },
    }),
    /** Where a run's transcript is, for `transcript`, which alone calls it (`findTranscriptPlace`); null for one a member can't read. */
    transcriptFile: fileQuery({
      args: transcriptArgs,
      returns: transcriptFileResult,
      handler: async (ctx, args) => {
        const maybePlace = await findTranscriptPlace(ctx, componentOf(args.workflow), args);
        if (Option.isNone(maybePlace)) return;
        return maybePlace.value;
      },
    }),
    /**
     * Makes a task of a workflow from `fields`, which its task schema checks, through `event`, or without one through the
     * workflow's one task event; an owner's call only. It goes through the organization's own `createTask`, which every
     * other caller uses, so it is refused where that is: fields the schema refuses, or a declared resource left unbound.
     */
    createTask: mutation({
      args: { workflow: v.string(), fields: v.any(), event: v.optional(v.string()), sessionToken: v.string() },
      returns: v.object({ task: v.string() }),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        const { graph } = installed(args.workflow).definition;
        const event = Option.getOrElse(Option.fromUndefinedOr(args.event), () => {
          const taskEvents = graph.events.filter((one) => one.kind === "task").map(({ id }) => id);
          const maybeOnly = Option.filter(Arr.head(taskEvents), () => taskEvents.length === 1);
          if (Option.isSome(maybeOnly)) return maybeOnly.value;
          const choices = graph.events.filter((one) => one.kind === "task" || one.kind === "request").map(({ id }) => id);
          throw new ConvexError({
            tag: "EventNeeded",
            message: `workflow ${args.workflow} has ${taskEvents.length} task events, so name the event to create the task through: one of ${choices.join(", ")}`,
          });
        });
        const task = await ctx.runMutation(own.createTask, { workflow: args.workflow, event, fields: args.fields });
        return { task };
      },
    }),
    /**
     * Sets the next step of a task of a workflow, without an event; an owner's call only. It answers `moved`, `running`
     * with the step the task is in now and nothing changed, `notFound`, or `refused` with why (`Engine.moveTaskTo`).
     */
    moveTaskTo: mutation({
      args: { workflow: v.string(), task: v.string(), step: v.string(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        return ctx.runMutation(componentOf(args.workflow).tasks.moveTo, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /** One task's record, for its name in a panel. */
    task: query({
      args: { workflow: v.string(), task: v.string(), sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const maybeTask = Option.fromNullOr(await ctx.runQuery(componentOf(args.workflow).tasks.get, { task: args.task }));
        if (Option.isNone(maybeTask)) return;
        const { stepRuns, ...task } = maybeTask.value;
        return { ...task, stepRuns: stepRuns.map(memberRun) };
      },
    }),
  };
};
