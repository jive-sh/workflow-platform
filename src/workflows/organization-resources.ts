import type { DocumentByName } from "convex/server";
import { ConvexError } from "convex/values";
import { Array as Arr, Equal, Option, pipe, Record, Result, Struct } from "effect";
import { validComputeInstance } from "../compute/instance";
import { computeWorker, isModelAlternative, type BoundResource, type ResourceDeclaration } from "../graph";
import { permissionsOf, resourcesOfStep, type WorkflowDeclarations } from "./declarations";
import { isSafeBoundId } from "./resource-call";
import { findNewest, StepRunUses, type ResourceUseRecords } from "./resource-uses";
import type {
  EndedResourceUse,
  ResourceBinding,
  ResourceBindings,
  ResourceConnectorInventory,
  ResourceDataModel,
  ResourceReads,
  ResourceRequirement,
  ResourceRequirementWithUse,
  ResourceWrites,
  UnboundResource,
  WorkflowBindings,
} from "./resources";

interface OfWorkflow {
  readonly workflow: string;
  readonly resource: string;
}

type StoredBinding = DocumentByName<ResourceDataModel, "resourceBindings">;
/** A binding as it is stored, or is about to be. */
type BindingRow = Omit<StoredBinding, "_id" | "_creationTime">;
/** One binding of a workflow by its resource's name, from the table or from bindings about to be written. */
type FindBindingRow = (resource: string) => Promise<Option.Option<BindingRow>>;

/** The resource a run may call, or why it may not, in words a step's record can keep. */
export type ResourceOfRun = { readonly status: "bound"; readonly bound: BoundResource } | { readonly status: "refused"; readonly reason: string };

const inWords = ({ provider, type }: Pick<ResourceDeclaration, "provider" | "type">): string => `${provider} ${type}`;
const isSameType = (one: Pick<ResourceDeclaration, "provider" | "type">, other: Pick<ResourceDeclaration, "provider" | "type">): boolean =>
  one.provider === other.provider && one.type === other.type;
const isComputeWorker = (declared: Pick<ResourceDeclaration, "provider" | "type">): boolean => isSameType(declared, computeWorker);
const refusal = (tag: string, message: string) => new ConvexError({ tag, message });
/** An immutable id a binding stores is text a connector call can name, as an instance's id is (`isSafeBoundId`). `/` divides the parts of some types' ids. */
const isPlainImmutableId = (id: string): boolean => isSafeBoundId({ id, reach: id, parts: {} });
/** The one compute connector's system that knows a share by its immutable id, a UUID. */
const DIGITALOCEAN = "digitalocean";

/**
 * Which resources the organization's workflows depend on, and what the organization bound each to. `declarations` is what
 * every installed workflow declares; `inventory` reads the organization's connections from its own connectors when a
 * binding is checked, so a connection made or ended since the deploy counts at once. Nothing here reads a table or a
 * connector for a workflow that depends on no resource.
 */
export class OrganizationResources {
  constructor(
    private readonly declarations: WorkflowDeclarations,
    private readonly inventory: ResourceConnectorInventory,
    /** Where uses of the resources are recorded beside the workflows' own step runs, such as the compute launcher's machines. */
    private readonly otherUses: ReadonlyArray<ResourceUseRecords>,
    /** Canonicalizes a binding instance id for its provider/type (for example, case-insensitive git-host repository names). */
    private readonly canonicalizeBindingId: (declared: { readonly provider: string; readonly type: string }, instance: string) => string = (
      _declared,
      instance,
    ) => instance,
    /** The permissions of a declaration its provider pins to a bound resource's immutable id (`pinnedPermissionsOf`). */
    private readonly pinnedPermissionsOf: (declared: ResourceDeclaration) => ReadonlyArray<string> = () => [],
    /** Whether a declaration's type has an immutable id, which every call reaches its resource by (`requiresImmutableId`). */
    private readonly requiresImmutableId: (declared: ResourceDeclaration) => boolean = () => false,
  ) {}

  /** Whether a binding of `declared` may store an immutable id: its type has one, or its provider pins a permission it declares to one. */
  private carriesImmutableId(declared: ResourceDeclaration): boolean {
    return this.requiresImmutableId(declared) || this.pinnedPermissionsOf(declared).length > 0;
  }

  private async findBinding(
    ctx: ResourceReads,
    { workflow, resource }: OfWorkflow,
  ): Promise<Option.Option<DocumentByName<ResourceDataModel, "resourceBindings">>> {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("resourceBindings")
        .withIndex("by_workflow_resource", (q) => q.eq("workflow", workflow).eq("resource", resource))
        .unique(),
    );
    return Option.map(maybeRow, (binding) => ({ ...binding, instance: this.canonicalizeBindingId(binding, binding.instance) }));
  }

  private async computeAvailable(
    ctx: ResourceReads,
    { connection, type, instance }: Pick<BoundResource, "connection" | "type" | "instance">,
    permissions: ReadonlyArray<string>,
  ): Promise<boolean> {
    if (!validComputeInstance(type, instance) || (type === "worker" && !permissions.includes("run"))) return false;
    const maybeInstallation = Option.fromNullOr(await ctx.db.query("computePreparation").withIndex("by_creation_time").unique());
    const isInstalled = Option.exists(
      maybeInstallation,
      (installation) =>
        connection.startsWith(`${installation.mount}:`) &&
        Option.getOrElse(
          Option.map(Option.fromUndefinedOr(installation.workerScopedPool), (pool) =>
            type === "worker" ? instance === pool : instance.startsWith(`${pool}/`),
          ),
          () => true,
        ),
    );
    if (!isInstalled) return false;
    return Option.exists(await this.inventory.findComputeConnection(ctx, connection, type), (account) =>
      permissions.every((permission) => account.permissions.includes(permission)),
    );
  }

  /** What `resource` is bound to now, or why it counts as unbound. */
  private async resolve(ctx: ResourceReads, input: OfWorkflow, declared: ResourceDeclaration): Promise<Result.Result<BoundResource, string>> {
    const maybeBinding = await this.findBinding(ctx, input);
    if (Option.isNone(maybeBinding)) return Result.fail("the organization bound it to nothing");
    const binding = maybeBinding.value;
    const { connection, provider, type, instance } = binding;
    if (!isSameType(binding, declared)) {
      return Result.fail(`it is bound as a ${inWords(binding)}, and the workflow now declares a ${inWords(declared)}`);
    }
    const maybeImmutableId = Option.fromUndefinedOr(binding.immutableId);
    // Its connector is called with the immutable id alone, and only the deploy reads one from it.
    if (Option.isNone(maybeImmutableId) && this.requiresImmutableId(declared)) {
      return Result.fail("its connector names it by an immutable id, and none is stored: deploy the organization, which reads it");
    }
    const bound = { connection, provider, type, instance, ...Record.getSomes({ immutableId: maybeImmutableId }) };
    if (provider === "compute") {
      const maySupportPin = Option.exists(this.inventory.findAddress(connection), ({ connector }) => connector.identity.system === DIGITALOCEAN);
      if (Option.isSome(maybeImmutableId) && !maySupportPin) return Result.fail("the installed connector does not support the filesystem mount pin");
      return (await this.computeAvailable(ctx, bound, permissionsOf(declared)))
        ? Result.succeed(bound)
        : Result.fail("the compute resource is unavailable on the organization's connection");
    }
    return pipe(
      Result.fromOption(await this.inventory.findConnection(ctx, connection), () => `its connection ${connection} is no longer one of the organization's`),
      Result.filterOrFail(
        ({ types }) => types.some((one) => isSameType(one, declared)),
        ({ system }) => `its connection ${connection} (${system}) no longer provides a ${inWords(declared)}`,
      ),
      Result.map(() => bound),
    );
  }

  /** The requirements of an installed workflow and whether its local bindings still meet them. */
  async requirementsFor(ctx: ResourceReads, workflow: string): Promise<Array<ResourceRequirement>> {
    const requirements: Array<ResourceRequirement> = [];
    for (const [name, declared] of Object.entries(this.declarations.resourcesOf(workflow))) {
      requirements.push(
        Result.match(await this.resolve(ctx, { workflow, resource: name }, declared), {
          onFailure: (reason): ResourceRequirement => ({ name, ...declared, status: "unbound", reason }),
          onSuccess: (binding): ResourceRequirement => ({ name, ...declared, status: "bound", binding }),
        }),
      );
    }
    return requirements;
  }

  /**
   * The requirements as a member reads them: each bound one with its latest ended use, from the workflow's step runs and
   * every other record of uses, whichever ended last. Only the app's read calls this, so starting work never pays for it.
   */
  async requirementsWithUse(ctx: ResourceReads, workflow: string): Promise<Array<ResourceRequirementWithUse>> {
    const records = [new StepRunUses(this.declarations), ...this.otherUses];
    const read: Array<ResourceRequirementWithUse> = [];
    for (const one of await this.requirementsFor(ctx, workflow)) {
      if (one.status === "unbound") {
        read.push(one);
        continue;
      }
      const uses: Array<EndedResourceUse> = [];
      for (const record of records) uses.push(...Arr.fromOption(await record.findLatest(ctx, { workflow, resource: one.name })));
      read.push({ ...one, use: Option.getOrElse(findNewest(uses), () => ({ status: "unused" as const })) });
    }
    return read;
  }

  /** The unbound resources of these workflows that they can't start without: a model one of whose alternatives will do isn't one. */
  private async unboundAmong(ctx: ResourceReads, workflows: Iterable<string>): Promise<ReadonlyArray<UnboundResource>> {
    const unbound: Array<UnboundResource> = [];
    for (const workflow of workflows) {
      const local = this.declarations.workerResources(workflow);
      const maybeGraph = this.declarations.findGraph(workflow);
      for (const state of await this.requirementsFor(ctx, workflow)) {
        if (state.status === "bound" || local.includes(state.name) || Option.exists(maybeGraph, (graph) => isModelAlternative(graph, state.name))) continue;
        unbound.push({ workflow, resource: state.name, reason: state.reason });
      }
    }
    return unbound;
  }

  /** Every unbound resource of the organization's workflows. */
  unbound(ctx: ResourceReads): Promise<ReadonlyArray<UnboundResource>> {
    return this.unboundAmong(ctx, this.declarations.names);
  }

  /** Why `workflow` cannot start with its current resource bindings, or none if it can. */
  async findUnboundReason(ctx: ResourceReads, workflow: string): Promise<Option.Option<string>> {
    const unbound = await this.unboundAmong(ctx, [workflow]);
    const reasons = unbound.map((one) => `resource ${one.resource} of ${one.workflow} is unbound (${one.reason})`);
    return reasons.length === 0 ? Option.none() : Option.some(`${workflow} starts nothing: ${reasons.join("; ")}`);
  }

  /** Refuses to start anything in `workflow` while a resource it depends on is unbound, naming each. */
  async refuseUnbound(ctx: ResourceReads, workflow: string): Promise<void> {
    const maybeReason = await this.findUnboundReason(ctx, workflow);
    if (Option.isSome(maybeReason)) throw refusal("ResourceUnbound", maybeReason.value);
  }

  /** What of these resources is bound, and to what. A model its own worker provides is bound to nothing. */
  async boundAmong(ctx: ResourceReads, workflow: string, names: ReadonlyArray<string>): Promise<ResourceBindings> {
    const local = this.declarations.workerResources(workflow);
    const bound: Array<readonly [string, BoundResource]> = [];
    for (const [resource, declared] of Object.entries(this.declarations.resourcesOf(workflow))) {
      if (!names.includes(resource) || local.includes(resource)) continue;
      const resolved = await this.resolve(ctx, { workflow, resource }, declared);
      if (Result.isSuccess(resolved)) bound.push([resource, resolved.success]);
    }
    return Object.fromEntries(bound);
  }

  /** The bound resources a step's access names, or none for a step that names none. */
  async findBoundOfStep(
    ctx: ResourceReads,
    { workflow, step }: { readonly workflow: string; readonly step: string },
  ): Promise<Option.Option<ResourceBindings>> {
    const names = Option.getOrElse(Option.map(this.declarations.findStep(workflow, step), resourcesOfStep), () => []);
    return names.length === 0 ? Option.none() : Option.some(await this.boundAmong(ctx, workflow, names));
  }

  private declared({ workflow, resource }: OfWorkflow): ResourceDeclaration {
    if (Option.isNone(this.declarations.findInstalled(workflow))) {
      throw refusal("WorkflowNotRegistered", `workflow ${workflow} is not installed in this organization`);
    }
    return Option.getOrThrowWith(this.declarations.findResource(workflow, resource), () =>
      refusal("ResourceNotDeclared", `${workflow} declares no resource ${resource}`),
    );
  }

  /** The bindings of a workflow on one connection that still are what it declares, each with its declaration, as `findRow` reads them. */
  private async boundOn({ workflow, connection }: { readonly workflow: string; readonly connection: string }, findRow: FindBindingRow) {
    const local = this.declarations.workerResources(workflow);
    const found = [];
    for (const [resource, declared] of Object.entries(this.declarations.resourcesOf(workflow))) {
      if (local.includes(resource)) continue;
      const maybeBinding = Option.filter(await findRow(resource), (binding) => binding.connection === connection && isSameType(binding, declared));
      if (Option.isSome(maybeBinding)) found.push({ declared, binding: maybeBinding.value });
    }
    return found;
  }

  /**
   * Refuses the bindings of a workflow on one connection, as `findRow` reads them, where one stores an immutable id its
   * type can't carry or its connector can't take, or where two of one instance store different ones.
   */
  private async refuseConflictingIds(input: { readonly workflow: string; readonly connection: string }, findRow: FindBindingRow): Promise<void> {
    const maybeAddress = this.inventory.findAddress(input.connection);
    if (Option.isNone(maybeAddress)) return;
    const { system } = maybeAddress.value.connector.identity;
    const ids = new Map<string, Option.Option<string>>();
    for (const { declared, binding } of await this.boundOn(input, findRow)) {
      const { instance, connection, provider } = binding;
      const maybeId = Option.fromUndefinedOr(binding.immutableId);
      const carries = this.carriesImmutableId(declared);
      // An id the connector isn't given would leave the binding reaching whatever has its name.
      if (Option.isSome(maybeId) && !carries) {
        throw refusal(
          "ResourcePinInvalid",
          `Resource ${binding.resource} of ${input.workflow} stores an immutable id, and its type has none and its provider pins none of the permissions it declares.`,
        );
      }
      if (provider === "compute" && Option.isSome(maybeId) && system !== DIGITALOCEAN) {
        throw refusal("ResourcePinInvalid", "The installed connector does not support the filesystem mount pin.");
      }
      if (!carries) continue;
      // Two bindings of one instance reach it alike, or one of them reaches another resource that took its name.
      const key = JSON.stringify([declared.type, instance]);
      if (Option.exists(Option.fromUndefinedOr(ids.get(key)), (maybeOther) => !Equal.equals(maybeOther, maybeId))) {
        throw refusal("ResourcePinConflict", `Bindings that pin ${instance} on ${connection} must agree on its immutable ID.`);
      }
      ids.set(key, maybeId);
    }
  }

  /**
   * The row `bind` writes for one binding, once every check on that binding alone holds, with the connection it names:
   * the resource is declared and no worker's own model, the connection is the organization's and provides its type, it
   * names one instance, its pin is one its provider takes, and a compute resource is available.
   */
  private async checkedBinding(ctx: ResourceReads, input: ResourceBinding): Promise<BindingRow> {
    const { workflow, resource, connection, instance } = input;
    const declared = this.declared(input);
    if (this.declarations.workerResources(workflow).includes(resource)) {
      throw refusal("ResourceTypeMismatch", "Worker-provided models cannot be bound to a connector.");
    }
    const what = `resource ${resource} of ${workflow}`;
    const account = Option.getOrThrowWith(await this.inventory.findConnection(ctx, connection), () =>
      refusal("ConnectionNotTheOrganizations", `${what} can't be bound: ${connection} is not one of the organization's connections`),
    );
    if (!account.types.some((one) => isSameType(one, declared))) {
      const provides = account.types.length === 0 ? "nothing" : account.types.map(inWords).join(", ");
      throw refusal("ResourceTypeMismatch", `${what} is a ${inWords(declared)}, and ${connection} (${account.system}) provides ${provides}`);
    }
    if (instance.trim() === "" || instance === "*") {
      throw refusal("ResourceInstanceInvalid", `${what} is bound to one resource, named by its id, never to ${instance === "*" ? "every one" : "none"}`);
    }
    const maybeImmutableId = Option.fromUndefinedOr(input.immutableId);
    if (Option.isSome(maybeImmutableId)) {
      const id = maybeImmutableId.value;
      // The id is the system's own: its connector is called with it in place of the name, as DigitalOcean is a share's.
      if (!this.carriesImmutableId(declared)) {
        throw refusal(
          "ResourcePinInvalid",
          `${what} has no immutable id: its type has none and its provider pins none of the permissions it declares, so it is bound by its name alone.`,
        );
      } else if (!isPlainImmutableId(id)) {
        throw refusal("ResourcePinInvalid", `${what} is pinned to an immutable id that is no plain text.`);
      }
    }
    if (declared.provider === "compute" && !(await this.computeAvailable(ctx, { connection, type: declared.type, instance }, permissionsOf(declared)))) {
      throw refusal("ResourceInstanceInvalid", "The compute resource is unavailable on this connection.");
    }
    const row = {
      workflow,
      resource,
      connection,
      instance: this.canonicalizeBindingId(declared, instance),
      provider: declared.provider,
      type: declared.type,
      ...Record.getSomes({ immutableId: maybeImmutableId }),
    };
    return row;
  }

  /**
   * Binds a declared resource to one resource of one of the organization's connections, replacing what it was bound to:
   * the organization's binding is its consent to the workflow using that resource, and every call of a run checks it.
   * `bindAll` of this one binding.
   */
  bind(ctx: ResourceWrites, input: ResourceBinding): Promise<void> {
    return this.bindAll(ctx, { workflow: input.workflow, bindings: [Struct.omit(input, ["workflow"])] });
  }

  /**
   * Binds every resource a deploy binds of one workflow, as `bind` binds each, in one transaction. The immutable ids on
   * each connection a binding names are checked once, from the workflow's bindings as they are when every one of these
   * is written, so a binding stored before, which one of these replaces, never decides them. Anything refused leaves
   * every row as it was.
   */
  async bindAll(ctx: ResourceWrites, { workflow, bindings }: WorkflowBindings): Promise<void> {
    const written = new Map<string, { readonly row: BindingRow; readonly maybeStored: Option.Option<StoredBinding> }>();
    for (const binding of bindings) {
      if (written.has(binding.resource)) throw refusal("ResourceBoundTwice", `resource ${binding.resource} of ${workflow} is bound twice in one deploy`);
      const row = await this.checkedBinding(ctx, { workflow, ...binding });
      written.set(binding.resource, { row, maybeStored: await this.findBinding(ctx, { workflow, resource: binding.resource }) });
    }
    const findFinished: FindBindingRow = (resource) =>
      Option.match(Option.fromUndefinedOr(written.get(resource)), {
        onNone: () => this.findBinding(ctx, { workflow, resource }),
        onSome: ({ row }) => Promise.resolve(Option.some(row)),
      });
    for (const connection of new Set([...written.values()].map(({ row }) => row.connection))) {
      await this.refuseConflictingIds({ workflow, connection }, findFinished);
    }
    // Nothing is refused past here: every row is written.
    for (const { row, maybeStored } of written.values()) {
      await Option.match(maybeStored, { onNone: () => ctx.db.insert("resourceBindings", row), onSome: ({ _id }) => ctx.db.replace(_id, row) });
    }
  }

  /**
   * Binds as an owner does from the app, which reads no immutable id. A resource that carries one keeps the id it is
   * stored with when it is bound again to the same instance on the same connection, and is refused otherwise, since only
   * the deploy reads an id from the resource's connector: no binding of one is written without its id this way.
   */
  async bindKeepingPin(ctx: ResourceWrites, input: Omit<ResourceBinding, "immutableId">): Promise<void> {
    const declared = this.declared(input);
    if (!this.carriesImmutableId(declared)) return this.bind(ctx, input);
    const instance = this.canonicalizeBindingId(declared, input.instance);
    const maybePin = pipe(
      await this.findBinding(ctx, input),
      Option.filter((stored) => stored.connection === input.connection && stored.instance === instance && isSameType(stored, declared)),
      Option.flatMap((stored) => Option.fromUndefinedOr(stored.immutableId)),
    );
    if (Option.isNone(maybePin)) {
      throw refusal(
        "ResourcePinRequired",
        `resource ${input.resource} of ${input.workflow} is reached by its immutable id, which the deploy reads from its connector: bind it in the organization's manifest and deploy`,
      );
    }
    return this.bind(ctx, { ...input, immutableId: maybePin.value });
  }

  /**
   * Points every binding on `from` at `to` instead, the connection `from` moved to when the organization replaced its
   * connector, as `bind` does. A binding whose workflow no longer declares it is checked against nothing, so only its
   * connection changes.
   */
  async moveBindings(ctx: ResourceWrites, { from, to }: { readonly from: string; readonly to: string }): Promise<number> {
    if (from === to) return 0;
    let moved = 0;
    for (;;) {
      const bindings = await ctx.db
        .query("resourceBindings")
        .withIndex("by_connection", (q) => q.eq("connection", from))
        .take(256);
      if (bindings.length === 0) break;
      for (const binding of bindings) {
        const { _id, workflow, resource, instance } = binding;
        if (Option.exists(this.declarations.findResource(workflow, resource), (declared) => isSameType(declared, binding))) {
          await this.bind(ctx, {
            workflow,
            resource,
            connection: to,
            instance,
            ...Record.getSomes({ immutableId: Option.fromUndefinedOr(binding.immutableId) }),
          });
          continue;
        }
        await ctx.db.patch(_id, { connection: to });
      }
      moved += bindings.length;
    }
    return moved;
  }

  /** Takes a binding away, declared still or not, so one left from a removed declaration can go too. */
  async unbind(ctx: ResourceWrites, input: OfWorkflow): Promise<void> {
    const maybeExisting = await this.findBinding(ctx, input);
    if (Option.isNone(maybeExisting)) return;
    await ctx.db.delete(maybeExisting.value._id);
  }

  /**
   * The connection and instance a run of `step` reaches `resource` on: refused unless the step's access lists it and the
   * organization bound it. Answers why otherwise, in words a step's record can keep.
   */
  async ofRun(ctx: ResourceReads, { workflow, step, resource }: OfWorkflow & { readonly step: string }): Promise<ResourceOfRun> {
    const refused = (reason: string): ResourceOfRun => ({ status: "refused", reason });
    if (this.declarations.workerResources(workflow).includes(resource)) return refused("A worker-provided model has no connector operations.");
    const maybeStep = this.declarations.findStep(workflow, step);
    if (Option.isNone(maybeStep)) return refused(`${workflow} has no step ${step} on this organization's server`);
    if (!resourcesOfStep(maybeStep.value).includes(resource))
      return refused(`step ${step} of ${workflow} does not list the resource ${resource} in its access`);
    const maybeDeclared = this.declarations.findResource(workflow, resource);
    if (Option.isNone(maybeDeclared)) return refused(`${workflow} declares no resource ${resource}`);
    if (isComputeWorker(maybeDeclared.value)) return refused(`${resource} is the machines the step runs on, which have no functions to call`);
    return Result.match(await this.resolve(ctx, { workflow, resource }, maybeDeclared.value), {
      onFailure: (reason) => refused(`resource ${resource} of ${workflow} is unbound: ${reason}`),
      onSuccess: (bound): ResourceOfRun => ({ status: "bound", bound }),
    });
  }
}
