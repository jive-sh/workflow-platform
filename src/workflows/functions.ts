import {
  createFunctionHandle,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
  type ActionBuilder,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { compareValues, ConvexError, v, type ObjectType } from "convex/values";
import { Array as Arr, Option, Record, Result, Schema, Struct } from "effect";
import { affinityBranchValidator } from "../affinity-branch";
import { eventMapperOf } from "../definition/workflow";
import type { BoundRunnerGroup } from "../runner-groups";
import type { WorkerFunctionReference } from "../worker-access/settings";
import {
  budgetsValidator,
  findEntryStep,
  generativeResourceNames,
  outsideFailureValidator,
  parentRefValidator,
  placeRefValidator,
  resumableEndsOf,
  runAnswerValidator,
  stepMeasurementsValidator,
  taskFileValidator,
  workforceHooksValidator,
  type WorkflowGraph,
} from "../graph";
import * as SpendingLimit from "../spending-limit";
import { deliverResourceEventResultValidator, resourceEventEnvelopeValidator, type DeliverResourceEventResult } from "../resource-events";
import { requireWorkflowPerson, type AuthorizeWorkflowPerson, type WorkflowAuthCtx } from "./access";
import { workflowsPaused } from "./admission";
import { findGroup } from "./declarations";
import { WORKFLOW_FUNCTIONS_MODULE } from "./install";
import { workflowInstallation, type WorkflowInstallation, type WorkflowModel } from "./installation";
import { findPackage, readInstalledOverview, type OrganizationWorkflow } from "./installed";
import { groupsOf, permittedOffers } from "./model-offers";
import { checkWorkflowNeeds, workflowNeedsInput, workflowNeedsResult } from "./needs";
import { keyClaimResult } from "./component-validators";
import { keyClaimArguments, otherTasks, otherWriteValidator } from "./other-tasks";
import { admitPoolWorkArgs, admitPoolWorkResult, admitWorkflowPoolTasks, runnerGroupLookupOf } from "./pool-admission";
import { resourceBindingArgs, resourceBindingValidator, resourceRequirementWithUseValidator, unboundResourceValidator } from "./resources";
import { callResourceArguments, resourceOfRunArguments, runResourceCaller, runResourceReader, type FindConnectorResourceFunction } from "./run-resources";
import { readSpendingLimit, recordSpendingReading, spendingReadArgs } from "./spending-limit";
import { whyEarlierTurnWaitsInSubWorkflowStep } from "./sub-workflow-turns";
import { modelReportArguments, modelReporter, takeArguments, taskTaker } from "./take";
import { readTakeableSteps, takeableSteps, waitingArguments } from "./waiting";
import { encodedTaskFields } from "./task-fields";
import { buildStepTelemetryMetrics, stepTelemetryEventValidator, type EmitStepTelemetry } from "./telemetry";
import { deleteReleasedTranscripts, type TranscriptFileModel } from "./transcripts";

const query: QueryBuilder<WorkflowModel, "public"> = queryGeneric;
const mutation: MutationBuilder<WorkflowModel, "public"> = mutationGeneric;
const internalQuery: QueryBuilder<WorkflowModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<WorkflowModel, "internal"> = internalMutationGeneric;
const internalAction: ActionBuilder<WorkflowModel, "internal"> = internalActionGeneric;
/** For `releaseFiles`, which deletes the organization's records of the files its workers stored. */
const fileMutation: MutationBuilder<TranscriptFileModel, "internal"> = internalMutationGeneric;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/** How many sub-workflow tasks one transaction makes: each costs two component calls, about 50 ms each on a loaded machine. */
const SUB_WORKFLOW_TASKS_PER_TRANSACTION = 5;

/** The hooks a workflow's component schedules in the organization's workflow functions module. */
type WorkflowHook = "startSubWorkflowTasks" | "subWorkflowTaskEnded" | "timerTurnDue" | "releaseFiles" | "admitPoolWork";
const registerOneArguments = { workflow: v.string(), hooks: workforceHooksValidator };
/** The provider and type a deploy's binding may name, to say which declaration it means. */
const namedDeclaration = { provider: v.optional(v.string()), type: v.optional(v.string()) };
export const modelGroupsArguments = { workflow: v.string(), sessionToken: v.string() };

/** A workflow's budget limits as `budgets` answers them: null for one not registered. */
const encodeBudgets = Schema.encodeSync(Schema.Struct({ budgets: Schema.OptionFromNullOr(Schema.Struct({ agents: Schema.Number, cpu: Schema.Number })) }));

/** What a registration that was refused says: a `ConvexError`'s tag and message, or an error's message. */
const Refusal = Schema.Struct({ data: Schema.Struct({ tag: Schema.String, message: Schema.String }) });
const Failure = Schema.Struct({ message: Schema.String });
const describeRefusal = (error: unknown): string =>
  Option.getOrElse(
    Option.orElse(
      Option.map(Schema.decodeUnknownOption(Refusal)(error), ({ data }) => `${data.tag}: ${data.message}`),
      () => Option.map(Schema.decodeUnknownOption(Failure)(error), ({ message }) => message),
    ),
    () => "it failed without saying why",
  );

/**
 * Each sub-workflow step that names a workflow missing from the organization's list, as "step S of W runs X". Such a
 * step could never hand its tasks on, so registration is refused.
 */
const subWorkflowsNotInstalled = (workflows: ReadonlyArray<OrganizationWorkflow>): ReadonlyArray<string> => {
  const names = new Set(workflows.map((workflow) => workflow.name));
  return workflows.flatMap(({ name, graph }) =>
    graph.steps.flatMap((step) =>
      Arr.fromOption(
        Option.map(
          Option.filter(Option.fromUndefinedOr(step.workflow), (sub) => !names.has(sub.name)),
          (sub) => `step ${step.id} of ${name} runs ${sub.name}`,
        ),
      ),
    ),
  );
};
const hasTimer = (graph: WorkflowGraph): boolean => graph.events.some(({ kind }) => kind === "timer");
const runsSubWorkflows = (graph: WorkflowGraph): boolean => graph.steps.some((step) => Option.isSome(Option.fromUndefinedOr(step.workflow)));

/**
 * What an organization that says nothing else gives its workflow functions: the `workflows` module, no step
 * telemetry, no worker pool enqueue reference, and no runner group bindings. Spread it first:
 * `{ ...WORKFLOW_FUNCTIONS_DEFAULTS, … }`.
 */
export const WORKFLOW_FUNCTIONS_DEFAULTS: Pick<
  WorkflowFunctionsInput,
  "workflowModule" | "maybeEmitStepTelemetry" | "maybeWorkerPoolEnqueue" | "runnerGroupBindings"
> = {
  workflowModule: WORKFLOW_FUNCTIONS_MODULE,
  maybeEmitStepTelemetry: Option.none(),
  maybeWorkerPoolEnqueue: Option.none(),
  runnerGroupBindings: [],
};

export interface WorkflowFunctionsInput extends WorkflowInstallation {
  /** Who may read the organization's workflows (any member) and change their bindings (an owner); a worker's or a CI job's token must be refused. */
  readonly authorizePerson: AuthorizeWorkflowPerson;
  /** The organization's one rule for which connector function a caller may call (`ConnectorResourceFunction`), applied to a run's resource call. */
  readonly findResourceFunction: FindConnectorResourceFunction;
  /** The app module that exports these functions, where `register` finds the hooks it hands each component. */
  readonly workflowModule: string;
  /** Optional fail-open observability sink for step wait-time and execution-time metrics. */
  readonly maybeEmitStepTelemetry: Option.Option<EmitStepTelemetry>;
  /**
   * Optional internal mutation reference to `workerPool:enqueueTask` (e.g.
   * `makeFunctionReference<"mutation">("workerPool:enqueueTask")`). With `Option.none()`, no pool tasks are enqueued
   * and the classic `take`/`complete` path is unchanged.
   */
  readonly maybeWorkerPoolEnqueue: Option.Option<WorkerFunctionReference<"mutation">>;
  /**
   * Verified `(workflow, step) -> runnerGroup` bindings produced by `bindWorkflowRunnerGroups` / `bindRunnerGroup`.
   * Bound steps are admitted to `maybeWorkerPoolEnqueue` once engine pause, spending-hold, budget, in-progress, and
   * retry-delay gates permit execution.
   */
  readonly runnerGroupBindings: ReadonlyArray<BoundRunnerGroup>;
}

/**
 * The Convex functions of an organization's workflows, each routed to the component of the workflow it names. The app
 * functions answer a person `authorizePerson` lets in. Runtime operations stay internal, and workers reach the few they
 * may through `workerFunctions`. Task fields are checked against each workflow's task schema here, at the boundary.
 *
 * These functions also carry tasks between workflows. `register` gives every workflow the handles of
 * `startSubWorkflowTasks` and `subWorkflowTaskEnded`, which the app exports from its `workflowModule`. When a task
 * reaches a sub-workflow step, the parent's component schedules `startSubWorkflowTasks`, which creates the child tasks
 * in the sub-workflow's component. When a child ends, its component schedules `subWorkflowTaskEnded`, which tells the
 * parent's component.
 *
 * `workflowNames` is the organization's list of its workflows' names, the one `installWorkflows` installs a component
 * per name from in `convex.config.ts`. `workflows` holds their definitions, and definitions naming other workflows than
 * `workflowNames` are refused (`WorkflowListsDiffer`), so the components and the functions over them never disagree.
 * `components` is the app's `components`, where each one is found under its workflow's name. `inventory` reads the
 * organization's own connectors: a resource is bound to one of their connections, read from them when the binding is
 * checked.
 */
export const workflowFunctions = (input: WorkflowFunctionsInput) => {
  const installation = workflowInstallation(input);
  const runnerGroups = runnerGroupLookupOf(input.runnerGroupBindings);
  const { organization, list, installed, inventory, declarations, resources, models, checkedFields } = installation;
  const { refuseReading, write, claimKey } = otherTasks(installation);
  const take = taskTaker(installation);
  const reportModels = modelReporter(installation);
  const readResourceOfRun = runResourceReader(installation);
  const callResource = runResourceCaller(installation, input);
  const workflowHook = (name: WorkflowHook) => makeFunctionReference<"mutation">(`${input.workflowModule}:${name}`);
  const registerOne = makeFunctionReference<"mutation", ObjectType<typeof registerOneArguments>>(`${input.workflowModule}:registerOne`);
  const member = (ctx: WorkflowAuthCtx, sessionToken: string) => requireWorkflowPerson(ctx, input.authorizePerson, { ownerOnly: false, sessionToken });
  const owner = (ctx: WorkflowAuthCtx, sessionToken: string) => requireWorkflowPerson(ctx, input.authorizePerson, { ownerOnly: true, sessionToken });
  /** Refuses a binding that names a provider or type unless the workflow declares its resource as exactly that. */
  const refuseUnlessDeclaredAs = (workflow: string, named: ObjectType<typeof namedDeclaration> & { readonly resource: string }): void => {
    const maybeProvider = Option.fromUndefinedOr(named.provider);
    const maybeType = Option.fromUndefinedOr(named.type);
    if (Option.isNone(maybeProvider) && Option.isNone(maybeType)) return;
    const isDeclared = Option.exists(
      declarations.findResource(installed(workflow).definition.name, named.resource),
      (declared) => Option.contains(maybeProvider, declared.provider) && Option.contains(maybeType, declared.type),
    );
    if (!isDeclared) throw new Error("Named resource does not match the workflow declaration");
  };
  /** A task's fields with some of them changed, as Convex stores them. */
  const changedFields = (workflow: string, { fields }: { readonly fields: unknown }, changes: unknown) =>
    checkedFields(workflow, Object.assign({}, fields, changes));
  const taskOf = async (ctx: Parameters<typeof refuseReading>[0], { workflow, task }: { readonly workflow: string; readonly task: string }) =>
    Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runQuery(installed(workflow).component.tasks.get, { task })),
      () => new ConvexError({ tag: "TaskNotFound", message: `task ${task} of ${workflow} does not exist` }),
    );

  return {
    /** The organization's installed workflows, for an authorized member of this server. */
    list: query({
      args: { sessionToken: v.string() },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return readInstalledOverview(ctx, list);
      },
    }),
    /** A member reads an installed workflow's declarations and effective bindings. */
    requirements: query({
      args: { workflow: v.string(), sessionToken: v.string() },
      returns: v.array(resourceRequirementWithUseValidator),
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return resources.requirementsWithUse(ctx, installed(args.workflow).definition.name);
      },
    }),
    /** A member previews resource needs, including for a package the organization is considering installing. */
    checkNeeds: query({
      args: { workflows: v.array(workflowNeedsInput), sessionToken: v.string() },
      returns: v.array(workflowNeedsResult),
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        return checkWorkflowNeeds(ctx, inventory, args.workflows);
      },
    }),
    /** An owner binds a resource from the app, which reads no immutable id (`OrganizationResources.bindKeepingPin`). */
    bind: mutation({
      args: { ...resourceBindingArgs, sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        await resources.bindKeepingPin(ctx, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    unbind: mutation({
      args: { workflow: v.string(), resource: v.string(), sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx, args.sessionToken);
        await resources.unbind(ctx, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    /**
     * Registers every installed workflow with the hooks that carry tasks between workflows, each in a transaction of its
     * own, so many workflows never near Convex's one-second limit on one. Refuses, registering none, when a sub-workflow
     * step names a workflow the organization doesn't install. A workflow whose registration is refused (by its own
     * `registerOne`, such as a guard that holds a version change) keeps its old registration and stops no other: every
     * other workflow is registered, and then `register` fails naming each refusal (`WorkflowRegistrationRefused`).
     */
    register: internalAction({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        const missing = subWorkflowsNotInstalled(input.workflows);
        if (missing.length > 0) {
          throw new ConvexError({
            tag: "SubWorkflowNotInstalled",
            message: `${missing.join("; ")}, which this organization does not install; add it to the organization's workflows`,
          });
        }
        const maybeTelemetryHook = Option.isSome(input.maybeEmitStepTelemetry)
          ? await createFunctionHandle(makeFunctionReference<"action">(`${input.workflowModule}:emitStepTelemetry`)).then(
              (handle) => Option.some(handle),
              () => Option.none<string>(),
            )
          : Option.none<string>();
        // An organization built before it exported `releaseFiles` has no such function: its runs' transcripts stay, and nothing is queued for them.
        const maybeReleaseFilesHook = await createFunctionHandle(workflowHook("releaseFiles")).then(
          (handle) => Option.some(handle),
          () => Option.none<string>(),
        );
        const maybeAdmitPoolHook =
          Option.isSome(input.maybeWorkerPoolEnqueue) && runnerGroups.workflows().length > 0
            ? await createFunctionHandle(workflowHook("admitPoolWork")).then(
                (handle) => Option.some(handle),
                () => Option.none<string>(),
              )
            : Option.none<string>();
        const hooks = {
          startSubWorkflowTasks: await createFunctionHandle(workflowHook("startSubWorkflowTasks")),
          subWorkflowTaskEnded: await createFunctionHandle(workflowHook("subWorkflowTaskEnded")),
          ...Record.getSomes({ emitStepTelemetry: maybeTelemetryHook, releaseFiles: maybeReleaseFilesHook }),
        };
        const withTimer = list.some(({ definition }) => hasTimer(definition.graph))
          ? { ...hooks, timerTurnDue: await createFunctionHandle(workflowHook("timerTurnDue")) }
          : hooks;
        const refusals: Array<string> = [];
        for (const {
          definition: { graph },
        } of list) {
          const workflowHooks = {
            ...(hasTimer(graph) ? withTimer : hooks),
            ...Record.getSomes({
              admitPoolWork: Option.filter(maybeAdmitPoolHook, () => runnerGroups.hasWorkflow(graph.name)),
            }),
          };
          try {
            await ctx.runMutation(registerOne, { workflow: graph.name, hooks: workflowHooks });
          } catch (error) {
            // Each registration is its own transaction: a refused one wrote nothing, and the ones after it still register.
            refusals.push(`${graph.name} (${describeRefusal(error)})`);
          }
        }
        if (refusals.length > 0) {
          throw new ConvexError({
            tag: "WorkflowRegistrationRefused",
            message: `${refusals.length} of ${list.length} workflows kept their old registration, and every other one registered: ${refusals.join("; ")}`,
          });
        }
        return answerNull();
      },
    }),
    /** Reads the pause state and registers the component in one transaction, including during a rollout. */
    registerOne: internalMutation({
      args: registerOneArguments,
      returns: v.null(),
      handler: async (ctx, { workflow, hooks }) => {
        const { component, definition } = installed(workflow);
        await ctx.runMutation(component.workflows.register, {
          graph: definition.graph,
          hooks,
          paused: await workflowsPaused(ctx),
          ...Record.getSomes({ review: definition.maybeReview }),
          ...Record.getSomes({ package: findPackage(definition) }),
        });
        return answerNull();
      },
    }),
    /** Deletes the installed workflows with all their tasks and records, each in a transaction of its own. */
    remove: internalAction({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        for (const { component, definition } of list) await ctx.runMutation(component.workflows.remove, { workflow: definition.name });
        return answerNull();
      },
    }),
    setBudgets: internalMutation({
      args: { workflow: v.string(), budgets: budgetsValidator },
      returns: v.null(),
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.workflows.setBudgets, args),
    }),
    /**
     * Binds a resource a workflow declares to one resource (`instance`) of one of the organization's connections. A
     * deployer from before `bindResources` binds with this, one resource at a time.
     */
    bindResource: internalMutation({
      args: { ...resourceBindingValidator.fields, ...namedDeclaration },
      returns: v.null(),
      handler: async (ctx, named) => {
        refuseUnlessDeclaredAs(named.workflow, named);
        await resources.bind(ctx, Struct.omit(named, ["provider", "type"]));
        return answerNull();
      },
    }),
    /**
     * Binds every resource a deploy binds of one workflow in one transaction, their immutable ids checked against all of
     * them together (`OrganizationResources.bindAll`): one binding refused leaves every row as it was.
     */
    bindResources: internalMutation({
      args: { workflow: v.string(), bindings: v.array(v.object({ ...Struct.omit(resourceBindingValidator.fields, ["workflow"]), ...namedDeclaration })) },
      returns: v.null(),
      handler: async (ctx, { workflow, bindings }) => {
        for (const named of bindings) refuseUnlessDeclaredAs(workflow, named);
        await resources.bindAll(ctx, { workflow, bindings: bindings.map((named) => Struct.omit(named, ["provider", "type"])) });
        return answerNull();
      },
    }),
    /** Points every binding on a moved connection at the one it moved to (`OrganizationResources.moveBindings`), answering how many. */
    moveBindings: internalMutation({
      args: { from: v.string(), to: v.string() },
      returns: v.number(),
      handler: (ctx, args) => resources.moveBindings(ctx, args),
    }),
    unbindResource: internalMutation({
      args: { workflow: v.string(), resource: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await resources.unbind(ctx, args);
        return answerNull();
      },
    }),
    /** The connection and instance a run of `step` reaches `resource` on, or why it may not (`OrganizationResources.ofRun`). */
    resourceOfRun: internalQuery({ args: resourceOfRunArguments, handler: readResourceOfRun }),
    /**
     * One resource function of the connector a run's resource is bound to, on the bound resource's immutable id: the
     * worker functions' `resourceCall` calls it once it has checked that the run is the worker's. It refuses a resource
     * the step doesn't list or the organization didn't bind, a function no caller may call (`findResourceFunction`), and
     * whatever the binding's declared permissions don't cover; the connector checks none of it. Answers the connector's
     * own answer, or `{ status: "refused", reason }`.
     */
    callResource: internalAction({ args: callResourceArguments, handler: callResource }),
    /** Every declared resource that is unbound, with why. A workflow with one starts nothing. */
    unboundResources: internalQuery({
      args: {},
      returns: v.array(unboundResourceValidator),
      handler: async (ctx) => [...(await resources.unbound(ctx))],
    }),
    /** One installed workflow's resource declarations and effective bindings on this organization server. */
    resourceRequirements: internalQuery({
      args: { workflow: v.string() },
      returns: v.array(resourceRequirementWithUseValidator),
      handler: (ctx, { workflow }) => resources.requirementsWithUse(ctx, installed(workflow).definition.name),
    }),
    createTask: internalMutation({
      args: {
        workflow: v.string(),
        event: v.optional(v.string()),
        fields: v.any(),
        files: v.optional(v.array(taskFileValidator)),
        affinityBranch: v.optional(affinityBranchValidator),
      },
      returns: v.string(),
      handler: async (ctx, args) => {
        await resources.refuseUnbound(ctx, args.workflow);
        return ctx.runMutation(installed(args.workflow).component.tasks.create, { ...args, fields: checkedFields(args.workflow, args.fields) });
      },
    }),
    /**
     * Delivers a typed resource provider event to a workflow's sourced `task` or `request` start event with atomic
     * deduplication by `(workflow, event, eventId)`. Never throws uncaught for unknown workflows, non-matching event
     * types, unbound resources, or schema-invalid payloads — returns `{ status: "refused", reason }` instead, or
     * `{ status: "ignored" }` when the workflow's event mapper returns `Option.none()`.
     */
    deliverResourceEvent: internalMutation({
      args: {
        workflow: v.string(),
        event: v.string(),
        resourceEvent: resourceEventEnvelopeValidator,
        files: v.optional(v.array(taskFileValidator)),
        affinityBranch: v.optional(affinityBranchValidator),
      },
      returns: deliverResourceEventResultValidator,
      handler: async (ctx, args): Promise<DeliverResourceEventResult> => {
        const maybeInstalled = declarations.findInstalled(args.workflow);
        if (Option.isNone(maybeInstalled)) {
          return { status: "refused", reason: `workflow ${args.workflow} is not installed in this organization` };
        }
        const { component, definition } = maybeInstalled.value;
        if (args.resourceEvent.eventId.trim().length === 0) {
          return { status: "refused", reason: "resourceEvent.eventId must be a non-empty string" };
        }
        if (!Number.isFinite(args.resourceEvent.occurredAt)) {
          return { status: "refused", reason: "resourceEvent.occurredAt must be a finite timestamp" };
        }
        const maybeEvent = Arr.findFirst(definition.graph.events, (candidate) => candidate.id === args.event);
        if (Option.isNone(maybeEvent)) {
          return { status: "refused", reason: `workflow ${args.workflow} has no event ${args.event}` };
        }
        const event = maybeEvent.value;
        if (event.kind !== "task" && event.kind !== "request") {
          return { status: "refused", reason: `event ${args.event} of ${args.workflow} is a ${event.kind} event, not a task or request start event` };
        }
        const maybeSource = Option.fromUndefinedOr(event.source);
        if (Option.isNone(maybeSource)) {
          return { status: "refused", reason: `event ${args.event} of ${args.workflow} has no resource event source` };
        }
        const source = maybeSource.value;
        if (!source.eventTypes.includes(args.resourceEvent.eventType)) {
          return {
            status: "refused",
            reason: `event ${args.event} of ${args.workflow} does not accept resource event type ${args.resourceEvent.eventType}`,
          };
        }
        const maybeDeclaredResource = declarations.findResource(definition.name, source.resource);
        if (
          Option.isSome(maybeDeclaredResource) &&
          (maybeDeclaredResource.value.provider !== args.resourceEvent.provider || maybeDeclaredResource.value.type !== args.resourceEvent.resourceType)
        ) {
          return {
            status: "refused",
            reason: `event ${args.event} of ${args.workflow} expects ${maybeDeclaredResource.value.provider} ${maybeDeclaredResource.value.type} events, not ${args.resourceEvent.provider} ${args.resourceEvent.resourceType}`,
          };
        }
        const maybeMapper = eventMapperOf(definition, event.id);
        let rawFields: Readonly<Record<string, unknown>>;
        if (Option.isSome(maybeMapper)) {
          let maybeMapped: Option.Option<Readonly<Record<string, unknown>>>;
          try {
            maybeMapped = maybeMapper.value(args.resourceEvent);
          } catch (error) {
            return { status: "refused", reason: `event mapper for ${args.workflow}.${args.event} failed: ${describeRefusal(error)}` };
          }
          if (Option.isNone(maybeMapped)) return { status: "ignored" };
          rawFields = maybeMapped.value;
        } else {
          rawFields = args.resourceEvent.payload;
        }
        const encoded = encodedTaskFields({ workflow: definition, fields: rawFields });
        if (Result.isFailure(encoded)) return { status: "refused", reason: encoded.failure };
        const maybeUnbound = await resources.findUnboundReason(ctx, args.workflow);
        if (Option.isSome(maybeUnbound)) return { status: "refused", reason: maybeUnbound.value };
        try {
          return await ctx.runMutation(component.events.deliverResourceEvent, {
            workflow: args.workflow,
            event: event.id,
            eventId: args.resourceEvent.eventId,
            fields: encoded.success,
            occurredAt: args.resourceEvent.occurredAt,
            ...Record.getSomes({ files: Option.fromUndefinedOr(args.files) }),
            ...Record.getSomes({ affinityBranch: Option.fromUndefinedOr(args.affinityBranch) }),
          });
        } catch (error) {
          return { status: "refused", reason: describeRefusal(error) };
        }
      },
    }),
    /** Scheduled by the platform to check organization-wide admission before a timer creates its task. */
    timerTurnDue: internalMutation({
      args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const {
          component: { events },
          definition,
        } = installed(args.workflow);
        const maybeUnbound = await resources.findUnboundReason(ctx, args.workflow);
        if (Option.isSome(maybeUnbound)) return ctx.runMutation(events.refuseTimerTurn, { ...args, reason: maybeUnbound.value });
        const startsAgent = Option.exists(findEntryStep(definition.graph, args.event), ({ kind }) => kind === "agent");
        if (startsAgent && (await readSpendingLimit(ctx)).holds) {
          return ctx.runMutation(events.refuseTimerTurn, { ...args, reason: "the organization's spending limit holds agent steps" });
        }
        const maybeWaits = await whyEarlierTurnWaitsInSubWorkflowStep(ctx, { installed, workflow: args.workflow, event: args.event });
        if (Option.isSome(maybeWaits)) return ctx.runMutation(events.refuseTimerTurn, { ...args, reason: maybeWaits.value });
        return ctx.runMutation(events.startTimerTurn, args);
      },
    }),
    /** Moves these tasks of `workflow` to the front of the queues they wait in, in this order, with `note` as why. */
    moveToFront: internalMutation({
      args: { workflow: v.string(), tasks: v.array(v.string()), note: v.string() },
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.tasks.moveToFront, args),
    }),
    /**
     * Sends a task back through one of its workflow's task or request events, from the end state it stopped at, with
     * `note` as why; `fields`, when given, change some of its fields first.
     */
    requeueTask: internalMutation({
      args: { workflow: v.string(), task: v.string(), event: v.string(), fields: v.optional(v.any()), note: v.string() },
      returns: v.null(),
      handler: async (ctx, { workflow, task, event, fields, note }) => {
        const { tasks } = installed(workflow).component;
        await resources.refuseUnbound(ctx, workflow);
        const current = await taskOf(ctx, { workflow, task });
        const maybeFields = Option.map(Option.fromUndefinedOr<unknown>(fields), (changes) => changedFields(workflow, current, changes));
        return ctx.runMutation(tasks.requeue, { task, event, note, ...Record.getSomes({ fields: maybeFields }) });
      },
    }),
    /** Changes some fields of a task; the rest stay as they were. */
    setTaskFields: internalMutation({
      args: { workflow: v.string(), task: v.string(), fields: v.any() },
      returns: v.null(),
      handler: async (ctx, { workflow, task, fields }) => {
        const current = await taskOf(ctx, { workflow, task });
        return ctx.runMutation(installed(workflow).component.tasks.setFields, { task, fields: changedFields(workflow, current, fields) });
      },
    }),
    task: internalQuery({
      args: { workflow: v.string(), task: v.string() },
      handler: (ctx, { workflow, task }) => ctx.runQuery(installed(workflow).component.tasks.get, { task }),
    }),
    /** Where a task is now, from a fixed few rows however long its history (the component's `tasks.status`); null for no such task. */
    taskStatus: internalQuery({
      args: { workflow: v.string(), task: v.string() },
      handler: (ctx, { workflow, task }) => ctx.runQuery(installed(workflow).component.tasks.status, { task }),
    }),
    /** Activity reads never reserve a slot. Only the reporting account can see its active device snapshots. */
    modelGroups: internalQuery({
      args: modelGroupsArguments,
      handler: async (ctx, args) => {
        const maybeAccount = await member(ctx, args.sessionToken);
        const { workflow } = args;
        const { component, definition } = installed(workflow);
        const local = declarations.workerResources(workflow);
        const names = Object.values(groupsOf(definition.graph)).flatMap(({ choices }) => choices.map(({ resource }) => resource));
        const read = async (reports: ReadonlyArray<WorkflowModel["workerModelReports"]["document"]>) =>
          models.readGroups(ctx, workflow, await resources.boundAmong(ctx, workflow, names), reports);
        if (local.length === 0) return read([]);
        const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow }));
        const maybeCurrent = Option.filter(
          Option.all({ source: findPackage(definition), registered: maybeRegistered }),
          ({ source, registered }) =>
            Option.exists(Option.fromUndefinedOr(registered.package), (one) => compareValues(one, source) === 0) &&
            compareValues(registered.graph, definition.graph) === 0,
        );
        if (Option.isNone(maybeCurrent)) return answerNull();
        const saved = Option.isSome(maybeAccount) ? await models.findReports(ctx, workflow, maybeAccount.value) : [];
        const now = Date.now();
        const live = saved
          .filter(({ expiresAt, version }) => expiresAt > now && version === maybeCurrent.value.source.version)
          .toSorted((a, b) => b.expiresAt - a.expiresAt || (a.device < b.device ? -1 : a.device > b.device ? 1 : 0))
          .map((row) => ({ ...row, offers: permittedOffers(definition.graph, local, row.offers) }));
        return read(live);
      },
    }),
    counts: internalQuery({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        const { workflow } = args;
        const {
          component,
          definition: { graph },
        } = installed(workflow);
        const counts = await ctx.runQuery(component.workflows.counts, args);
        const namesOf = (id: string): ReadonlyArray<string> =>
          Option.getOrElse(
            Option.map(
              Option.filter(declarations.findStep(workflow, id), (step) => Option.isNone(Option.fromUndefinedOr(step.modelGroup))),
              (step) => generativeResourceNames(graph, step),
            ),
            () => [],
          );
        if (Option.isNone(Option.fromUndefinedOr(graph.modelGroups)) && !graph.steps.some(({ id }) => namesOf(id).length > 0)) return counts;
        const local = declarations.workerResources(workflow);
        const requirements = await resources.requirementsFor(ctx, workflow);
        const bound = Object.fromEntries(requirements.flatMap((one) => (one.status === "bound" ? [[one.name, one.binding] as const] : [])));
        const isAllBound = requirements.every((one) => one.status === "bound" || local.includes(one.name));
        const waiting = new Set(counts.lines.filter((line) => line.tasks > 0).map((line) => line.line));
        const isHeld = (await readSpendingLimit(ctx)).holds;
        const blockedReason = "Waiting for model account capacity";
        const steps = await Promise.all(
          counts.steps.map(async (row) => {
            const maybeGroup = Option.flatMap(declarations.findStep(workflow, row.step), (step) => findGroup(graph, step));
            const isQueued = graph.lines.some((line) => "step" in line.to && line.to.step === row.step && waiting.has(line.id));
            if (Option.isSome(maybeGroup)) {
              const group = maybeGroup.value;
              if (!isQueued || (isHeld && group.kind === "agent") || group.choices.some(({ resource }) => local.includes(resource))) return row;
              return Option.isSome(await models.selectModel(ctx, workflow, group, bound, Option.none())) ? row : { ...row, blockedReason };
            }
            const names = namesOf(row.step);
            const instances = Arr.getSomes(names.map((name) => Option.map(Record.get(bound, name), ({ instance }) => instance)));
            if (names.length === 0 || instances.length < names.length) return row;
            const isBlocked = isQueued && isAllBound && !isHeld && Option.isNone(await models.findAvailableModel(ctx, names, bound));
            return { ...row, modelPriority: instances, ...(isBlocked ? { blockedReason } : {}) };
          }),
        );
        return { ...counts, steps };
      },
    }),
    /**
     * Every installed workflow, in install order, for an overview of them all: whether it has agent steps and code steps
     * (which its agent and CPU budgets limit), and, once registered, its version, its tasks queued on lines and in steps,
     * its tasks at each end state and its budgets with what runs on them now. A task waiting at an end state counts only
     * there, never also on the line out of it.
     */
    installedWorkflows: internalQuery({
      args: {},
      handler: (ctx) => readInstalledOverview(ctx, list),
    }),
    /** The tasks at one place of a workflow's diagram (a line, a step or an end state), oldest first, a page at a time. */
    tasksAt: internalQuery({
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.places.tasksAt, args),
    }),
    /**
     * One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`: the newest,
     * up to 10,000 and 8 MiB of them, with `countedSince` only when it left older ones out.
     */
    stepStats: internalQuery({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.steps.stepStats, args),
    }),
    /** The graph a workflow runs now and its `version`, as registered, so a diagram can be matched to the version running. */
    workflow: internalQuery({
      args: { workflow: v.string() },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.workflows.get, args),
    }),
    /**
     * Each installed workflow's budget limits, or null for one not registered, so a worker asks `take` only for steps a
     * budget can admit (`WorkerFunctions.budgets`). It reads each workflow's registration summary, never its graph; the
     * worker's `take` still checks the budgets on the workflow's row.
     */
    budgets: internalQuery({
      args: {},
      handler: async (ctx) => {
        const rows = [];
        for (const {
          component,
          definition: { name },
        } of list) {
          const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.registrationSummary, { workflow: name }));
          rows.push({ workflow: name, ...encodeBudgets({ budgets: Option.map(maybeRegistered, ({ budgets }) => budgets) }) });
        }
        return rows;
      },
    }),
    /** The organization's spending limit against its newest reading (`SpendingLimit`), for the organization's own code. */
    spendingLimit: internalQuery({
      args: {},
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: (ctx) => readSpendingLimit(ctx),
    }),
    /** Records a reading of what the organization has spent, or a read that failed, for the spending limit to judge. */
    recordSpendingReading: internalMutation({
      args: spendingReadArgs,
      returns: v.null(),
      handler: async (ctx, args) => {
        const wasHeld = (await readSpendingLimit(ctx)).holds;
        await recordSpendingReading(ctx, args);
        if (wasHeld && !(await readSpendingLimit(ctx)).holds && Option.isSome(input.maybeWorkerPoolEnqueue)) {
          for (const { definition } of list) {
            const hasBoundAgentStep = runnerGroups
              .stepsOf(definition.name)
              .some(({ step }) => Option.exists(declarations.findStep(definition.name, step), ({ kind }) => kind === "agent"));
            if (hasBoundAgentStep) {
              await ctx.scheduler.runAfter(0, workflowHook("admitPoolWork"), { workflow: definition.name });
            }
          }
        }
        return answerNull();
      },
    }),
    /**
     * Scheduled by a workflow's component (and on spending-hold clearance) to admit runnable tasks of bound runner-group
     * steps into `maybeWorkerPoolEnqueue` in bounded batches while enforcing pause, spending-hold, budget, in-progress,
     * and retry-delay gates.
     */
    admitPoolWork: internalMutation({
      args: admitPoolWorkArgs,
      returns: admitPoolWorkResult,
      handler: (ctx, args) =>
        admitWorkflowPoolTasks(ctx, {
          installation,
          runnerGroups,
          maybeWorkerPoolEnqueue: input.maybeWorkerPoolEnqueue,
          admitPoolWorkRef: workflowHook("admitPoolWork"),
          args,
        }),
    }),
    /**
     * Gives a worker the task that has waited longest in front of any of its steps, across every installed workflow: each
     * component says when its candidate entered its queue, and the oldest is taken, in one transaction. A workflow with an
     * unbound resource is passed over rather than refused, so the others' tasks are still taken. While the organization's
     * spending limit holds, no agent step is given out, so only code steps are taken; a step already running goes on.
     */
    take: internalMutation({
      args: takeArguments,
      handler: async (ctx, args) => {
        const maybeTaken = await take(ctx, args);
        if (Option.isNone(maybeTaken)) return;
        return maybeTaken.value;
      },
    }),
    /**
     * Of the steps a long-lived worker serves, those that could hand out a task now, each with the flows at the head of its
     * queues (`readTakeableSteps`): what a waiting worker watches live (`WorkerFunctions.waiting`) instead of asking `take`
     * on a timer. A step of a workflow not installed or not registered is left out.
     */
    waiting: internalQuery({
      args: waitingArguments,
      returns: takeableSteps,
      handler: (ctx, args) => readTakeableSteps(ctx, list, args.steps),
    }),
    /** Keeps a waiting worker's report of its own models current between takes, as `take` keeps it (`modelReporter`). */
    reportModels: internalMutation({
      args: modelReportArguments,
      returns: v.null(),
      handler: async (ctx, args) => {
        await reportModels(ctx, args);
        return answerNull();
      },
    }),
    complete: internalMutation({
      args: {
        workflow: v.string(),
        run: v.string(),
        endState: v.string(),
        fields: v.optional(v.any()),
        files: v.optional(v.array(taskFileValidator)),
        measurements: v.optional(stepMeasurementsValidator),
        note: v.optional(v.string()),
        /** From a step that syncs a declared item list: every item on it, each checked like a task's fields. */
        listed: v.optional(v.array(v.any())),
        /** Writes to other tasks (`StepOutcome.others`), applied with the run's own result in this one transaction. */
        others: v.optional(v.array(otherWriteValidator)),
      },
      /** Null, or the end state the run's task was withdrawn to while the step ran, so the worker logs the run as withdrawn. */
      returns: runAnswerValidator,
      handler: async (ctx, result) => {
        const own = Struct.omit(result, ["others", "fields", "listed"]);
        const { workflow } = own;
        const skippedOthers = await write(
          ctx,
          own,
          Option.getOrElse(Option.fromUndefinedOr(result.others), () => []),
        );
        return ctx.runMutation(installed(workflow).component.worker.complete, {
          ...own,
          ...Record.getSomes({ fields: Option.map(Option.fromUndefinedOr<unknown>(result.fields), (given) => checkedFields(workflow, given)) }),
          ...Record.getSomes({
            listed: Option.map(Option.fromUndefinedOr(result.listed), (items) => items.map((item: unknown) => checkedFields(workflow, item))),
          }),
          ...(skippedOthers.length > 0 ? { skippedOthers } : {}),
        });
      },
    }),
    /**
     * Tasks of `in` that a running step's run asks for (`Tasks.find`): those whose fields equal `where`, narrowed by
     * `at`, at most `limit`, with their fields, files, notes and place. Refused unless the step's access lists `in`.
     */
    findTasks: internalQuery({
      args: { workflow: v.string(), run: v.string(), in: v.string(), where: v.optional(v.any()), at: v.optional(placeRefValidator), limit: v.number() },
      handler: async (ctx, { workflow, run, in: of, ...wanted }) => {
        await refuseReading(ctx, { workflow, run, of });
        const found = await ctx.runQuery(installed(of).component.tasks.find, { workflow: of, ...wanted });
        return found.map((task) => ({ ...task, workflow: of }));
      },
    }),
    /**
     * Claims a key of a running run's own workflow for its task (`Tasks.claimKey`), in the transaction of the worker's call:
     * the task holds it, or another task does and is there. Refused unless the step's access lists its own workflow in
     * `tasks.write`. A worker reaches it through `workerFunctions`' `claimKey` when the organization exports it.
     */
    claimKey: internalMutation({
      args: keyClaimArguments,
      returns: keyClaimResult,
      handler: (ctx, args) => claimKey(ctx, args),
    }),
    /**
     * A retention pass over every workflow now, or as if at `now` (unix milliseconds): each deletes the records it no
     * longer keeps (`retentionOf`). The same pass runs on its own once a day; this one is for a person or a test.
     */
    prune: internalAction({
      args: { now: v.optional(v.number()) },
      handler: async (ctx, args) => {
        const passes = [];
        for (const {
          component,
          definition: { name },
        } of list)
          passes.push({ workflow: name, ...(await ctx.runAction(component.retention.pruneNow, { workflow: name, ...args })) });
        return passes;
      },
    }),
    /**
     * Scheduled by a workflow's component when retention or `remove` deleted runs whose transcripts it queued: deletes a
     * batch of those stored files, each where the organization's records say a worker stored it for its run's workflow and
     * task (`deleteReleasedTranscripts`), in one transaction, and schedules itself again while more are queued.
     */
    releaseFiles: fileMutation({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        const released = await deleteReleasedTranscripts(ctx, installed(args.workflow).component);
        if (released.more) await ctx.scheduler.runAfter(0, workflowHook("releaseFiles"), args);
        return released;
      },
    }),
    /** One step's runs, newest first, a page at a time, from `since` when given: each with its task, try, times, end, agent, spend and transcripts. */
    stepRuns: internalQuery({
      args: { workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.steps.stepRuns, args),
    }),
    fail: internalMutation({
      args: {
        workflow: v.string(),
        run: v.string(),
        error: v.string(),
        measurements: v.optional(stepMeasurementsValidator),
        outside: v.optional(outsideFailureValidator),
      },
      returns: v.null(),
      handler: (ctx, { workflow, ...failure }) => ctx.runMutation(installed(workflow).component.worker.fail, failure),
    }),
    heartbeat: internalMutation({
      args: { workflow: v.string(), run: v.string(), leaseMs: v.number() },
      /** Null, or the end state the run's task was withdrawn to while the step runs, so the worker stops it. */
      returns: runAnswerValidator,
      handler: (ctx, { workflow, run, leaseMs }) => ctx.runMutation(installed(workflow).component.worker.heartbeat, { run, leaseMs }),
    }),
    /**
     * Scheduled by a parent's component when a task enters a sub-workflow step: creates one task in the sub-workflow's
     * component per entry and records each one's id on the parent. A few entries per transaction, the rest scheduled
     * after them: each entry costs two component calls, and a parent listing every function of a game (2,779 on
     * 2026-11-29) would pass Convex's one-second limit in one, so none would ever be made.
     */
    startSubWorkflowTasks: internalMutation({
      args: {
        parent: v.object({ workflow: v.string(), step: v.string(), task: v.string(), flow: v.string() }),
        workflow: v.string(),
        entries: v.array(v.object({ entryIndex: v.number(), fields: v.any(), files: v.array(taskFileValidator) })),
      },
      returns: v.null(),
      handler: async (ctx, args) => {
        const { workflow, entries } = args;
        const { flow } = args.parent;
        const child = installed(workflow).component;
        const parent = installed(args.parent.workflow).component;
        for (const { entryIndex, fields, files } of entries.slice(0, SUB_WORKFLOW_TASKS_PER_TRANSACTION)) {
          // The sweep schedules a hook again for an entry it thinks lost (`sweepSubWorkflowTasks`). Read in this
          // transaction, the record says whether the first one made the task after all, or the parent has left the step.
          const maybeRecorded = Option.fromNullOr(await ctx.runQuery(parent.tasks.subWorkflowTaskOf, { flow, entryIndex }));
          if (!Option.exists(maybeRecorded, (recorded) => Option.isNone(Option.fromUndefinedOr(recorded.task)))) continue;
          const task = await ctx.runMutation(child.tasks.create, {
            workflow,
            fields: checkedFields(workflow, fields),
            files,
            parent: { ...args.parent, entryIndex },
          });
          await ctx.runMutation(parent.tasks.recordSubWorkflowTask, { flow, entryIndex, task });
        }
        const rest = entries.slice(SUB_WORKFLOW_TASKS_PER_TRANSACTION);
        if (rest.length > 0) await ctx.scheduler.runAfter(0, workflowHook("startSubWorkflowTasks"), { ...args, entries: rest });
        return answerNull();
      },
    }),
    /**
     * Scheduled by a sub-workflow's component when one of its tasks ends: tells the parent's component, which collects
     * its fields or copies the ones it `returns`, and ends its step once every child has ended. A child at an end state
     * one of its change events resumes is parked, not done, so the parent's step waits on and hears of it only when it
     * ends for good.
     */
    subWorkflowTaskEnded: internalMutation({
      args: { parent: parentRefValidator, task: v.string(), workflow: v.string(), endState: v.string(), fields: v.any() },
      returns: v.null(),
      handler: async (ctx, { parent, ...ended }) => {
        if (resumableEndsOf(installed(ended.workflow).definition.graph).has(ended.endState)) return answerNull();
        await ctx.runMutation(installed(parent.workflow).component.tasks.subWorkflowTaskEnded, { ...ended, flow: parent.flow, entryIndex: parent.entryIndex });
        return answerNull();
      },
    }),
    /**
     * Scheduled asynchronously by a workflow component after step wait and execution lifecycle transitions.
     * Converts the event into low-cardinality observability metrics and forwards them through `maybeEmitStepTelemetry`,
     * failing open on any error so observability outages never affect workflow execution.
     */
    emitStepTelemetry: internalAction({
      args: { event: stepTelemetryEventValidator },
      returns: v.null(),
      handler: async (ctx, { event }) => {
        if (Option.isNone(input.maybeEmitStepTelemetry)) return answerNull();
        const batch = buildStepTelemetryMetrics({ organization, event });
        if (batch.metrics.length === 0) return answerNull();
        try {
          await input.maybeEmitStepTelemetry.value(ctx, batch);
        } catch {
          // Telemetry emission must fail open and never fail or block workflow execution.
        }
        return answerNull();
      },
    }),
    /**
     * Sends again what a sub-workflow step lost, in every workflow with one, each in a transaction of its own: an entry
     * whose task a timed-out hook never made, or a fan-out whose next batch was lost (the component's
     * `sweepSubWorkflowSteps`). Only what has waited `olderThanMs` is sent, and nothing is made twice.
     */
    sweepSubWorkflowTasks: internalAction({
      args: { olderThanMs: v.number() },
      returns: v.array(v.object({ workflow: v.string(), restarted: v.number(), continued: v.number() })),
      handler: async (ctx, { olderThanMs }) => {
        const swept = [];
        for (const {
          component,
          definition: { name },
        } of list.filter(({ definition }) => runsSubWorkflows(definition.graph))) {
          swept.push({ workflow: name, ...(await ctx.runMutation(component.tasks.sweepSubWorkflowSteps, { workflow: name, olderThanMs, upTo: 100 })) });
        }
        return swept;
      },
    }),
  };
};
