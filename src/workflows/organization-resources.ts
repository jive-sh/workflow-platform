import type { DocumentByName } from "convex/server";
import { ConvexError } from "convex/values";
import { Array as Arr, Equal, Option, pipe, Record, Result, Struct } from "effect";
import { validComputeInstance, validDigitalOceanShareId } from "../compute/instance";
import { workflowHolder } from "../compute/tables";
import { everyRow } from "../rows";
import { computeWorker, isModelAlternative, type BoundResource, type ResourceDeclaration } from "../graph";
import { permissionsOf, resourcesOfStep, type WorkflowDeclarations } from "./declarations";
import { isSafeBoundId } from "./resource-call";
import { findNewest, StepRunUses, type ResourceUseRecords } from "./resource-uses";
import type {
  ConnectorConnection,
  ConnectorGrant,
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

/** Convex limits a single array, including a complete connector grant replacement, to 8,192 entries. */
const MAX_CONNECTOR_GRANTS = 8192;

interface OfWorkflow {
  readonly workflow: string;
  readonly resource: string;
}

type StoredBinding = DocumentByName<ResourceDataModel, "resourceBindings">;
/** A binding as it is stored, or is about to be. */
type BindingRow = Omit<StoredBinding, "_id" | "_creationTime">;
/** One binding of a workflow by its resource's name, from the table or from bindings about to be written. */
type FindBindingRow = (resource: string) => Promise<Option.Option<BindingRow>>;
/** Every grant a workflow holds on one connection, as the connector's `allow` replaces them. */
interface ConnectionGrants {
  readonly connection: string;
  readonly holder: string;
  readonly grants: ReadonlyArray<ConnectorGrant>;
}

/** The resource a run may call, or why it may not, in words a step's record can keep. */
export type ResourceOfRun = { readonly status: "bound"; readonly bound: BoundResource } | { readonly status: "refused"; readonly reason: string };

const inWords = ({ provider, type }: Pick<ResourceDeclaration, "provider" | "type">): string => `${provider} ${type}`;
const isSameType = (one: Pick<ResourceDeclaration, "provider" | "type">, other: Pick<ResourceDeclaration, "provider" | "type">): boolean =>
  one.provider === other.provider && one.type === other.type;
const isComputeWorker = (declared: Pick<ResourceDeclaration, "provider" | "type">): boolean => isSameType(declared, computeWorker);
const refusal = (tag: string, message: string) => new ConvexError({ tag, message });
/** An immutable id a binding is pinned to is text a grant can hold, as an instance's id is (`isSafeBoundId`). */
const isPlainImmutableId = (id: string): boolean => isSafeBoundId({ id, reach: id, parts: {} }) && !id.includes("/");
/** The one compute connector's system that compares a share pin, and names each share by UUID. */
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
    /** The permissions of a declaration whose grants its provider pins to a bound resource's immutable id (`pinnedPermissionsOf`). */
    private readonly pinnedPermissionsOf: (declared: ResourceDeclaration) => ReadonlyArray<string> = () => [],
  ) {}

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

  /** Refuses to replace grants a machine of the workflow still runs on, started before machines kept a receipt. */
  private async refuseLegacyMachines(ctx: ResourceWrites, { workflow, connection }: { readonly workflow: string; readonly connection: string }): Promise<void> {
    const maybeAddress = this.inventory.findAddress(connection);
    let remaining = MAX_CONNECTOR_GRANTS;
    for (const state of ["starting", "running"] as const) {
      const live = await ctx.db
        .query("computeLaunches")
        .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", state))
        .take(remaining + 1);
      if (live.length > remaining) throw new Error("Too many live machines to replace grants safely");
      remaining -= live.length;
      const isLegacy = live.some(
        (row) =>
          row.holder === workflowHolder(workflow) &&
          Option.isNone(Option.fromUndefinedOr(row.receipt)) &&
          Option.exists(
            maybeAddress,
            ({ connector, componentConnection }) =>
              row.connection === componentConnection &&
              Option.getOrElse(
                Option.map(Option.fromUndefinedOr(row.assignment), ({ mount }) => mount === connector.mount),
                () => true,
              ),
          ),
      );
      // A legacy worker has no creator receipt. The old installation must finish its cleanup before cutover.
      if (isLegacy) throw refusal("ComputeDrainRequired", "Drain legacy workers before replacing their grants.");
    }
  }

  /** Apply only the declared permissions, on exactly the instances bound to this connection. */
  private async regrant(
    ctx: ResourceWrites,
    input: { readonly workflow: string; readonly connection: string },
    maybeChecked: Option.Option<ConnectorConnection>,
  ): Promise<void> {
    const findStored: FindBindingRow = (resource) => this.findBinding(ctx, { workflow: input.workflow, resource });
    const maybeGrants = await this.grantsOn(ctx, input, maybeChecked, findStored);
    if (Option.isSome(maybeGrants)) await this.inventory.allow(ctx, maybeGrants.value);
  }

  /**
   * The declared permissions of the workflow's bindings on this connection, as `findRow` reads them, or none for a
   * connection no connector of the organization has. Refuses a pin the bindings can't keep, more grants than a
   * connector takes, and a connection a machine started before machines kept a receipt still runs on.
   */
  private async grantsOn(
    ctx: ResourceWrites,
    input: { readonly workflow: string; readonly connection: string },
    maybeChecked: Option.Option<ConnectorConnection>,
    findRow: FindBindingRow,
  ): Promise<Option.Option<ConnectionGrants>> {
    if (Option.isNone(this.inventory.findAddress(input.connection))) return Option.none();
    const maybeAccount = Option.isSome(maybeChecked) ? maybeChecked : await this.inventory.findConnection(ctx, input.connection);
    if (Option.isNone(maybeAccount)) return Option.none();
    const { system, types } = maybeAccount.value;
    const grants: Array<ConnectorGrant> = [];
    const pins = new Map<string, Option.Option<string>>();
    for (const { declared, binding } of await this.boundOn(input, findRow)) {
      const { instance, connection, provider } = binding;
      const permissions = permissionsOf(declared);
      const pinned = this.pinnedPermissionsOf(declared);
      const maybePin = Option.fromUndefinedOr(binding.immutableId);
      // Granting by name what was bound to one resource would let the workflow reach another that later has its name.
      if (Option.isSome(maybePin) && pinned.length === 0) {
        throw refusal(
          "ResourcePinInvalid",
          `Resource ${binding.resource} of ${input.workflow} is pinned to an immutable id, and its provider pins none of the permissions it declares.`,
        );
      }
      if (provider === "compute" && Option.isSome(maybePin) && system !== DIGITALOCEAN) {
        throw refusal("ResourcePinInvalid", "The installed connector does not support the filesystem mount pin.");
      }
      if (pinned.length > 0) {
        // The connector combines matching grants. A second grant must authorize the same resource.
        const key = JSON.stringify([declared.type, instance]);
        if (Option.exists(Option.fromUndefinedOr(pins.get(key)), (maybeOther) => !Equal.equals(maybeOther, maybePin))) {
          throw refusal("ResourcePinConflict", `Bindings that pin ${instance} on ${connection} must agree on its immutable ID.`);
        }
        pins.set(key, maybePin);
      }
      if (provider === "compute" && !(await this.computeAvailable(ctx, binding, permissions))) continue;
      grants.push(
        ...permissions.map((permission) => ({
          resourceType: declared.type,
          instance,
          permission,
          maybeImmutableId: Option.filter(maybePin, () => pinned.includes(permission)),
        })),
      );
    }
    if (grants.length > MAX_CONNECTOR_GRANTS) throw new Error("Too many connector grants to replace safely");
    if (types.some(isComputeWorker)) await this.refuseLegacyMachines(ctx, input);
    return Option.some({ connection: input.connection, holder: workflowHolder(input.workflow), grants });
  }

  /**
   * A removed declaration has no bind call at deploy. Revoke its stale grants as part of registration, on every connection
   * one of the workflow's compute bindings names; past what one transaction reads, registration is refused (`TooManyRows`).
   */
  async reconcileComputeBindings(ctx: ResourceWrites, workflow: string): Promise<void> {
    const bindings = await everyRow(`the compute bindings of ${workflow}`, (most) =>
      ctx.db
        .query("resourceBindings")
        .withIndex("by_provider_workflow", (q) => q.eq("provider", "compute").eq("workflow", workflow))
        .take(most),
    );
    const connections = new Set(bindings.map(({ connection }) => connection));
    for (const connection of connections) await this.regrant(ctx, { workflow, connection }, Option.none());
  }

  /**
   * The row `bind` writes for one binding, once every check on that binding alone holds, with the connection it names:
   * the resource is declared and no worker's own model, the connection is the organization's and provides its type, it
   * names one instance, its pin is one its provider takes, and a compute resource is available.
   */
  private async checkedBinding(ctx: ResourceReads, input: ResourceBinding): Promise<{ readonly row: BindingRow; readonly account: ConnectorConnection }> {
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
      const pinned = this.pinnedPermissionsOf(declared);
      if (declared.provider === "compute") {
        if (pinned.length === 0 || account.system !== DIGITALOCEAN || !validDigitalOceanShareId(id)) {
          throw refusal("ResourcePinInvalid", `${what} can pin only a declared DigitalOcean filesystem mount to a share UUID.`);
        }
      } else if (pinned.length === 0) {
        throw refusal("ResourcePinInvalid", `${what} declares no permission its provider pins to an immutable id, so it is bound by its name alone.`);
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
    return { row, account };
  }

  /**
   * Binds a declared resource to one resource of one of the organization's connections, replacing what it was bound to,
   * and grants the workflow the declared permissions on it at the connector, in the same transaction: the organization's
   * binding is its consent to the workflow using that resource. The grant on a connection it was bound to before is
   * taken away. A permission the connector doesn't have refuses the binding. `bindAll` of this one binding.
   */
  bind(ctx: ResourceWrites, input: ResourceBinding): Promise<void> {
    return this.bindAll(ctx, { workflow: input.workflow, bindings: [Struct.omit(input, ["workflow"])] });
  }

  /**
   * Binds every resource a deploy binds of one workflow, as `bind` binds each, in one transaction. Each connection's
   * grants are worked out once, from the workflow's bindings as they are when every one of these is written, so a
   * binding stored before, which one of these replaces, never decides them. Anything refused, any one binding or a
   * connection's grants, leaves every row and every grant as it was.
   */
  async bindAll(ctx: ResourceWrites, { workflow, bindings }: WorkflowBindings): Promise<void> {
    const written = new Map<string, { readonly row: BindingRow; readonly account: ConnectorConnection; readonly maybeStored: Option.Option<StoredBinding> }>();
    for (const binding of bindings) {
      if (written.has(binding.resource)) throw refusal("ResourceBoundTwice", `resource ${binding.resource} of ${workflow} is bound twice in one deploy`);
      const { row, account } = await this.checkedBinding(ctx, { workflow, ...binding });
      written.set(binding.resource, { row, account, maybeStored: await this.findBinding(ctx, { workflow, resource: binding.resource }) });
    }
    const findFinished: FindBindingRow = (resource) =>
      Option.match(Option.fromUndefinedOr(written.get(resource)), {
        onNone: () => this.findBinding(ctx, { workflow, resource }),
        onSome: ({ row }) => Promise.resolve(Option.some(row)),
      });
    // Each connection a binding names, then each one a binding leaves, whose grants come from the bindings left on it.
    const connections = new Map<string, Option.Option<ConnectorConnection>>();
    for (const { row, account } of written.values()) connections.set(row.connection, Option.some(account));
    for (const { row, maybeStored } of written.values()) {
      const maybeLeft = Option.filter(maybeStored, (stored) => stored.connection !== row.connection && !connections.has(stored.connection));
      if (Option.isSome(maybeLeft)) connections.set(maybeLeft.value.connection, Option.none());
    }
    const allowed: Array<ConnectionGrants> = [];
    for (const [connection, maybeChecked] of connections) {
      allowed.push(...Arr.fromOption(await this.grantsOn(ctx, { workflow, connection }, maybeChecked, findFinished)));
    }
    // Nothing is refused past here: every row and every connection's grants are written.
    for (const { row, maybeStored } of written.values()) {
      await Option.match(maybeStored, { onNone: () => ctx.db.insert("resourceBindings", row), onSome: ({ _id }) => ctx.db.replace(_id, row) });
    }
    for (const grants of allowed) await this.inventory.allow(ctx, grants);
  }

  /**
   * Binds as an owner does from the app, which reads no immutable id. A resource whose provider pins a permission the
   * workflow declares keeps the id it is stored with when it is bound again to the same instance on the same connection,
   * and is refused otherwise, since only the deploy reads an id from the resource's connector: no grant of a pinned
   * permission is written without its id this way.
   */
  async bindKeepingPin(ctx: ResourceWrites, input: Omit<ResourceBinding, "immutableId">): Promise<void> {
    const declared = this.declared(input);
    const pinned = this.pinnedPermissionsOf(declared);
    if (pinned.length === 0) return this.bind(ctx, input);
    const instance = this.canonicalizeBindingId(declared, input.instance);
    const maybePin = pipe(
      await this.findBinding(ctx, input),
      Option.filter((stored) => stored.connection === input.connection && stored.instance === instance && isSameType(stored, declared)),
      Option.flatMap((stored) => Option.fromUndefinedOr(stored.immutableId)),
    );
    if (Option.isNone(maybePin)) {
      throw refusal(
        "ResourcePinRequired",
        `resource ${input.resource} of ${input.workflow} grants ${pinned.join(", ")} only pinned to its immutable id, which the deploy reads from its connector: bind it in the organization's manifest and deploy`,
      );
    }
    return this.bind(ctx, { ...input, immutableId: maybePin.value });
  }

  /**
   * Points every binding on `from` at `to` instead, the connection `from` moved to when the organization replaced its
   * connector, as `bind` does: the workflow's grants follow it to `to` and leave `from`. A binding whose workflow no
   * longer declares it keeps nothing to grant, so only its connection changes.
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
        const { _id, workflow, resource, instance, provider } = binding;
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
        if (provider === "compute") await this.regrant(ctx, { workflow, connection: from }, Option.none());
      }
      moved += bindings.length;
    }
    return moved;
  }

  /** Takes a binding away, declared still or not, so one left from a removed declaration can go too, and the grant it made. */
  async unbind(ctx: ResourceWrites, input: OfWorkflow): Promise<void> {
    const maybeExisting = await this.findBinding(ctx, input);
    if (Option.isNone(maybeExisting)) return;
    const { _id, connection } = maybeExisting.value;
    await ctx.db.delete(_id);
    await this.regrant(ctx, { workflow: input.workflow, connection }, Option.none());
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
