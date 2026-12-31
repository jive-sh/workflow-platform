import {
  createFunctionHandle,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type FunctionHandle,
  type GenericMutationCtx,
  type GenericQueryCtx,
} from "convex/server";
import { compareValues, type ObjectType, v } from "convex/values";
import { Array as Arr, Option, Predicate, Schema, Struct } from "effect";
import { isOrganizationSessionToken, isSameSessionToken } from "../session";
import { budgetOfStepKind, computeWorker, inputPlacesOf, warmKeepingOf, type Budgets, type WorkflowGraph } from "../graph";
import { allows, declaredResource, resourcesOf } from "../graph-reads";
import { isTrue, optionalField } from "../optional-field";
import { PLATFORM_VERSION } from "../platform-version";
import { graphHashOf } from "../registration-summary";
import { isAssigned } from "./assignment";
import {
  boundMachines,
  type ComputeLauncherInput,
  type CreatedMount,
  type CreateWorker,
  type ExistingWorker,
  type FingerprintedMachine,
  type LauncherComponent,
  type Requirement,
} from "./bindings";
import { workerNameOf } from "./command";
import { componentFunction } from "./component-function";
import { MACHINE_BATCH, warmSessionDeadline } from "./machine";
import { findStartHold, isFailedMachine, keptOutputOf, type StartHold } from "./start-failures";
import { RESULT_GRACE_MS, workflowHolder, type Launch, type LauncherModel } from "./tables";

export type { ComputeLauncherInput, WorkerRequest } from "./bindings";

const continuation = {
  workflow: v.string(),
  after: v.optional(v.string()),
  refreshOnly: v.optional(v.boolean()),
  // Re-read all reservations before starting. Stop this turn if the last batch was rejected.
  startsAfter: v.optional(v.number()),
};
// The live reservation array crosses a Convex component boundary.
const MAX_RESERVATIONS = 8192;
/** What a warm machine sends with each call about its own launch: its worker id and its current session. */
const machineCall = { worker: v.string(), sessionToken: v.string() };

type Mutation = GenericMutationCtx<LauncherModel>;
type Query = GenericQueryCtx<LauncherModel>;
const launches = async (ctx: Query) => [
  ...(await ctx.db
    .query("computeLaunches")
    .withIndex("by_state", (q) => q.eq("state", "starting"))
    .take(MAX_RESERVATIONS)),
  ...(await ctx.db
    .query("computeLaunches")
    .withIndex("by_state", (q) => q.eq("state", "running"))
    .take(MAX_RESERVATIONS)),
];
const find = async (ctx: Query, worker: string): Promise<Option.Option<Launch>> =>
  Option.fromNullOr(
    await ctx.db
      .query("computeLaunches")
      .withIndex("by_worker", (q) => q.eq("worker", worker))
      .unique(),
  );

/** A text that is there and not empty. */
const named = (maybeText: Option.Option<string>): Option.Option<string> => Option.filter(maybeText, (text) => text.length > 0);
const isAwaiting = (row: Launch): boolean => isTrue(Option.fromUndefinedOr(row.awaitingCreate));
const isDraining = (row: Launch): boolean => isTrue(Option.fromUndefinedOr(row.draining));
const isUnconfirmed = (row: Launch): boolean => isTrue(Option.fromUndefinedOr(row.cleanupUnconfirmed));
const resultOf = (row: Launch): Option.Option<string> => Option.fromUndefinedOr(row.result);
const neverStarted = (row: Launch): boolean => Option.exists(resultOf(row), (result) => result.startsWith("not started:"));
/** Whether an ended machine's output may still be read. */
const isPastGrace = (row: Launch): boolean => Date.now() >= row.deadline + RESULT_GRACE_MS;
const isOf = (row: Launch, organization: string): boolean =>
  Option.exists(Option.fromUndefinedOr(row.receipt), (receipt) => receipt.organization === organization);
const isOfWorkflow = (row: Launch, workflow: string): boolean => Option.contains(Option.fromNullOr(row.workflow), workflow);
/**
 * The owner the connector keeps with a launch's machine, from the launch's own row, and only when it is its workflow's:
 * none for a row of no workflow, or one holding any other owner, such as a person's.
 */
const ownerOf = (row: Launch): Option.Option<string> =>
  Option.filter(Option.map(named(Option.fromNullOr(row.workflow)), workflowHolder), (owner) => owner === row.holder);
const isMountedAt = (row: Launch, mount: string): boolean => Option.exists(Option.fromUndefinedOr(row.assignment), (assignment) => assignment.mount === mount);
/** The value a caller has made sure is there. */
const present = <Value>(maybeValue: Option.Option<Value>, what: string): Value =>
  Option.getOrThrowWith(maybeValue, () => new Error(`the launcher lost ${what}`));

const isLive = (maybeJob: Option.Option<{ readonly state: { readonly kind: string } }>): boolean =>
  Option.exists(maybeJob, ({ state }) => state.kind === "pending" || state.kind === "inProgress");

/** An exit code as a row keeps it: null when there is none. */
const encodeExit = Schema.encodeSync(Schema.Struct({ exitCode: Schema.OptionFromNullOr(Schema.Number) }));
/** An index position after a row's workflow, which rows of the first launcher have as null. */
const encodeAfterWorkflow = Schema.encodeSync(Schema.Tuple([Schema.Literal("workflow"), Schema.OptionFromNullOr(Schema.String)]));
/** The value a field has in a row without it. */
const ABSENT = Schema.encodeSync(Schema.Tuple([Schema.OptionFromUndefinedOr(Schema.Never)]))([Option.none()]);

/**
 * What a connector's action answers, read no further than the launcher acts on it. An answer that names no worker where it
 * must is an error of the connector's, and fails the action.
 */
const Answer = Schema.Struct({ status: Schema.optionalKey(Schema.Unknown), reason: Schema.OptionFromOptionalNullOr(Schema.Unknown) });
const answerOf = Schema.decodeUnknownSync(Answer);
const Named = Schema.Struct({
  resource: Schema.Struct({
    id: Schema.optionalKey(Schema.Unknown),
    pool: Schema.optionalKey(Schema.Unknown),
    state: Schema.optionalKey(Schema.Unknown),
    exitCode: Schema.optionalKey(Schema.Unknown),
    output: Schema.optionalKey(Schema.Unknown),
  }),
});
const resourceOf = (answer: unknown) => Schema.decodeUnknownSync(Named)(answer).resource;

/** How many of a workflow's newest launches in one state a hold is read from. */
const HOLD_READS = 64;

const WAKE_INTERVAL_MS = 60_000;
/**
 * How often a wake also claims each workflow that keeps one machine warm with no task waiting (`keepWarm: always`): a
 * budget raised from 0, a pause lifted or a binding made enqueues nothing a wake would find.
 */
const ALWAYS_CHECK_MS = 5 * 60_000;
/**
 * Whether a wake at `now` is the one that checks: the first whose last `WAKE_INTERVAL_MS` holds a multiple of
 * `ALWAYS_CHECK_MS`. Wakes are at least that far apart, so no two check for the same one; one that runs late can leave a
 * multiple to the next, `ALWAYS_CHECK_MS` later. Pure.
 */
const isAlwaysCheckDue = (now: number): boolean => Math.floor(now / ALWAYS_CHECK_MS) !== Math.floor((now - WAKE_INTERVAL_MS) / ALWAYS_CHECK_MS);
const scheduleWake = async (ctx: Mutation, module: string) => {
  const generation = crypto.randomUUID();
  const job = await ctx.scheduler.runAfter(WAKE_INTERVAL_MS, makeFunctionReference<"mutation">(`${module}:wake`), { generation });
  return { module, generation, job };
};
const findSchedule = async (ctx: Mutation, module: string) =>
  Option.fromNullOr(
    await ctx.db
      .query("computeSchedules")
      .withIndex("by_module", (q) => q.eq("module", module))
      .unique(),
  );

/** Call in the installation's activation transaction after binding resources and registering the workflows. */
export async function activateComputeScheduler(ctx: Mutation, { module }: { module: string }) {
  const maybeSchedule = await findSchedule(ctx, module);
  if (Option.isNone(maybeSchedule)) {
    await ctx.db.insert("computeSchedules", await scheduleWake(ctx, module));
    return;
  }
  const schedule = maybeSchedule.value;
  if (isLive(Option.fromNullOr(await ctx.db.system.get(schedule.job)))) return;
  await ctx.db.replace(schedule._id, await scheduleWake(ctx, module));
}

/** Whether a step runs on a machine. */
const hasMachine = (step: WorkflowGraph["steps"][number]): boolean => Option.isSome(Option.fromUndefinedOr(step.machine));

/**
 * Whether no machine step of a registered workflow has room: each budget its machine steps count against is 0, so a claim
 * can start nothing. Pure.
 */
const hasNoMachineRoom = (registered: { readonly graph: Pick<WorkflowGraph, "steps">; readonly budgets: Budgets }): boolean =>
  registered.graph.steps.every((step) => {
    const budget = budgetOfStepKind(step.kind);
    return !hasMachine(step) || budget === "none" || registered.budgets[budget] <= 0;
  });

/**
 * Whether the registration summary already shows that no machine step has room, for the graph this server installs, so
 * a claim that could only start machines stops before reading the row's graph. A summary that shows room, or that is of
 * another graph, decides nothing: the row is read and checked as before. A stale one only puts a start off until the
 * next registration rewrites it.
 */
const summaryShowsNoMachineRoom = async (
  ctx: Pick<Mutation, "runQuery">,
  { definition, component }: { readonly definition: { readonly name: string; readonly graph: WorkflowGraph }; readonly component: LauncherComponent },
): Promise<boolean> => {
  const maybeSummary = Option.fromNullOr(await ctx.runQuery(component.workflows.registrationSummary, { workflow: definition.name }));
  if (Option.isNone(maybeSummary) || maybeSummary.value.graphHash !== graphHashOf(definition.graph)) return false;
  return hasNoMachineRoom({ graph: definition.graph, budgets: maybeSummary.value.budgets });
};

/** An installed workflow's component. A reference answers every name it is asked for, so there is nothing in it to check. */
const isLauncherComponent = (value: unknown): value is LauncherComponent => Predicate.isNotNullish(value);
const isBound = (requirement: Requirement): requirement is Extract<Requirement, { status: "bound" }> => requirement.status === "bound";
/** A claim's yes to one create: the connector's function and the filesystems as it is asked to mount them, IDs included. */
const isCreation = (value: unknown): value is { readonly createBound: FunctionHandle<"action", CreateWorker>; readonly mounts: ReadonlyArray<CreatedMount> } =>
  Predicate.hasProperty(value, "createBound") && Predicate.hasProperty(value, "mounts");
const isHandle = (value: unknown): value is FunctionHandle<"action", ExistingWorker> => typeof value === "string";

/**
 * The organization exports these six functions from its existing internal launcher module.
 * Reservations and scheduled work commit together. Provider actions run outside the transaction.
 */
export function computeLauncherFunctions(input: ComputeLauncherInput) {
  const { organization, mount } = input;
  const maybeScopedPool = input.maybeWorkerScopedPool;
  if (Option.exists(maybeScopedPool, (pool) => !pool.trim() || /[/*]/.test(pool))) throw new Error("invalid worker pool scope");
  const inScope = (id: string) =>
    Option.match(maybeScopedPool, {
      onNone: () => true,
      onSome: (pool) => id.startsWith(pool + "/") && /^[^/*]+\/[^/*]+$/.test(id),
    });
  const installed = new Map(input.workflows.map((definition) => [definition.name, definition]));
  /** The way an installed workflow keeps its machines warm; none for one that removes them once nothing waits, or isn't installed. */
  const warmKeepingOfWorkflow = (workflow: string) => Option.flatMap(Option.fromUndefinedOr(installed.get(workflow)), ({ graph }) => warmKeepingOf(graph));
  const isWarm = (workflow: string): boolean => Option.isSome(warmKeepingOfWorkflow(workflow));
  /**
   * The compute connector's three functions for workflow machines, which only this launcher calls: `createBound` with the
   * machine a step is assigned, `getBound` and `removeBound` with what the launch's own row names.
   */
  const workerFunctions = {
    createBound: componentFunction<"action">(input.components, { mount, module: "workers", name: "createBound" }),
    getBound: componentFunction<"action">(input.components, { mount, module: "workers", name: "getBound" }),
    removeBound: componentFunction<"action">(input.components, { mount, module: "workers", name: "removeBound" }),
  };
  /** Whether a machine is still the one its step would be given now: same organization, owner, receipt and fingerprint. */
  const isCurrentAssignment = (
    row: Launch,
    current: { readonly byStep: ReadonlyMap<string, FingerprintedMachine>; readonly runnable: ReadonlySet<string> },
  ): boolean =>
    Option.exists(
      named(Option.fromUndefinedOr(row.step)),
      (step) =>
        isOf(row, organization) &&
        Option.isSome(ownerOf(row)) &&
        current.runnable.has(step) &&
        isAssigned(row, mount, Option.fromUndefinedOr(current.byStep.get(step))),
    );
  // The components are references made as they are asked for, so none can be found by its name among an object's own.
  const componentOf = (workflow: string) => Option.filter(Option.fromUndefinedOr(input.components[workflow]), isLauncherComponent);
  const declared = input.workflows.filter((definition) => definition.graph.steps.some((step) => Option.isSome(Option.fromUndefinedOr(step.machine))));
  for (const definition of declared) {
    if (Option.isNone(componentOf(definition.name))) throw new Error(`no installed workflow component for ${definition.name}`);
  }
  type Declared = (typeof declared)[number];
  /** A declared workflow's machine steps, each with the places it takes its tasks from in the graph this server installs. */
  const machineStepsOf = ({ graph }: Declared) => graph.steps.filter(hasMachine).map(({ id }) => ({ step: id, places: [...inputPlacesOf(graph, id)] }));
  /** Whether the organization bound a worker resource that one of a declared workflow's machine steps may run on. */
  const hasBoundMachines = ({ graph }: Declared, requirements: ReadonlyArray<Requirement>): boolean =>
    graph.steps.some(
      (step) =>
        hasMachine(step) &&
        resourcesOf(step).some(
          (resource) =>
            Option.exists(declaredResource(graph, resource), (declaration) => allows(declaration, { ...computeWorker, permission: "run" })) &&
            requirements.some((requirement) => requirement.name === resource && isBound(requirement)),
        ),
    );
  const launch = makeFunctionReference<"action">(`${input.module}:launch`);
  const claim = makeFunctionReference<"mutation", Record<string, unknown>, unknown>(`${input.module}:claim`);
  const settle = makeFunctionReference<"mutation", Record<string, unknown>, unknown>(`${input.module}:settle`);
  const launchedNames = makeFunctionReference<"query", Record<string, never>, string[]>(`${input.module}:launched`);
  const launchedRow = makeFunctionReference<"query", { worker: string }, Parameters<typeof Option.fromNullOr<Launch>>[0]>(`${input.module}:launched`);
  const workerAction = makeFunctionReference<"action">(`${input.module}:worker`);

  /**
   * The connector function a launch's machine is read or removed through, decided from the launch's own row alone: a row of
   * this installation, organization and pool, with a receipt naming the function it was started with, and its workflow's
   * owner. Neither the workflow's declaration nor its binding now is asked, so a machine whose workflow was removed or
   * rebound is still read and removed: a missed removal is a machine that keeps costing money.
   */
  const workerOperation = async (row: Launch, operation: "getBound" | "removeBound"): Promise<Option.Option<string>> => {
    const maybeReceipt = Option.fromUndefinedOr(row.receipt);
    if (
      Option.isNone(maybeReceipt) ||
      Option.isNone(ownerOf(row)) ||
      !isMountedAt(row, mount) ||
      isAwaiting(row) ||
      isUnconfirmed(row) ||
      !inScope(row.worker) ||
      !isOf(row, organization)
    )
      return Option.none();
    if (row.state === "ended" && (operation === "removeBound" || neverStarted(row) || isPastGrace(row))) return Option.none();
    const handle: string = await createFunctionHandle(workerFunctions[operation]);
    return Option.liftPredicate(handle, (one) => one === maybeReceipt.value[operation]);
  };

  /** Whether a launch's worker has taken any run of its workflow. */
  const hasTaken = (ctx: Mutation, input: { readonly component: LauncherComponent; readonly workflow: string; readonly row: Launch }) =>
    ctx.runQuery(input.component.worker.hasTaken, { workflow: input.workflow, worker: `compute:${input.row.worker}` });

  /**
   * What a launch's first result adds to its row: for a machine that failed before taking any task, that it did and the end
   * of its output, with session tokens removed; nothing for any other end, nor for a machine of a workflow no longer
   * installed, whose component may be gone and whose steps are never started again.
   */
  const startFailureOf = async (ctx: Mutation, input: { readonly row: Launch; readonly result: string; readonly maybeOutput: Option.Option<string> }) => {
    const { row } = input;
    if (!isFailedMachine(input.result)) return {};
    const maybeWorkflow = Option.filter(named(Option.fromNullOr(row.workflow)), (workflow) => installed.has(workflow));
    const maybeOwned = Option.all({ workflow: maybeWorkflow, component: Option.flatMap(maybeWorkflow, componentOf) });
    if (Option.isNone(maybeOwned) || (await hasTaken(ctx, { ...maybeOwned.value, row }))) return {};
    return { endedBeforeTask: true, ...optionalField("output", Option.flatMap(input.maybeOutput, keptOutputOf)) };
  };

  /**
   * The held steps of a workflow, each with when its next machine may start: those whose last machines with the fingerprint
   * and platform version they would be given now all ended before taking a task, unless one of them still running has
   * since taken one.
   */
  const startHoldsOf = async (
    ctx: Mutation,
    input: { readonly workflow: string; readonly component: LauncherComponent; readonly byStep: ReadonlyMap<string, FingerprintedMachine> },
  ): Promise<ReadonlyMap<string, StartHold>> => {
    const { workflow, component } = input;
    const holds = new Map<string, StartHold>();
    if (input.byStep.size === 0) return holds;
    const ofState = (state: Launch["state"]) =>
      ctx.db
        .query("computeLaunches")
        .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", state))
        .order("desc")
        .take(HOLD_READS);
    const ended = await ofState("ended");
    for (const [step, { identity }] of input.byStep) {
      const maybeHold = findStartHold(ended, { step, identity, platformVersion: PLATFORM_VERSION });
      if (Option.isNone(maybeHold)) continue;
      const live = [...(await ofState("starting")), ...(await ofState("running"))].filter((row) => Option.contains(Option.fromUndefinedOr(row.step), step));
      const taken = await Promise.all(live.map((row) => hasTaken(ctx, { workflow, component, row })));
      if (!taken.includes(true)) holds.set(step, maybeHold.value);
    }
    return holds;
  };

  /**
   * What a workflow's machines may be now. For a claim that only starts machines (`startsOnly`: none of the workflow's is
   * starting or running), none as soon as its registration shows that no machine step has room in its budget: that one read
   * is all an idle workflow at a budget of 0 costs, such as one that keeps a machine warm only while its organization says.
   */
  const resolve = async (ctx: Mutation, workflow: string, { startsOnly }: { readonly startsOnly: boolean }) => {
    const maybeInstalled = Option.all({ definition: Option.fromUndefinedOr(installed.get(workflow)), component: componentOf(workflow) });
    if (Option.isNone(maybeInstalled)) return Option.none();
    const { definition, component } = maybeInstalled.value;
    if (startsOnly && (await summaryShowsNoMachineRoom(ctx, { definition, component }))) return Option.none();
    const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow }));
    if (Option.isNone(maybeRegistered) || (startsOnly && hasNoMachineRoom(maybeRegistered.value))) return Option.none();
    const { resources } = input;
    const machines = await boundMachines({
      definition,
      maybeRegistered,
      mount,
      maybeScopedPool,
      // The app verifies that this installation and pool are active on each read.
      requirements: await resources.requirementsFor(ctx, workflow),
      holdAgents: definition.graph.steps.some((step) => step.kind === "agent") && (await input.readSpendingLimit(ctx)).holds,
      maybeModelAvailable: Option.some(async (names, bound) => Option.isSome(await resources.findAvailableModel(ctx, names, bound))),
      maybeModelChoiceAvailable: Option.some((group, bound) => resources.modelChoiceAvailable(ctx, workflow, group, bound)),
    });
    /** The steps whose machine the organization lets run on its binding now. */
    const runnable = new Set<string>();
    for (const [step, machine] of machines.byStep) {
      if (await resources.mayRunMachine(ctx, { workflow, step, resource: machine.resource, permission: "run", binding: machine.binding })) runnable.add(step);
    }
    // A held step starts nothing until its next try, `always` included; then one machine of it at a time.
    const holds = await startHoldsOf(ctx, { workflow, component, byStep: machines.byStep });
    const isWaiting = (step: string) => Option.exists(Option.fromUndefinedOr(holds.get(step)), ({ nextTryAt }) => Date.now() < nextTryAt);
    const available = machines.available.map((one) => ({ ...one, steps: one.steps.filter((step) => runnable.has(step) && !isWaiting(step)) }));
    return Option.some({ component, available, byStep: machines.byStep, runnable, retrying: new Set(holds.keys()) });
  };

  /**
   * The launch a machine calls about, with its workflow, when the session it presents is that launch's current one: the
   * organization's token for the launch's worker, workflow and deadline. None for a launch that has ended or is still
   * being dispatched, is of another installation or pool, or whose deadline has moved since the session was made.
   */
  const findOwnLaunch = async (ctx: Query, args: { readonly worker: string; readonly sessionToken: string }) => {
    if (!inScope(args.worker)) return Option.none<{ row: Launch; workflow: string }>();
    const maybeOwned = Option.flatMap(
      Option.filter(await find(ctx, args.worker), (row) => row.state !== "ended" && !isAwaiting(row) && isOf(row, organization) && isMountedAt(row, mount)),
      (row) => Option.map(named(Option.fromNullOr(row.workflow)), (workflow) => ({ row, workflow })),
    );
    if (Option.isNone(maybeOwned)) return maybeOwned;
    const { row, workflow } = maybeOwned.value;
    const expected = await input.getWorkerSessionToken({ organization, worker: row.worker, workflow, expiresAt: row.deadline });
    return (await isSameSessionToken(args.sessionToken, expected)) ? maybeOwned : Option.none<{ row: Launch; workflow: string }>();
  };

  /** The workflows with a machine starting or running that has a receipt; an installation removed since still owns every machine it started. */
  const liveWorkflowsOf = async (ctx: Query): Promise<ReadonlySet<string>> => {
    const names = new Set<string>();
    for (const state of ["starting", "running"] as const) {
      let maybeLast = Option.none<Launch>();
      for (;;) {
        maybeLast = Option.fromNullOr(
          await ctx.db
            .query("computeLaunches")
            .withIndex("by_state_workflow", (q) => {
              const prefix = q.eq("state", state);
              return Option.match(maybeLast, {
                onNone: () => prefix,
                onSome: (last) => prefix.gt(...encodeAfterWorkflow(["workflow", Option.fromNullOr(last.workflow)])),
              });
            })
            .filter((q) => q.neq(q.field("receipt"), ...ABSENT))
            .first(),
        );
        if (Option.isNone(maybeLast)) break;
        for (const name of Option.toArray(Option.fromNullOr(maybeLast.value.workflow))) names.add(name);
      }
    }
    return names;
  };

  /**
   * Whether a wake claims a declared workflow with no machine starting or running: once a task waits for one of its machine
   * steps and the organization bound a worker resource for them, or, in each `ALWAYS_CHECK_MS`, when it keeps one machine
   * warm with no task waiting. An idle workflow costs only the component's empty index reads (`worker.hasMachineWork`).
   */
  const wantsClaim = async (ctx: Mutation, definition: Declared, { alwaysCheckDue }: { readonly alwaysCheckDue: boolean }): Promise<boolean> => {
    if (alwaysCheckDue && Option.exists(warmKeepingOf(definition.graph), ({ kind }) => kind === "always")) return true;
    const component = present(componentOf(definition.name), `the component of ${definition.name}`);
    if (!(await ctx.runQuery(component.worker.hasMachineWork, { workflow: definition.name, steps: machineStepsOf(definition) }))) return false;
    return hasBoundMachines(definition, await input.resources.requirementsFor(ctx, definition.name));
  };

  /**
   * The workflows a wake claims, in the order a full turn claims them: each with a machine starting or running, which the
   * claim refreshes, reads and removes, and each declared one `wantsClaim` answers for. One whose check fails is claimed, as
   * a full turn claims it.
   */
  const workflowsToClaim = async (ctx: Mutation): Promise<ReadonlyArray<string>> => {
    const live = await liveWorkflowsOf(ctx);
    const alwaysCheckDue = isAlwaysCheckDue(Date.now());
    const names = new Set<string>();
    for (const definition of declared) {
      if (live.has(definition.name) || (await wantsClaim(ctx, definition, { alwaysCheckDue }).catch(() => true))) names.add(definition.name);
    }
    for (const name of live) names.add(name);
    return [...names];
  };

  return {
    wake: internalMutationGeneric({
      args: { generation: v.string() },
      handler: async (ctx: Mutation, { generation }) => {
        const maybeSchedule = Option.filter(await findSchedule(ctx, input.module), (schedule) => schedule.generation === generation);
        if (Option.isNone(maybeSchedule)) return;
        // Advance the generation and enqueue the turn atomically. A failed action cannot stop the clock.
        await ctx.db.replace(maybeSchedule.value._id, await scheduleWake(ctx, input.module));
        let maybeWorkflows = Option.none<ReadonlyArray<string>>();
        try {
          maybeWorkflows = Option.some(await workflowsToClaim(ctx));
        } catch {
          // Neither can a failed check: the turn then claims every workflow, as a full turn does.
        }
        if (Option.exists(maybeWorkflows, (workflows) => workflows.length === 0)) return;
        const turn = Option.match(maybeWorkflows, { onNone: () => ({}), onSome: (workflows) => ({ workflows: [...workflows] }) });
        await ctx.scheduler.runAfter(0, launch, turn);
      },
    }),

    /** A turn: one claim of each workflow in `workflows`, of each `launched` names when there are none, or of `resume`'s page. */
    launch: internalActionGeneric({
      args: { resume: v.optional(v.object(continuation)), workflows: v.optional(v.array(v.string())) },
      handler: async (ctx, args) => {
        const maybeResume = Option.fromUndefinedOr(args.resume);
        const maybeWorkflows = Option.fromUndefinedOr(args.workflows);
        const namesOf = async () => (Option.isSome(maybeWorkflows) ? maybeWorkflows.value : await ctx.runQuery(launchedNames, {}));
        const pages: ReadonlyArray<ObjectType<typeof continuation>> = Option.isSome(maybeResume)
          ? [maybeResume.value]
          : (await namesOf()).map((workflow) => ({ workflow }));
        const turns: unknown[] = [];
        for (const page of pages) {
          const { workflow } = page;
          try {
            turns.push(await ctx.runMutation(claim, page));
          } catch {
            // A failed claim rolls back scheduled cleanup too. A broken fallback is local to this workflow.
            try {
              await ctx.runMutation(claim, { ...Struct.pick(page, ["workflow", "after"]), refreshOnly: true });
              turns.push({ workflow, status: "claim failed" });
            } catch {
              turns.push({ workflow, status: "claim and refresh failed" });
            }
          }
        }
        return turns;
      },
    }),

    launched: internalQueryGeneric({
      args: { worker: v.optional(v.string()), active: v.optional(v.boolean()) },
      handler: async (ctx: Query, args) => {
        if (isTrue(Option.fromUndefinedOr(args.active))) return launches(ctx);
        const maybeWorker = Option.fromUndefinedOr(args.worker);
        if (Option.isSome(maybeWorker)) {
          const maybeRow = await find(ctx, maybeWorker.value);
          if (Option.isNone(maybeRow)) return;
          return maybeRow.value;
        }
        // A full turn claims every declared workflow, and every one with a live machine.
        return [...new Set([...declared.map((definition) => definition.name), ...(await liveWorkflowsOf(ctx))])];
      },
    }),

    claim: internalMutationGeneric({
      args: {
        ...continuation,
        beforeCreate: v.optional(v.string()),
        beforeWorkerAction: v.optional(
          v.object({
            launch: v.id("computeLaunches"),
            operation: v.union(v.literal("getBound"), v.literal("removeBound")),
          }),
        ),
      },
      handler: async (ctx: Mutation, args) => {
        const { workflow } = args;
        const maybeWorkerAction = Option.fromUndefinedOr(args.beforeWorkerAction);
        if (Option.isSome(maybeWorkerAction)) {
          const { launch: id, operation } = maybeWorkerAction.value;
          const maybeRow = Option.filter(Option.fromNullOr(await ctx.db.get(id)), (row) => isOfWorkflow(row, workflow));
          const maybeHandle = Option.isNone(maybeRow) ? Option.none() : await workerOperation(maybeRow.value, operation);
          if (Option.isNone(maybeHandle)) return;
          return maybeHandle.value;
        }
        const now = Date.now();
        const refreshOnly = isTrue(Option.fromUndefinedOr(args.refreshOnly));
        const maybeAfter = Option.fromUndefinedOr(args.after);
        const maybeStartsAfter = Option.fromUndefinedOr(args.startsAfter);
        const maybeToCreate = Option.fromUndefinedOr(args.beforeCreate);
        const maybeReservation = Option.isNone(maybeToCreate) ? Option.none<Launch>() : Option.filter(await find(ctx, maybeToCreate.value), isAwaiting);
        if (Option.isSome(maybeToCreate)) {
          if (Option.isNone(maybeReservation)) return;
          const row = maybeReservation.value;
          if (
            row.state !== "starting" ||
            isDraining(row) ||
            Option.isSome(resultOf(row)) ||
            now >= row.deadline ||
            !isOfWorkflow(row, workflow) ||
            !isOf(row, organization) ||
            !isMountedAt(row, mount) ||
            !inScope(row.worker)
          )
            return false;
        }
        const starting = Option.isSome(maybeStartsAfter) || Option.isSome(maybeReservation);
        // Refresh pages only read their own IDs. The worker key stays stable across starting -> running.
        // Admission needs the complete set of reservations.
        const limit = starting ? MAX_RESERVATIONS : MACHINE_BATCH;
        const active: Launch[] = [];
        for (const state of ["starting", "running"] as const) {
          active.push(
            ...(await ctx.db
              .query("computeLaunches")
              .withIndex("by_workflow_state_worker", (q) => {
                const prefix = q.eq("workflow", workflow).eq("state", state);
                return Option.match(maybeAfter, { onNone: () => prefix, onSome: (after) => prefix.gt("worker", after) });
              })
              .take(limit + 1)),
          );
        }
        active.sort((a, b) => compareValues(a.worker, b.worker));
        const moreRows = active.length > limit;
        if (starting && moreRows) throw new Error("Too many reservations for one component call");
        active.length = Math.min(active.length, limit);
        const refreshPage = !starting && (moreRows || Option.isSome(maybeAfter));
        // An unexpected live row without a receipt fences this workflow until
        // cutover completes. It never enters demand, dispatch or refresh.
        const live = active.filter((row) => Option.isSome(Option.fromUndefinedOr(row.receipt)) && inScope(row.worker));
        const fenced = live.length !== active.length;
        const starts: Array<FingerprintedMachine & { step: string }> = [];
        let moreStarts = false;
        let drain: string[] = [];
        const startsOnly = active.length === 0 && !starting;
        const maybeCurrent = !refreshOnly && (!fenced || live.length > 0) ? await resolve(ctx, workflow, { startsOnly }) : Option.none();
        if (Option.isSome(maybeCurrent)) {
          const { component, available, byStep, retrying } = maybeCurrent.value;
          const currentAssignment = (row: Launch) => isCurrentAssignment(row, maybeCurrent.value);
          if (Option.isSome(maybeReservation)) {
            if (!currentAssignment(maybeReservation.value)) return false;
            live.sort((a, b) => a._creationTime - b._creationTime || compareValues(a.worker, b.worker));
          }
          const demand = await ctx.runMutation(component.worker.machineDemand, {
            ...optionalField(
              "confirm",
              Option.map(maybeReservation, ({ worker }) => worker),
            ),
            workflow,
            available: fenced || refreshPage ? [] : available,
            refreshOnly: refreshPage,
            live: live.map((row) => ({
              worker: row.worker,
              resource: Option.getOrElse(Option.fromNullOr(row.resource), () => ""),
              ...optionalField("step", Option.fromUndefinedOr(row.step)),
              ...(Option.isSome(maybeReservation) && isAwaiting(row) ? { proposed: true } : {}),
              draining: isDraining(row) || !currentAssignment(row),
            })),
          });
          if (Option.isSome(maybeReservation)) {
            const reservation = maybeReservation.value;
            const maybeConfirmed = Option.filter(named(Option.fromUndefinedOr(reservation.step)), (step) => Option.contains(Arr.head(demand.start), step));
            const maybeReceipt = Option.fromUndefinedOr(reservation.receipt);
            if (Option.isNone(maybeConfirmed) || Option.isNone(maybeReceipt)) return false;
            // The confirmed step's machine now, the one `currentAssignment` compared the reservation with above.
            const { mounts } = present(Option.fromUndefinedOr(byStep.get(maybeConfirmed.value)), "a confirmed step's machine");
            const receipt = maybeReceipt.value;
            if (
              receipt.getBound !== (await createFunctionHandle(workerFunctions.getBound)) ||
              receipt.removeBound !== (await createFunctionHandle(workerFunctions.removeBound))
            )
              return false;
            const createBound = await createFunctionHandle(workerFunctions.createBound);
            await ctx.db.replace(reservation._id, Struct.omit(reservation, ["awaitingCreate"]));
            return { createBound, mounts };
          }
          // A retry page has no starts or drain decisions. Resume with a bounded
          // refresh, even when this page was reached from a start continuation.
          if (demand.more && !demand.start.length) {
            await ctx.scheduler.runAfter(0, launch, { resume: { workflow } });
            return { workflow, started: [], drain: [], refreshed: 0 };
          }
          /** Whether a held step whose next try has come already has its one machine, live or started in this turn. */
          const isTrying = (step: string) =>
            retrying.has(step) &&
            (starts.some((one) => one.step === step) || live.some((row) => Option.contains(Option.fromUndefinedOr(row.step), step) && !isDraining(row)));
          for (const step of demand.start) {
            if (isTrying(step)) continue;
            const machine = present(Option.fromUndefinedOr(byStep.get(step)), `the machine of step ${step}`);
            starts.push({ ...machine, step });
          }
          moreStarts = demand.more;
          drain = demand.drain;
        }
        if (Option.isSome(maybeReservation)) return false;
        let refreshed = 0;
        const drainingWorkers = new Set(drain);
        // A workflow the organization no longer installs takes no task again, so each of its machines is removed now.
        const isRemovedWorkflow = !installed.has(workflow);
        // After the paged refresh, only the full admission pass knows which
        // idle workers are surplus. Mark one batch and recompute any remainder.
        const targets = starting ? live.filter((row) => !isDraining(row) && drainingWorkers.has(row.worker)) : live;
        if (targets.length > MACHINE_BATCH) await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: 0 } });
        for (const row of targets.slice(0, MACHINE_BATCH)) {
          if (isUnconfirmed(row) && now < row.deadline) continue;
          const maybeJob = Option.fromUndefinedOr(row.job);
          const isBusy = Option.isSome(maybeJob) && isLive(Option.fromNullOr(await ctx.db.system.get(maybeJob.value)));
          const draining = isDraining(row) || drainingWorkers.has(row.worker) || now >= row.deadline || isRemovedWorkflow;
          if (isBusy) {
            if (draining && !isDraining(row)) await ctx.db.patch(row._id, { draining: true });
            continue;
          }
          const next = await ctx.scheduler.runAfter(0, workerAction, { worker: row.worker, operation: "refresh" });
          await ctx.db.patch(row._id, { job: next, ...(draining ? { draining: true } : {}) });
          refreshed++;
        }
        if (moreRows) {
          const { worker: after } = present(Arr.last(active), "the last machine of a page");
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, after, refreshOnly } });
        } else if (refreshPage && !refreshOnly) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: 0 } });
        }
        if (Option.exists(maybeStartsAfter, (startsAfter) => live.length < startsAfter)) return { workflow, status: "capacity changed" };
        const started: string[] = [];
        for (const { resource, step, pool, connection, machine, module, identity } of starts) {
          if (live.length + started.length >= MAX_RESERVATIONS) break;
          const name = workerNameOf({ workflow, unique: crypto.randomUUID() });
          const worker = `${pool}/${name}`;
          if (Option.isSome(await find(ctx, worker))) throw new Error("machine identifier already claimed");
          const receipt = {
            organization,
            pool,
            getBound: await createFunctionHandle(workerFunctions.getBound),
            removeBound: await createFunctionHandle(workerFunctions.removeBound),
          };
          const job = await ctx.scheduler.runAfter(0, workerAction, { worker, operation: "start" });
          await ctx.db.insert("computeLaunches", {
            workflow,
            resource,
            step,
            receipt,
            assignment: { mount, module, machine, identity, platformVersion: PLATFORM_VERSION },
            worker,
            connection,
            // The machine's owner at the connector, read back for every get and remove (`ownerOf`).
            holder: workflowHolder(workflow),
            job,
            awaitingCreate: true,
            state: "starting",
            startedAt: now,
            // A warm machine has no fixed lifetime: its session reaches past one task's limit, and it renews it between tasks.
            deadline: isWarm(workflow) ? warmSessionDeadline({ now, timeoutSeconds: machine.timeoutSeconds }) : now + machine.timeoutSeconds * 1000,
          });
          started.push(worker);
        }
        if (moreStarts && started.length && targets.length <= MACHINE_BATCH) {
          await ctx.scheduler.runAfter(0, launch, { resume: { workflow, startsAfter: live.length + started.length } });
        }
        return { workflow, started, drain, refreshed };
      },
    }),

    worker: internalActionGeneric({
      args: { worker: v.string(), operation: v.optional(v.union(v.literal("start"), v.literal("refresh"))) },
      handler: async (ctx, args) => {
        const { worker } = args;
        const maybeOperation = Option.fromUndefinedOr(args.operation);
        const isRead = Option.isNone(maybeOperation);
        const isStart = Option.contains(maybeOperation, "start");
        if (!inScope(worker)) return { status: "refused", reason: "worker outside connector scope" };
        const maybeRow = Option.fromNullOr(await ctx.runQuery(launchedRow, { worker }));
        if (Option.isNone(maybeRow)) return { status: "missing" };
        const row = maybeRow.value;
        const { connection, deadline } = row;
        const maybeOwned = Option.all({
          receipt: Option.fromUndefinedOr(row.receipt),
          workflow: named(Option.fromNullOr(row.workflow)),
          resource: named(Option.fromNullOr(row.resource)),
          owner: ownerOf(row),
        });
        if (Option.isNone(maybeOwned)) return { status: "refused", reason: "missing workflow worker receipt" };
        const { receipt, workflow, resource, owner } = maybeOwned.value;
        const maybeAssignment = Option.fromUndefinedOr(row.assignment);
        if (receipt.organization !== organization || Option.exists(maybeAssignment, (assignment) => assignment.mount !== mount)) {
          return { status: "refused", reason: "receipt belongs to another installation" };
        }
        const id = receipt.pool;
        const name = worker.slice(id.length + 1);
        if (!id || !name || worker !== `${id}/${name}` || /[/*]/.test(id) || /[/*]/.test(name)) return { status: "refused", reason: "invalid worker receipt" };
        const lookup: ExistingWorker = { connection, organization, id, owner, worker };
        /** Whether an answer names another worker than the one asked for. */
        const isAnother = (answer: unknown) => {
          const answered = resourceOf(answer);
          return answered.id !== worker || answered.pool !== id;
        };
        if (isRead && row.state === "ended" && (neverStarted(row) || isPastGrace(row))) return { status: "missing" };
        if (!isRead && row.state === "ended") return { status: "ended" };
        if (isStart && !isAwaiting(row)) return { status: "already dispatched" };
        if (isStart && !isDraining(row) && Date.now() < deadline) {
          const maybeClaim = Option.all({ assignment: maybeAssignment, step: named(Option.fromUndefinedOr(row.step)) });
          if (Option.isNone(maybeClaim) || maybeClaim.value.assignment.machine.filesystems.some((entry) => !inScope(entry.filesystem))) {
            throw new Error("worker does not match claim");
          }
          const { assignment, step } = maybeClaim.value;
          const maybeAddresses = Option.all({
            siteUrl: named(input.findOrganizationSiteUrl()),
            url: named(Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"])),
          });
          if (Option.isNone(maybeAddresses)) throw new Error("missing organization addresses");
          const { siteUrl, url } = maybeAddresses.value;
          const token = await input.getWorkerSessionToken({ organization, worker, workflow, expiresAt: deadline });
          if (!isOrganizationSessionToken(token)) throw new Error("Invalid compute session.");
          const warm = isWarm(workflow);
          const environment = {
            JIVE_ORGANIZATION_URL: url,
            JIVE_ORGANIZATION_SITE_URL: siteUrl,
            JIVE_WORKER_MODULE: input.workerModule,
            JIVE_ORG_SESSION_TOKEN: token,
            JIVE_WORKER_ID: worker,
            JIVE_WORKFLOW: workflow,
            JIVE_WORKFLOW_MODULE: assignment.module,
            JIVE_COMPUTE_RESOURCE: resource,
            JIVE_COMPUTE_STEP: step,
            // The version the machine installs (`machineCommand`) and its worker checks it runs: the one this server runs. A
            // reservation made by another version is refused before creation, as one whose assignment changed.
            JIVE_PLATFORM_VERSION: PLATFORM_VERSION,
            // A warm machine renews its session and watches for tasks through this module's `renew` and `waiting`.
            ...(warm ? { JIVE_LAUNCHER_MODULE: input.module, JIVE_SESSION_EXPIRES_AT: String(deadline) } : {}),
          };
          // A warm machine runs until it is removed, so the connector is given no timeout for it.
          const machine = warm ? Struct.omit(assignment.machine, ["timeoutSeconds"]) : assignment.machine;
          // This is the last database transaction before the external action. Never retry an ambiguous create.
          const maybeAnswered = Option.fromNullishOr(await ctx.runMutation(claim, { workflow, beforeCreate: worker }).catch(() => false));
          // A concurrent dispatch consumed the reservation. It alone owns settlement.
          if (Option.isNone(maybeAnswered)) return { status: "already dispatched" };
          const maybeAllowed = Option.liftPredicate(maybeAnswered.value, isCreation);
          if (Option.isNone(maybeAllowed) || Date.now() >= deadline) {
            await ctx.runMutation(settle, { worker, result: "not started: assignment unavailable", ended: true, pendingOnly: Option.isNone(maybeAllowed) });
            return { status: "refused" };
          }
          const { createBound, mounts } = maybeAllowed.value;
          // The filesystems the claim confirmed, each with its binding's immutable ID: the assignment's, which keeps none.
          const create: CreateWorker = { connection, organization, id, owner, spec: { ...machine, filesystems: [...mounts], pool: id, name, environment } };
          const answer: unknown = await ctx.runAction(createBound, create);
          const { status, reason: maybeReason } = answerOf(answer);
          if (status === "ready" && isAnother(answer)) {
            await ctx.runMutation(settle, { worker, result: "worker receipt mismatch", ended: false });
            return { status: "refused", reason: "unexpected provider worker" };
          }
          if (status !== "ready" && status !== "inProgress") {
            await ctx.runMutation(settle, { worker, result: `not started: ${String(Option.getOrElse(maybeReason, () => status))}`, ended: true });
          }
          return { status };
        }
        if (isAwaiting(row)) {
          if (!isRead) await ctx.runMutation(settle, { worker, result: "not started: dispatch interrupted", ended: true, pendingOnly: true });
          return { status: "missing" };
        }
        const authorize = async (operation: "getBound" | "removeBound") =>
          Option.liftPredicate(await ctx.runMutation(claim, { workflow, beforeWorkerAction: { launch: row._id, operation } }), isHandle);
        const delegateCleanup = async () => {
          if (row.state !== "ended") await ctx.runMutation(settle, { worker, ended: false, cleanupUnconfirmed: true });
          return { status: "refused", reason: "worker permission unavailable" };
        };
        if (isUnconfirmed(row)) return delegateCleanup();
        const maybeGetBound = await authorize("getBound");
        if (Option.isNone(maybeGetBound)) return delegateCleanup();
        const answer: unknown = await ctx.runAction(maybeGetBound.value, lookup).catch((error: unknown) => {
          if (isRead || (!isDraining(row) && Date.now() < deadline)) throw error;
          // A broken result read must not prevent deletion after expiry or drain.
          return { status: "unavailable" };
        });
        const { status } = answerOf(answer);
        if (status === "found" && isAnother(answer)) {
          return { status: "refused", reason: "unexpected provider worker" };
        }
        if (status === "refused") return delegateCleanup();
        if (isRead) return answer;
        if (status === "missing") {
          await ctx.runMutation(settle, { worker, result: "missing at the connector", ended: true });
          return answer;
        }
        const maybeFound = status === "found" ? Option.some(resourceOf(answer)) : Option.none();
        const maybeEnd = Option.filter(maybeFound, ({ state }) => state === "succeeded" || state === "failed" || state === "timedOut");
        if (Option.isSome(maybeEnd) || isDraining(row) || Date.now() >= deadline) {
          const result = Option.match(maybeEnd, { onNone: () => (Date.now() >= deadline ? "past its deadline" : "removed"), onSome: ({ state }) => state });
          const exit = Option.match(maybeEnd, {
            onNone: () => ({}),
            onSome: (found) => ({
              ...Struct.pick(found, ["exitCode"]),
              ...optionalField("output", Option.filter(Option.fromUndefinedOr(found.output), Predicate.isString)),
            }),
          });
          if (Option.isSome(maybeEnd)) await ctx.runMutation(settle, { worker, result, ...exit, ended: false });
          // Reading a result may span a rebind. Check the named permission again before deletion.
          const maybeRemoveBound = await authorize("removeBound");
          if (Option.isNone(maybeRemoveBound)) return delegateCleanup();
          const removed: unknown = await ctx.runAction(maybeRemoveBound.value, lookup);
          const removal = answerOf(removed).status;
          if (removal === "refused") return delegateCleanup();
          if (removal === "removed" || removal === "missing") {
            await ctx.runMutation(settle, { worker, result, ...exit, ended: true });
          }
          return removed;
        }
        if (Option.exists(maybeFound, ({ state }) => state === "running")) await ctx.runMutation(settle, { worker, ended: false });
        return { status };
      },
    }),

    /**
     * A warm machine's new session, for its launch only: called by the machine itself between tasks, with the session it
     * has. Refused once its launch is draining, ended or past its deadline, once its workflow no longer keeps machines warm
     * or isn't installed, and once its assignment, binding or permission is no longer the one its step would be given
     * now. A renewal moves the launch's deadline, which ends the old session at once.
     */
    renew: mutationGeneric({
      args: machineCall,
      returns: v.union(
        v.object({ status: v.literal("renewed"), sessionToken: v.string(), expiresAt: v.number() }),
        v.object({ status: v.literal("refused"), reason: v.string() }),
      ),
      handler: async (ctx: Mutation, args) => {
        const refused = (reason: string) => ({ status: "refused" as const, reason });
        const maybeOwn = await findOwnLaunch(ctx, args);
        if (Option.isNone(maybeOwn)) return refused("no live launch has this session");
        const { row, workflow } = maybeOwn.value;
        const now = Date.now();
        if (isDraining(row) || isUnconfirmed(row) || Option.isSome(resultOf(row)) || now >= row.deadline) return refused("the launch is ending");
        if (!isWarm(workflow)) return refused("the workflow keeps no machine warm");
        const maybeCurrent = await resolve(ctx, workflow, { startsOnly: false });
        if (Option.isNone(maybeCurrent) || !isCurrentAssignment(row, maybeCurrent.value)) return refused("the launch's assignment changed");
        const { machine } = present(Option.fromUndefinedOr(row.assignment), "an assigned launch's machine");
        const expiresAt = warmSessionDeadline({ now, timeoutSeconds: machine.timeoutSeconds });
        await ctx.db.patch(row._id, { deadline: expiresAt });
        const sessionToken = await input.getWorkerSessionToken({ organization, worker: row.worker, workflow, expiresAt });
        if (!isOrganizationSessionToken(sessionToken)) throw new Error("Invalid compute session.");
        return { status: "renewed" as const, sessionToken, expiresAt };
      },
    }),

    /**
     * What a warm machine watches between tasks, as a live query: `stop` once its launch should end (draining, ended, past
     * its deadline, its workflow no longer warm or installed), and otherwise what decides whether its step could take a
     * task (`worker.waiting` of its workflow's component). A session that isn't this launch's current one is answered
     * `stop` too, and learns nothing else.
     */
    waiting: queryGeneric({
      args: machineCall,
      returns: v.union(
        v.object({ status: v.literal("stop") }),
        v.object({
          status: v.literal("waiting"),
          paused: v.boolean(),
          heads: v.array(v.string()),
          running: v.number(),
          limit: v.number(),
          inProgress: v.optional(v.number()),
        }),
      ),
      handler: async (ctx: Query, args) => {
        const stop = { status: "stop" as const };
        const maybeOwn = await findOwnLaunch(ctx, args);
        if (Option.isNone(maybeOwn)) return stop;
        const { row, workflow } = maybeOwn.value;
        if (isDraining(row) || isUnconfirmed(row) || Option.isSome(resultOf(row)) || Date.now() >= row.deadline || !isWarm(workflow)) return stop;
        const maybeAsked = Option.all({ component: componentOf(workflow), step: named(Option.fromUndefinedOr(row.step)) });
        if (Option.isNone(maybeAsked)) return stop;
        const { component, step } = maybeAsked.value;
        const maybeAnswer = Option.fromNullOr(await ctx.runQuery(component.worker.waiting, { workflow, step }));
        if (Option.isNone(maybeAnswer)) return stop;
        return { status: "waiting" as const, ...maybeAnswer.value };
      },
    }),

    settle: internalMutationGeneric({
      args: {
        worker: v.string(),
        result: v.optional(v.string()),
        exitCode: v.optional(v.union(v.number(), v.null())),
        /** The end of the machine's output, as the connector answered it. */
        output: v.optional(v.string()),
        ended: v.boolean(),
        pendingOnly: v.optional(v.boolean()),
        cleanupUnconfirmed: v.optional(v.boolean()),
      },
      handler: async (ctx: Mutation, args) => {
        if (!inScope(args.worker)) return;
        const maybeRow = Option.filter(await find(ctx, args.worker), (row) => Option.isSome(Option.fromUndefinedOr(row.receipt)) && row.state !== "ended");
        if (Option.isNone(maybeRow)) return;
        const row = maybeRow.value;
        if (isTrue(Option.fromUndefinedOr(args.pendingOnly)) && !isAwaiting(row)) return;
        const maybeKept = resultOf(row);
        if (isTrue(Option.fromUndefinedOr(args.cleanupUnconfirmed)) || isUnconfirmed(row)) {
          // Retain the reservation and keep acquired-run authentication valid until
          // token expiry. Neither refusal nor expiry proves the worker was deleted.
          const now = Date.now();
          await ctx.db.patch(row._id, {
            draining: true,
            cleanupUnconfirmed: true,
            ...(now >= row.deadline
              ? {
                  state: "ended" as const,
                  endedAt: now,
                  result: Option.getOrElse(maybeKept, () => "expired with connector cleanup unconfirmed"),
                  ...encodeExit({ exitCode: Option.fromNullishOr(row.exitCode) }),
                }
              : {}),
          });
          return;
        }
        const maybeResult = Option.fromUndefinedOr(args.result);
        if (Option.isNone(maybeResult)) {
          if (row.state === "starting") await ctx.db.patch(row._id, { state: "running" });
          return;
        }
        // The first result stays: what comes after it is the launcher's own cleaning up.
        const reported = Option.isSome(maybeKept)
          ? {}
          : {
              result: maybeResult.value,
              ...encodeExit({ exitCode: Option.fromNullishOr(args.exitCode) }),
              ...(await startFailureOf(ctx, { row, result: maybeResult.value, maybeOutput: Option.fromUndefinedOr(args.output) })),
            };
        if (args.ended) await ctx.db.replace(row._id, { ...Struct.omit(row, ["awaitingCreate"]), state: "ended", endedAt: Date.now(), ...reported });
        else await ctx.db.patch(row._id, { draining: true, ...reported });
      },
    }),
  };
}
