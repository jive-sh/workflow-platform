import type { FunctionReturnType, GenericMutationCtx } from "convex/server";
import { compareValues, v, type ObjectType } from "convex/values";
import { Array as Arr, Equal, Option, Order, Record } from "effect";
import { gitMirrorRefusalOf } from "../compute/git-mirrors";
import { computeTakeAllowed } from "../compute/tables";
import { isModelAlternative, generativeResourceNames, type WorkflowGraph, type WorkflowPackage } from "../graph";
import { isTrue } from "../optional-field";
import { graphHashOf } from "../registration-summary";
import type { WorkflowComponentApi } from "./component-api";
import { findGroup, resourcesOfStep } from "./declarations";
import type { Installation, WorkflowModel } from "./installation";
import { findPackage, type InstalledWorkflow } from "./installed";
import { modelReport, modelReportOnly, permittedOffers, workerConnectionOf, type ModelReport } from "./model-offers";
import type { FreeModel } from "./models";
import type { ResourceBindings, ResourceRequirement } from "./resources";
import { readSpendingLimit } from "./spending-limit";

export const takeArguments = {
  worker: v.string(),
  steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
  leaseMs: v.number(),
  modelPriority: v.optional(v.boolean()),
  modelGroups: v.optional(v.boolean()),
  /** The worker runs an organization's classifier beside a writer of its own machine (`runsOrganizationClassifierBesideLocalWriter`). */
  organizationClassifierBesideLocalWriter: v.optional(v.boolean()),
  modelReports: v.optional(v.array(modelReport)),
  reportOnly: v.optional(modelReportOnly),
  managed: v.optional(v.boolean()),
};
type Taking = ObjectType<typeof takeArguments>;
type Offered = Taking["steps"][number];
/** What a waiting worker's machine reports of its own models, with no task asked for (`modelReporter`). */
export const modelReportArguments = { worker: v.string(), modelReports: v.array(modelReport) };
type Reporting = ObjectType<typeof modelReportArguments>;
/** What `readReports` reads of a take or a report: `requested` names the workflows a report may be kept for. */
type ReportRequest = Pick<Taking, "worker" | "managed" | "modelGroups" | "modelReports" | "reportOnly"> & { readonly requested: ReadonlySet<string> };
type Context = GenericMutationCtx<WorkflowModel>;
type Taken = NonNullable<FunctionReturnType<WorkflowComponentApi["worker"]["take"]>>;

/** A device reading lasts at most one device access token lifetime. */
const MODEL_REPORT_TTL_MS = 3 * 60_000;
/** Only renew an unchanged report once half of its lifetime has elapsed so concurrent idle polls avoid OCC write conflicts. */
const MODEL_REPORT_REFRESH_BEFORE_MS = MODEL_REPORT_TTL_MS / 2;
/**
 * How often a waiting worker renews its report (`reportModels`): as seldom as keeps it from expiring, with a minute to
 * spare for a slow call. Each renewal finds less than half its lifetime left, so it is written.
 */
export const MODEL_REPORT_RENEW_EVERY_MS = MODEL_REPORT_TTL_MS - 60_000;

const sameReportContent = (existing: Pick<ModelReport, "workflow" | "account" | "device" | "version" | "offers">, incoming: ModelReport): boolean =>
  compareValues(
    { workflow: existing.workflow, account: existing.account, device: existing.device, version: existing.version, offers: existing.offers },
    incoming,
  ) === 0;

/** What a worker's machine said of itself, for each workflow it may take steps of. */
interface Reported {
  readonly reports: ReadonlyMap<string, ModelReport>;
  /** The graph each workflow is still registered with, for a worker of that older version. */
  readonly draining: ReadonlyMap<string, WorkflowGraph>;
}
/** A step the worker may be given a task of now, and the model it would use. */
interface Eligible {
  readonly offered: Offered;
  /** Only a task that is past the workflow's first step. */
  readonly drainOnly: boolean;
  readonly maybeModel: Option.Option<FreeModel>;
}
/** A workflow whose oldest waiting task the worker may take, and when that task entered its queue. */
interface Candidate {
  readonly workflow: InstalledWorkflow;
  readonly enteredAt: number;
  readonly steps: ReadonlyArray<Eligible>;
}

/** What `reportReader` reads of a workflow's registration to decide whether a report is kept for it. */
interface RegisteredForReports {
  readonly maybePackage: Option.Option<WorkflowPackage>;
  /** Whether the workflow is registered with the graph this app has installed. */
  readonly runsInstalledGraph: boolean;
  /** The graph it is registered with, for a worker of an older version that may finish it; read only then. */
  readonly readGraph: () => Promise<WorkflowGraph>;
}
/** How `reportReader` reads a workflow's registration: none for a workflow that isn't registered. */
type ReadRegistration = (ctx: Context, workflow: InstalledWorkflow) => Promise<Option.Option<RegisteredForReports>>;

/** A take's: the workflow's row, which the take itself goes by. */
const readRegisteredRow: ReadRegistration = async (ctx, { component, definition }) =>
  Option.map(Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: definition.name })), (registered) => ({
    maybePackage: Option.fromUndefinedOr(registered.package),
    runsInstalledGraph: compareValues(registered.graph, definition.graph) === 0,
    readGraph: () => Promise.resolve(registered.graph),
  }));

/**
 * A waiting worker's renewal (`modelReporter`): the registration's summary, which leaves out the graph, compared with the
 * installed one by its hash. The graph is read only for a worker of an older version. A report kept on a stale summary
 * gives no work: `take` reads the row.
 */
const readRegistrationSummary: ReadRegistration = async (ctx, { component, definition }) => {
  const maybeSummary = Option.fromNullOr(await ctx.runQuery(component.workflows.registrationSummary, { workflow: definition.name }));
  if (Option.isNone(maybeSummary)) return Option.none();
  return Option.some({
    maybePackage: Option.fromUndefinedOr(maybeSummary.value.package),
    runsInstalledGraph: maybeSummary.value.graphHash === graphHashOf(definition.graph),
    readGraph: async () =>
      Option.getOrThrowWith(
        Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: definition.name })),
        () => new Error(`workflow ${definition.name} has a registration summary and no row`),
      ).graph,
  });
};

const isComputeDevice = (device: string): boolean => device.startsWith("compute:");
const choiceOf = ({ maybeModel }: Eligible) => Option.flatMap(maybeModel, ({ maybeChoice }) => maybeChoice);

/**
 * Keeps what a worker's machine reports of its own models, where it runs the version of the package that is registered,
 * and says which of the workflows it named it may be given steps of: a take's reports, a run's refresh (`reportOnly`), or
 * a waiting worker's renewal (`modelReporter`).
 */
const reportReader =
  ({ installed, declarations, models }: Installation, readRegistration: ReadRegistration) =>
  async (ctx: Context, args: ReportRequest): Promise<Reported> => {
    const reports = new Map<string, ModelReport>();
    const draining = new Map<string, WorkflowGraph>();
    const mayOffer = isTrue(Option.fromUndefinedOr(args.managed)) && isTrue(Option.fromUndefinedOr(args.modelGroups));
    const incoming = Option.getOrElse(Option.fromUndefinedOr(args.modelReports), () => []);
    const maybeRefresh = Option.fromUndefinedOr(args.reportOnly);
    const now = Date.now();
    const observedAt = Option.match(maybeRefresh, { onNone: () => now, onSome: (refresh) => refresh.observedAt });
    const expiresAt = observedAt + MODEL_REPORT_TTL_MS;
    if (Option.isSome(maybeRefresh)) {
      if (!mayOffer || incoming.length !== 1 || !Number.isSafeInteger(observedAt) || observedAt > now || expiresAt <= now) return { reports, draining };
    }
    for (const { workflow, account, device, version, offers } of incoming) {
      if (device !== args.worker || isComputeDevice(device)) continue;
      if (Option.isSome(maybeRefresh) ? maybeRefresh.value.workflow !== workflow : !args.requested.has(workflow)) continue;
      const workflowInstalled = installed(workflow);
      const { component, definition } = workflowInstalled;
      const grants = declarations.workerResources(workflow);
      const maybeRegistered = await readRegistration(ctx, workflowInstalled);
      const maybeKnown = Option.filter(Option.all({ source: findPackage(definition), registered: maybeRegistered }), ({ source, registered }) =>
        Option.exists(
          registered.maybePackage,
          (one) =>
            one.version === version &&
            one.name === source.name &&
            Equal.equals(Option.fromUndefinedOr(one.repository), Option.fromUndefinedOr(source.repository)),
        ),
      );
      if (grants.length === 0 || Option.isNone(maybeKnown)) continue;
      const { source, registered } = maybeKnown.value;
      // While registration is held, a matching old worker can finish its resource-free graph.
      // It receives none of the incoming package's model grants, even when step names coincide.
      if (source.version !== version) {
        const graph = await registered.readGraph();
        const isFree =
          Option.isNone(Option.fromUndefinedOr(graph.modelGroups)) &&
          Option.getOrElse(Option.map(Option.fromUndefinedOr(graph.resources), Record.isEmptyReadonlyRecord), () => true);
        if (isFree && Object.keys(declarations.resourcesOf(workflow)).every((name) => grants.includes(name))) draining.set(workflow, graph);
        continue;
      }
      if (!registered.runsInstalledGraph) continue;
      const report = { workflow, account, device, version, offers: mayOffer ? permittedOffers(definition.graph, grants, offers) : [] };
      reports.set(workflow, report);
      if (!mayOffer) continue;
      const row = { ...report, expiresAt };
      const maybeExisting = await models.findReport(ctx, workflow, account, device);
      if (Option.isSome(maybeRefresh)) {
        if (offers.length === 0 || report.offers.length !== offers.length || Option.isNone(maybeExisting)) continue;
        // A concurrent poll can confirm the existing reading without renewing its lifetime.
        if (maybeExisting.value.version !== version || maybeExisting.value.expiresAt >= expiresAt) continue;
        if (Option.exists(Option.fromUndefinedOr(maybeExisting.value.confirmedAt), (at) => at >= observedAt)) continue;
        const { run } = maybeRefresh.value;
        const maybeClaim = await models.findModelOfRun(ctx, workflow, run);
        if (Option.isNone(maybeClaim) || maybeClaim.value.connection !== workerConnectionOf(report)) continue;
        const claim = maybeClaim.value;
        // A claim can outlive its run. runOf checks the lease for runs with a model choice, even before scheduled cleanup.
        const maybeRun = Option.fromNullOr(await ctx.runQuery(component.worker.runOf, { run }));
        if (Option.isNone(maybeRun) || maybeRun.value.workflow !== workflow || maybeRun.value.status !== "running") continue;
        const maybeChoice = Option.fromUndefinedOr(maybeRun.value.modelChoice);
        const maybeModel = Option.fromUndefinedOr(claim.model);
        if (!Option.exists(maybeChoice, (choice) => choice.resource === claim.resource && Option.contains(maybeModel, choice.model))) continue;
        if (claim.binding.connection !== "worker" || !grants.includes(claim.resource)) continue;
        // Withdrawal stops reports immediately, while the run still holds its model until it ends or its lease expires.
        const maybeTask = Option.fromNullOr(await ctx.runQuery(component.tasks.get, { task: maybeRun.value.task }));
        if (Option.isNone(maybeTask) || maybeTask.value.workflow !== workflow || Option.isSome(Option.fromUndefinedOr(maybeTask.value.withdrawn))) continue;
        await ctx.db.replace(maybeExisting.value._id, row);
      } else if (Option.isNone(maybeExisting)) {
        await ctx.db.insert("workerModelReports", row);
      } else if (!sameReportContent(maybeExisting.value, report) || maybeExisting.value.expiresAt - now <= MODEL_REPORT_REFRESH_BEFORE_MS) {
        await ctx.db.replace(maybeExisting.value._id, row);
      } else {
        // Only a live run can have a delayed refresh. Keep idle polls free of writes.
        for (const claim of await models.workerClaims(ctx, workerConnectionOf(report), grants)) {
          if (claim.workflow !== workflow || claim.binding.connection !== "worker") continue;
          const maybeRun = Option.fromNullOr(await ctx.runQuery(component.worker.runOf, { run: claim.run }));
          if (!Option.exists(maybeRun, (run) => run.workflow === workflow && run.status === "running")) continue;
          await ctx.db.patch(maybeExisting.value._id, { confirmedAt: now });
          break;
        }
      }
    }
    return { reports, draining };
  };

/**
 * Keeps a waiting worker's report of its own models current between its takes (`workflowFunctions`' `reportModels`), as a
 * take would keep it: only for a managed machine with model groups, and only where it runs the registered version.
 */
export const modelReporter = (installation: Installation) => {
  const readReports = reportReader(installation, readRegistrationSummary);
  return async (ctx: Context, { worker, modelReports }: Reporting): Promise<void> => {
    await readReports(ctx, { worker, managed: true, modelGroups: true, modelReports, requested: new Set(modelReports.map(({ workflow }) => workflow)) });
  };
};

/** Gives a worker the task that has waited longest in front of any of its steps (`workflowFunctions`' `take`). */
export const taskTaker = (installation: Installation) => {
  const { organization, installed, declarations, resources, models } = installation;
  const readReports = reportReader(installation, readRegisteredRow);
  /** A task may have waited across a deploy or rebind. A machine's launch is checked again before any queue or model claim. */
  const mayComputeTake = async (ctx: Context, { worker, steps }: Taking): Promise<boolean> => {
    const maybeName = Option.filter(
      Option.map(Arr.head(steps), ({ workflow }) => workflow),
      (name) => name !== "",
    );
    if (Option.isNone(maybeName)) return false;
    const maybePreparation = Option.filter(
      Option.fromNullOr(await ctx.db.query("computePreparation").withIndex("by_creation_time").unique()),
      (one) => one.active && one.organization === organization,
    );
    if (Option.isNone(maybePreparation)) return false;
    const { component, definition } = installed(maybeName.value);
    return computeTakeAllowed({
      db: ctx.db,
      device: worker,
      steps,
      definition,
      maybeWorkerScopedPool: Option.fromUndefinedOr(maybePreparation.value.workerScopedPool),
      maybeRegistered: Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: maybeName.value })),
      requirements: await resources.requirementsFor(ctx, maybeName.value),
    });
  };
  /** What a take asks reads as a report for the workflows of its steps. */
  const reportsOfTake = (ctx: Context, args: Taking): Promise<Reported> =>
    readReports(ctx, { ...args, requested: new Set(args.steps.map(({ workflow }) => workflow)) });

  /** The steps a worker may be given while the organization's spending limit holds: no agent's. */
  const affordable = async (ctx: Context, steps: Taking["steps"], { draining }: Reported): Promise<Taking["steps"]> => {
    const isAgent = ({ workflow, step }: Offered): boolean =>
      Option.getOrElse(Option.fromUndefinedOr(draining.get(workflow)), () => installed(workflow).definition.graph).steps.some(
        ({ id, kind }) => id === step && kind === "agent",
      );
    // Only a take that asks for agent steps reads the limit, so recording a reading never makes a code step's take retry.
    const isHeld = steps.some(isAgent) && (await readSpendingLimit(ctx)).holds;
    return isHeld ? steps.filter((step) => !isAgent(step)) : steps;
  };

  /**
   * Statically filters a step before touching the workflow's component or probing model accounts.
   * Returns `needsModel: true` when the step requires connector/worker model selection once a waiting task exists.
   */
  const classifyStep = (
    args: Taking,
    { reports, draining }: Reported,
    offered: Offered,
  ): Option.Option<{ readonly offered: Offered; readonly drainOnly: boolean; readonly needsModel: boolean }> => {
    const { workflow: name, step: id } = offered;
    const maybeOld = Option.fromUndefinedOr(draining.get(name));
    if (Option.isSome(maybeOld)) {
      const mayDrain = maybeOld.value.steps.some(
        (step) => step.id === id && Option.isNone(Option.fromUndefinedOr(step.machine)) && resourcesOfStep(step).length === 0,
      );
      return mayDrain ? Option.some({ offered, drainOnly: true, needsModel: false }) : Option.none();
    }
    const {
      definition: { graph },
    } = installed(name);
    const maybeReport = Option.fromUndefinedOr(reports.get(name));
    const maybeStep = declarations.findStep(name, id);
    const maybeAdditional = models.findAdditionalModels({
      workflow: name,
      step: id,
      maybeReport,
      runsOrganizationClassifierBesideLocalWriter: isTrue(Option.fromUndefinedOr(args.organizationClassifierBesideLocalWriter)),
    });
    if (Option.isNone(maybeStep) || Option.isNone(maybeAdditional)) return Option.none();
    const step = maybeStep.value;
    if (Option.isSome(Option.fromUndefinedOr(step.modelGroup))) {
      const maybeGroup = findGroup(graph, step);
      if (!isTrue(Option.fromUndefinedOr(args.modelGroups)) || Option.isNone(maybeGroup)) return Option.none();
      return Option.some({ offered, drainOnly: false, needsModel: true });
    }
    const names = generativeResourceNames(graph, step);
    if (names.length === 0) return Option.some({ offered, drainOnly: false, needsModel: false });
    if (!isTrue(Option.fromUndefinedOr(args.modelPriority))) return Option.none();
    return Option.some({ offered, drainOnly: false, needsModel: true });
  };

  /** Selects the model a waiting step may use now, using cached resource bindings for its workflow. */
  const selectModelForStep = async (
    ctx: Context,
    { reports }: Reported,
    offered: Offered,
    boundOfWorkflow: ResourceBindings,
    knownWaiting: boolean,
  ): Promise<Option.Option<Eligible>> => {
    const { workflow: name, step: id } = offered;
    const {
      component,
      definition: { graph },
    } = installed(name);
    const maybeReport = Option.fromUndefinedOr(reports.get(name));
    const maybeStep = declarations.findStep(name, id);
    if (Option.isNone(maybeStep)) return Option.none();
    const step = maybeStep.value;
    const isWaiting = async (): Promise<boolean> =>
      knownWaiting || Option.isSome(Option.fromNullOr(await ctx.runMutation(component.worker.oldestTakeable, { steps: [offered] })));
    const local = declarations.workerResources(name);
    const stepNames = resourcesOfStep(step);
    const boundOfStep: ResourceBindings = Object.fromEntries(
      stepNames.flatMap((resource) =>
        local.includes(resource) ? [] : Option.toArray(Option.map(Record.get(boundOfWorkflow, resource), (binding) => [resource, binding] as const)),
      ),
    );
    const using = (model: FreeModel): Eligible => ({ offered, drainOnly: false, maybeModel: Option.some(model) });
    if (Option.isSome(Option.fromUndefinedOr(step.modelGroup))) {
      const maybeGroup = findGroup(graph, step);
      if (Option.isNone(maybeGroup) || !(await isWaiting())) return Option.none();
      if (!(await models.classifiersBesideGroupReady(ctx, name, id, boundOfStep))) return Option.none();
      return Option.map(await models.selectModel(ctx, name, maybeGroup.value, boundOfStep, maybeReport), using);
    }
    const names = generativeResourceNames(graph, step);
    if (!(await isWaiting())) return Option.none();
    return Option.map(await models.findAvailableModel(ctx, names, boundOfStep), using);
  };

  /** Each workflow's component says when its oldest task entered its queue. A workflow with an unbound resource is passed over. */
  const findOldest = async (
    ctx: Context,
    args: Taking,
    reported: Reported,
    steps: Taking["steps"],
    workflowRequirements: Map<string, ReadonlyArray<ResourceRequirement>>,
  ): Promise<Option.Option<Candidate>> => {
    const candidates: Array<Candidate> = [];
    for (const name of new Set(steps.map((step) => step.workflow))) {
      const workflow = installed(name);
      const local = declarations.workerResources(name);
      if (local.length > 0 && !reported.reports.has(name) && !reported.draining.has(name)) continue;
      const requirements = await resources.requirementsFor(ctx, name);
      workflowRequirements.set(name, requirements);
      const hasUnbound = requirements.some(
        (state) => state.status === "unbound" && !local.includes(state.name) && !isModelAlternative(workflow.definition.graph, state.name),
      );
      if (hasUnbound) continue;
      const classified = steps.filter((step) => step.workflow === name).flatMap((offered) => Arr.fromOption(classifyStep(args, reported, offered)));
      if (classified.length === 0) continue;
      const preliminaryAsked = classified.map(({ offered, drainOnly }) => ({ ...offered, ...(drainOnly ? { drainOnly } : {}) }));
      // One component check skips the entire workflow when idle instead of probing every step individually.
      const maybePrecheck = Option.fromNullOr(await ctx.runMutation(workflow.component.worker.oldestTakeable, { steps: preliminaryAsked }));
      if (Option.isNone(maybePrecheck)) continue;
      const boundOfWorkflow: ResourceBindings = Object.fromEntries(
        requirements.flatMap((one) => (one.status === "bound" && !local.includes(one.name) ? [[one.name, one.binding] as const] : [])),
      );
      const knownWaiting = classified.length === 1;
      const eligible: Array<Eligible> = [];
      for (const entry of classified) {
        if (!entry.needsModel) {
          eligible.push({ offered: entry.offered, drainOnly: entry.drainOnly, maybeModel: Option.none() });
        } else {
          eligible.push(...Arr.fromOption(await selectModelForStep(ctx, reported, entry.offered, boundOfWorkflow, knownWaiting)));
        }
      }
      if (eligible.length === 0) continue;
      const maybeEnteredAt =
        eligible.length === classified.length
          ? maybePrecheck
          : Option.fromNullOr(
              await ctx.runMutation(workflow.component.worker.oldestTakeable, {
                steps: eligible.map(({ offered, drainOnly }) => ({ ...offered, ...(drainOnly ? { drainOnly } : {}) })),
              }),
            );
      if (Option.isSome(maybeEnteredAt)) candidates.push({ workflow, enteredAt: maybeEnteredAt.value, steps: eligible });
    }
    // Of two that have waited as long, the one the worker asked for first.
    return Arr.head(Arr.sortWith(candidates, ({ enteredAt }) => enteredAt, Order.Number));
  };

  /**
   * Reserves the model a taken run uses, and says what each of its step's resources is bound to. A run whose step keeps
   * git mirrors and whose `affinityBranch` names a repository its step's bindings don't reach fails here with why, in
   * the same transaction, and the worker is given nothing: the worker checks again, but a changed worker would not.
   */
  const claim = async (
    ctx: Context,
    args: Taking,
    taken: Taken,
    { workflow, steps }: Candidate,
    { reports }: Reported,
    workflowRequirements: ReadonlyMap<string, ReadonlyArray<ResourceRequirement>>,
  ) => {
    const { run, step } = taken;
    const maybeGraphStep = declarations.findStep(taken.workflow, step);
    const stepNames: ReadonlyArray<string> = Option.getOrElse(Option.map(maybeGraphStep, resourcesOfStep), () => []);
    const local = declarations.workerResources(taken.workflow);
    const maybeCached = Option.fromUndefinedOr(workflowRequirements.get(taken.workflow));
    const maybeBound: Option.Option<ResourceBindings> =
      stepNames.length === 0
        ? Option.none()
        : Option.isSome(maybeCached)
          ? Option.some(
              Object.fromEntries(
                maybeCached.value.flatMap((one) =>
                  one.status === "bound" && stepNames.includes(one.name) && !local.includes(one.name) ? [[one.name, one.binding] as const] : [],
                ),
              ),
            )
          : await resources.findBoundOfStep(ctx, taken);
    const maybeRefusal = Option.flatMap(maybeGraphStep, (graphStep) =>
      gitMirrorRefusalOf({
        graph: workflow.definition.graph,
        step: graphStep,
        maybeAffinityBranch: Option.fromUndefinedOr(taken.affinityBranch),
        bindings: Option.getOrElse(maybeBound, () => ({})),
      }),
    );
    if (Option.isSome(maybeRefusal)) {
      await ctx.runMutation(workflow.component.worker.fail, { run, error: maybeRefusal.value });
      return Option.none();
    }
    const maybeAdditional = models.findAdditionalModels({
      workflow: taken.workflow,
      step,
      maybeReport: Option.fromUndefinedOr(reports.get(taken.workflow)),
      runsOrganizationClassifierBesideLocalWriter: isTrue(Option.fromUndefinedOr(args.organizationClassifierBesideLocalWriter)),
    });
    const maybeSelected = Arr.findFirst(steps, ({ offered }) => offered.step === step);
    const maybeModel = Option.flatMap(maybeSelected, (one) => one.maybeModel);
    const maybeChoice = Option.flatMap(maybeSelected, choiceOf);
    const maybeTaken = Option.map(Option.fromUndefinedOr(taken.modelChoice), ({ resource, model, connector }) => ({ resource, model, connector }));
    if (Option.isNone(maybeAdditional) || !Equal.equals(maybeChoice, maybeTaken)) throw new Error("The claimed model differs from the authorized choice.");
    if (Option.isSome(maybeModel)) {
      const { resource, binding, maybePrevious, connection, instance } = maybeModel.value;
      const row = {
        workflow: taken.workflow,
        run,
        resource,
        binding,
        connection,
        instance,
        ...Record.getSomes({ model: Option.map(maybeChoice, ({ model }) => model) }),
      };
      await Option.match(maybePrevious, { onNone: () => ctx.db.insert("modelRunClaims", row), onSome: (previous) => ctx.db.replace(previous, row) });
    }
    const { graph } = workflow.definition;
    const maybeGroup = Option.flatMap(
      Arr.findFirst(graph.steps, ({ id }) => id === step),
      (one) => findGroup(graph, one),
    );
    const isAlternative = (name: string): boolean => Option.exists(maybeGroup, ({ choices }) => choices.some(({ resource }) => resource === name));
    const maybeWithChoice = Option.map(Option.all({ choice: maybeChoice, model: maybeModel }), ({ choice, model }) => ({
      ...Record.filter(
        Option.getOrElse(maybeBound, () => ({})),
        (_binding, name) => !isAlternative(name),
      ),
      ...maybeAdditional.value,
      [choice.resource]: model.binding,
    }));
    return Option.some({
      ...taken,
      ...Record.getSomes({ resources: Option.orElse(maybeWithChoice, () => maybeBound) }),
      ...Record.getSomes({ modelResource: Option.map(maybeModel, ({ resource }) => resource) }),
    });
  };

  return async (ctx: Context, args: Taking) => {
    if (Option.isSome(Option.fromUndefinedOr(args.reportOnly))) {
      if (args.steps.length === 0 && !isComputeDevice(args.worker)) await reportsOfTake(ctx, args);
      return Option.none();
    }
    if (isComputeDevice(args.worker) && !(await mayComputeTake(ctx, args))) return Option.none();
    const reported = await reportsOfTake(ctx, args);
    const workflowRequirements = new Map<string, ReadonlyArray<ResourceRequirement>>();
    const maybeOldest = await findOldest(ctx, args, reported, await affordable(ctx, args.steps, reported), workflowRequirements);
    if (Option.isNone(maybeOldest)) return Option.none();
    const oldest = maybeOldest.value;
    const maybeTaken = Option.fromNullOr(
      await ctx.runMutation(oldest.workflow.component.worker.take, {
        worker: args.worker,
        leaseMs: args.leaseMs,
        steps: oldest.steps.map((one) => ({
          ...one.offered,
          ...(one.drainOnly ? { drainOnly: true } : {}),
          ...Record.getSomes({ modelChoice: choiceOf(one) }),
        })),
      }),
    );
    if (Option.isNone(maybeTaken) || reported.draining.has(maybeTaken.value.workflow)) return maybeTaken;
    return await claim(ctx, args, maybeTaken.value, oldest, reported, workflowRequirements);
  };
};
