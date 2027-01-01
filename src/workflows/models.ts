import type { GenericId } from "convex/values";
import { Array as Arr, Option, Record } from "effect";
import { activityModelGroups, MODEL_BINDING_DEFAULTS, selectModel as selectActivityModel, type ActivityModelBinding } from "../activity-models";
import type { BoundResource } from "../graph";
import type { ModelChoice } from "../model-groups";
import type { SelectedModel } from "../model-selection";
import { findGroup, permissionsOf, resourcesOfStep, type WorkflowDeclarations } from "./declarations";
import { groupsOf, workerConnectionOf, type ModelGroupDeclaration, type ModelReport } from "./model-offers";
import { connectorIdOf } from "./resource-call";
import type { ModelConnectorInventory, ModelTarget, ResourceBindings, ResourceDataModel, ResourceReads } from "./resources";

/** One account of one connector, as a run reserves it. A worker's own models count as accounts of that worker. */
interface Account {
  readonly connection: string;
  readonly instance: string;
}
/** An account no live run holds, and the claim an ended run left on it, which the next one replaces. */
interface Slot extends Account {
  readonly maybePrevious: Option.Option<GenericId<"modelRunClaims">>;
}
/** The model a run may take: the resource and binding that reach it, its free account, and which model that is where the step's group names it. */
export interface FreeModel extends Slot {
  readonly resource: string;
  readonly binding: BoundResource;
  readonly maybeChoice: Option.Option<SelectedModel>;
}
/** Saved reports carry the server's deadline. A live claim supplies only its own offers. */
type Report = ModelReport | ResourceDataModel["workerModelReports"]["document"];
interface Reading {
  readonly binding: BoundResource;
  readonly maybeSlot: Option.Option<Slot>;
  /** What the platform is told of the model. */
  readonly shown: ActivityModelBinding;
}

export const isGeneration = ({ provider, type }: Pick<BoundResource, "provider" | "type">): boolean =>
  provider === "agentic" && type === "generative-inference";
export const isClassifier = ({ provider, type }: Pick<BoundResource, "provider" | "type">): boolean => provider === "classifier" && type === "classifier";
const keyOf = ({ resource, model }: ModelChoice): string => JSON.stringify([resource, model]);
const accountKey = ({ connection, instance }: Account): string => JSON.stringify({ connection, instance });
/** What a model's connector is asked about one bound model: the id it knows it by. */
const targetOf = (binding: BoundResource): ModelTarget => ({
  connection: binding.connection,
  provider: binding.provider,
  type: binding.type,
  id: connectorIdOf(binding, binding.instance),
});
/** Maximum per-account device snapshots read for one workflow's dashboard model view. */
const MAX_ACCOUNT_MODEL_REPORTS = 256;

/**
 * Which model a step's run may use now. A step lists its models in order, and takes the first whose account no other
 * run holds and whose connector says it has room. A workflow's own worker may offer models of its own in its report.
 */
export class OrganizationModels {
  constructor(
    private readonly declarations: WorkflowDeclarations,
    private readonly inventory: ModelConnectorInventory,
  ) {}

  async findModelOfRun(ctx: ResourceReads, workflow: string, run: string) {
    return Option.fromNullOr(
      await ctx.db
        .query("modelRunClaims")
        .withIndex("by_workflow_run", (q) => q.eq("workflow", workflow).eq("run", run))
        .unique(),
    );
  }

  private async findAccountClaim(ctx: ResourceReads, { connection, instance }: Account) {
    return Option.fromNullOr(
      await ctx.db
        .query("modelRunClaims")
        .withIndex("by_account", (q) => q.eq("connection", connection).eq("instance", instance))
        .unique(),
    );
  }

  /** One index read normally suffices. Other workflows can retain slots before this workflow's own in the same index. */
  async workerClaims(ctx: ResourceReads, connection: string, grants: ReadonlyArray<string>) {
    const claims = await ctx.db
      .query("modelRunClaims")
      .withIndex("by_account", (q) => q.eq("connection", connection))
      .take(grants.length + 1);
    if (claims.length > grants.length) {
      for (const instance of grants) {
        if (claims.some((claim) => claim.instance === instance)) continue;
        const maybeClaim = await this.findAccountClaim(ctx, { connection, instance });
        if (Option.isSome(maybeClaim)) claims.push(maybeClaim.value);
      }
    }
    return claims.filter((claim) => grants.includes(claim.instance));
  }

  /** The account index serializes competing claims across workflows. Only a live lease holds its slot. */
  private async findSlot(ctx: ResourceReads, { connection, instance }: Account): Promise<Option.Option<Slot>> {
    const maybeClaim = await this.findAccountClaim(ctx, { connection, instance });
    const maybeHeld = Option.flatMap(maybeClaim, ({ workflow, run }) =>
      Option.map(this.declarations.findInstalled(workflow), ({ component }) => ({ component, run })),
    );
    if (Option.isSome(maybeHeld)) {
      const { component, run } = maybeHeld.value;
      const maybeRun = Option.fromNullOr(await ctx.runQuery(component.worker.runOf, { run }));
      if (Option.exists(maybeRun, ({ status }) => status === "running")) return Option.none();
    }
    return Option.some({ connection, instance, maybePrevious: Option.map(maybeClaim, ({ _id }) => _id) });
  }

  /**
   * Legacy generation steps select an installed instance without an exact model declaration, asking each connector by the
   * bound model's id alone.
   */
  async findAvailableModel(ctx: ResourceReads, names: ReadonlyArray<string>, bound: ResourceBindings): Promise<Option.Option<FreeModel>> {
    for (const resource of names) {
      const maybeBinding = Record.get(bound, resource);
      if (Option.isNone(maybeBinding)) continue;
      const binding = maybeBinding.value;
      const maybeSlot = await this.findSlot(ctx, binding);
      if (Option.isSome(maybeSlot) && (await this.inventory.inferenceAvailable(ctx, targetOf(binding)))) {
        return Option.some({ resource, binding, ...maybeSlot.value, maybeChoice: Option.none() });
      }
    }
    return Option.none();
  }

  private permits(workflow: string, { kind }: ModelGroupDeclaration, { resource, model }: ModelChoice, binding: BoundResource): boolean {
    return Option.exists(
      this.declarations.findResource(workflow, resource),
      (declared) =>
        declared.provider === binding.provider &&
        declared.type === binding.type &&
        (kind === "agent"
          ? isGeneration(binding) && permissionsOf(declared).includes("generate")
          : isClassifier(binding) && permissionsOf(declared).includes("classify") && binding.instance === model),
    );
  }

  /** An existing run checks its own model without competing against its own reservation. */
  async stillAvailable(ctx: ResourceReads, workflow: string, group: ModelGroupDeclaration, choice: SelectedModel, binding: BoundResource): Promise<boolean> {
    if (!group.choices.some((one) => keyOf(one) === keyOf(choice)) || !this.permits(workflow, group, choice, binding) || binding.connection === "worker") {
      return false;
    }
    return Option.exists(
      await this.inventory.findModelCapacity(ctx, targetOf(binding), choice.model),
      ({ available, connector }) => available && connector === choice.connector,
    );
  }

  /** Keep one snapshot per reporting device. A prior snapshot never authorizes a claim. */
  async findReport(ctx: ResourceReads, workflow: string, account: string, device: string) {
    return Option.fromNullOr(
      await ctx.db
        .query("workerModelReports")
        .withIndex("by_workflow_account_device", (q) => q.eq("workflow", workflow).eq("account", account).eq("device", device))
        .unique(),
    );
  }

  /** All saved device snapshots for one member on a workflow, bounded for safe dashboard reads. */
  async findReports(ctx: ResourceReads, workflow: string, account: string) {
    return ctx.db
      .query("workerModelReports")
      .withIndex("by_workflow_account", (q) => q.eq("workflow", workflow).eq("account", account))
      .take(MAX_ACCOUNT_MODEL_REPORTS);
  }

  /** What a worker's report says of one of its own models. */
  private readOffer({ resource, model }: ModelChoice, report: Report): Option.Option<ActivityModelBinding> {
    const maybeOffer = Arr.findFirst(report.offers, (one) => one.resource === resource && one.model === model);
    return Option.map(maybeOffer, (offer) => ({
      ...MODEL_BINDING_DEFAULTS,
      icon: "",
      connector: offer.connector,
      available: offer.available,
      maybeWindows: Option.fromNullishOr(offer.windows),
      maybePlan: Option.fromUndefinedOr(offer.plan),
      ...("expiresAt" in report ? { reportExpiresAt: report.expiresAt } : {}),
    }));
  }

  /** Each group checks exact pairs. The same installed account shares its windows and busy state across groups. */
  private async readModels(
    ctx: ResourceReads,
    workflow: string,
    groups: ReadonlyArray<ModelGroupDeclaration>,
    bound: ResourceBindings,
    reports: ReadonlyArray<Report>,
  ) {
    const local = this.declarations.workerResources(workflow);
    const readings = new Map<string, Option.Option<ActivityModelBinding>>();
    const slots = new Map<string, Option.Option<Slot>>();
    const models = new Map<string, Reading>();
    const readSlot = async (account: Account): Promise<Option.Option<Slot>> => {
      const id = accountKey(account);
      const maybeKnown = Option.fromUndefinedOr(slots.get(id));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const maybeSlot = await this.findSlot(ctx, account);
      slots.set(id, maybeSlot);
      return maybeSlot;
    };
    const readOrganization = async (choice: ModelChoice, binding: BoundResource): Promise<Option.Option<ActivityModelBinding>> => {
      const id = JSON.stringify([binding.connection, binding.instance, binding.provider, binding.type, choice.model]);
      const maybeKnown = Option.fromUndefinedOr(readings.get(id));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const maybeReading = await this.inventory.findModelCapacity(ctx, targetOf(binding), choice.model);
      readings.set(id, maybeReading);
      return maybeReading;
    };
    const readOrganizationChoice = async (
      choice: ModelChoice,
      binding: BoundResource,
    ): Promise<Option.Option<{ readonly reading: ActivityModelBinding; readonly maybeSlot: Option.Option<Slot> }>> => {
      const maybeReading = await readOrganization(choice, binding);
      if (Option.isNone(maybeReading)) return Option.none();
      // A generation instance identifies a subscription. A classifier instance names a model on the connection.
      const account = isGeneration(binding) ? accountKey(binding) : JSON.stringify({ connection: binding.connection });
      const reading = { ...maybeReading.value, maybeAccount: Option.some(account) };
      return Option.some({ reading, maybeSlot: await readSlot(binding) });
    };
    const readWorkerChoice = async (
      choice: ModelChoice,
      binding: BoundResource,
    ): Promise<Option.Option<{ readonly reading: ActivityModelBinding; readonly maybeSlot: Option.Option<Slot> }>> => {
      let maybeFallback: Option.Option<{ readonly reading: ActivityModelBinding; readonly maybeSlot: Option.Option<Slot> }> = Option.none();
      for (const report of reports) {
        const maybeOffer = this.readOffer(choice, report);
        if (Option.isNone(maybeOffer)) continue;
        const account: Account = { connection: workerConnectionOf(report), instance: choice.resource };
        const maybeSlot = await readSlot(account);
        const maybeAccount = isGeneration(binding) ? Option.some(JSON.stringify({ worker: account })) : Option.none();
        const candidate = { reading: { ...maybeOffer.value, maybeAccount }, maybeSlot };
        if (maybeOffer.value.available && Option.isSome(maybeSlot)) return Option.some(candidate);
        if (Option.isNone(maybeFallback)) maybeFallback = Option.some(candidate);
      }
      return maybeFallback;
    };
    for (const [group, choice] of groups.flatMap((one) => one.choices.map((entry) => [one, entry] as const))) {
      const { resource, model } = choice;
      if (models.has(keyOf(choice))) continue;
      const isProvided = local.includes(resource);
      const maybeBinding = Option.flatMap(this.declarations.findResource(workflow, resource), ({ provider, type }) =>
        isProvided ? Option.some({ provider, type, connection: "worker", instance: model }) : Record.get(bound, resource),
      );
      if (Option.isNone(maybeBinding) || !this.permits(workflow, group, choice, maybeBinding.value)) continue;
      const binding = maybeBinding.value;
      const maybeResolved = isProvided ? await readWorkerChoice(choice, binding) : await readOrganizationChoice(choice, binding);
      if (Option.isNone(maybeResolved)) continue;
      const { reading, maybeSlot } = maybeResolved.value;
      models.set(keyOf(choice), {
        binding,
        maybeSlot,
        shown: { ...reading, available: reading.available && Option.isSome(maybeSlot) },
      });
    }
    return (choice: ModelChoice): Option.Option<Reading> => Option.fromUndefinedOr(models.get(keyOf(choice)));
  }

  /** The first model of a group that a run may take now. */
  async selectModel(
    ctx: ResourceReads,
    workflow: string,
    group: ModelGroupDeclaration,
    bound: ResourceBindings,
    maybeReport: Option.Option<ModelReport>,
  ): Promise<Option.Option<FreeModel>> {
    const findModel = await this.readModels(ctx, workflow, [group], bound, Option.toArray(maybeReport));
    const maybeSelected = selectActivityModel({ group, resolve: (choice) => Option.map(findModel(choice), ({ shown }) => shown) });
    return Option.flatMap(maybeSelected, ({ resource, model, connector }) =>
      Option.flatMap(findModel({ resource, model }), ({ binding, maybeSlot }) =>
        Option.map(maybeSlot, (slot) => ({ resource, binding, ...slot, maybeChoice: Option.some({ resource, model, connector }) })),
      ),
    );
  }

  /**
   * The worker's own classifiers a step's run needs beside its generation choice. None when the step can't run on this
   * worker: a classifier its workflow takes from the worker is offered not at all or more than once, or one is the
   * organization's while its writer may be the worker's and the worker doesn't run that mix
   * (`runsOrganizationClassifierBesideLocalWriter`). Which classifiers are the worker's is the organization's
   * declaration (`workerResources`) alone: one it declares the worker's is never taken from the organization's binding,
   * and one it doesn't is never taken from the worker's offers.
   */
  findAdditionalModels(input: {
    readonly workflow: string;
    readonly step: string;
    readonly maybeReport: Option.Option<ModelReport>;
    readonly runsOrganizationClassifierBesideLocalWriter: boolean;
  }): Option.Option<ResourceBindings> {
    const { workflow, maybeReport } = input;
    const local = this.declarations.workerResources(workflow);
    const maybeStep = this.declarations.findStep(workflow, input.step);
    const maybeGroup = Option.flatMap(Option.all({ graph: this.declarations.findGraph(workflow), step: maybeStep }), ({ graph, step }) =>
      findGroup(graph, step),
    );
    const isLocalWriter = Option.exists(maybeGroup, ({ kind, choices }) => kind === "agent" && choices.some(({ resource }) => local.includes(resource)));
    const names = Option.getOrElse(Option.map(maybeStep, resourcesOfStep), () => []).filter(
      (resource) => !Option.exists(maybeGroup, ({ choices }) => choices.some((one) => one.resource === resource)),
    );
    const findOwn = (resource: string): Option.Option<BoundResource> =>
      Option.flatMap(
        Option.filter(this.declarations.findResource(workflow, resource), (declared) => isClassifier(declared) && permissionsOf(declared).includes("classify")),
        ({ provider, type }) => {
          const offers = Option.getOrElse(
            Option.map(maybeReport, (report) => report.offers.filter((one) => one.resource === resource && one.available)),
            () => [],
          );
          return offers.length === 1 ? Option.map(Arr.head(offers), ({ model }) => ({ provider, type, connection: "worker", instance: model })) : Option.none();
        },
      );
    const needsOrganizations = names.some(
      (resource) => !local.includes(resource) && isLocalWriter && Option.exists(this.declarations.findResource(workflow, resource), isClassifier),
    );
    return needsOrganizations && !input.runsOrganizationClassifierBesideLocalWriter
      ? Option.none()
      : Option.all(
          Record.fromIterableWith(
            names.filter((resource) => local.includes(resource)),
            (resource) => [resource, findOwn(resource)],
          ),
        );
  }

  /** The classifiers an agent's step lists beside its group: each one its access names that its group doesn't choose from. */
  classifiersBesideGroup(workflow: string, stepId: string): ReadonlyArray<string> {
    const maybeStep = Option.filter(this.declarations.findStep(workflow, stepId), ({ kind }) => kind === "agent");
    const maybeGroup = Option.flatMap(Option.all({ graph: this.declarations.findGraph(workflow), step: maybeStep }), ({ graph, step }) =>
      findGroup(graph, step),
    );
    if (Option.isNone(maybeGroup)) return [];
    const { choices } = maybeGroup.value;
    return Option.getOrElse(Option.map(maybeStep, resourcesOfStep), () => []).filter(
      (resource) => !choices.some((choice) => choice.resource === resource) && Option.exists(this.declarations.findResource(workflow, resource), isClassifier),
    );
  }

  /**
   * Whether an agent's run may classify now with a classifier its step lists beside its group, which the organization
   * binds as `binding`. Each check keeps what a run's own model is held to, but the account:
   * - The workflow declares the resource a classifier that may classify, of `binding`'s type: the run does nothing else
   *   with it.
   * - A decision group of the workflow chooses `binding`'s model for it: the model pin. The run classifies only with a
   *   model the workflow was written for, never one the binding is later pointed at.
   * - Its connector says that model has room: the run sends no work to a model that is exhausted or gone.
   * - It is no binding to the worker's machine: the organization's declaration (`workerResources`) says which
   *   classifiers are the worker's, and those have no connector.
   * No account is reserved: runs classify with it at once, as with a worker's own classifiers.
   */
  async mayClassifyBesideGroup(ctx: ResourceReads, workflow: string, resource: string, binding: BoundResource): Promise<boolean> {
    const isDeclared = Option.exists(
      this.declarations.findResource(workflow, resource),
      (declared) =>
        isClassifier(declared) && permissionsOf(declared).includes("classify") && declared.provider === binding.provider && declared.type === binding.type,
    );
    const isPinned = Option.exists(this.declarations.findGraph(workflow), (graph) =>
      Object.values(groupsOf(graph)).some(
        ({ kind, choices }) => kind === "decision" && choices.some((choice) => choice.resource === resource && choice.model === binding.instance),
      ),
    );
    if (!isDeclared || !isPinned || binding.connection === "worker") return false;
    return Option.exists(await this.inventory.findModelCapacity(ctx, targetOf(binding), binding.instance), ({ available }) => available);
  }

  /**
   * Whether every classifier the organization binds beside an agent's group may classify now (`mayClassifyBesideGroup`),
   * of the step's bindings `bound`: true for a step that lists none. One with no binding may not, so its step isn't run.
   */
  async classifiersBesideGroupReady(ctx: ResourceReads, workflow: string, stepId: string, bound: ResourceBindings): Promise<boolean> {
    const local = this.declarations.workerResources(workflow);
    for (const resource of this.classifiersBesideGroup(workflow, stepId).filter((name) => !local.includes(name))) {
      const maybeBinding = Record.get(bound, resource);
      if (Option.isNone(maybeBinding) || !(await this.mayClassifyBesideGroup(ctx, workflow, resource, maybeBinding.value))) return false;
    }
    return true;
  }

  /** Every model of a workflow's groups as a member sees it. */
  async readGroups(ctx: ResourceReads, workflow: string, bound: ResourceBindings, reports: ReadonlyArray<Report>) {
    const graph = Option.getOrThrow(this.declarations.findGraph(workflow));
    const findModel = await this.readModels(ctx, workflow, Object.values(groupsOf(graph)), bound, reports);
    return activityModelGroups({ graph, resolve: (choice) => Option.map(findModel(choice), ({ shown }) => shown) });
  }
}
