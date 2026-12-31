import {
  defineTable,
  type DataModelFromSchemaDefinition,
  type GenericDatabaseReader,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import type { Option } from "effect";
import type { ActivityModelBinding } from "../activity-models";
import type { ComponentFunction } from "../compute/component-function";
import { computeLauncherTables } from "../compute/tables";
import { boundResourceValidator, resourceDeclarationValidator, type BoundResource } from "../graph";
import { modelReport } from "./model-offers";

export const resourceBindingArgs = {
  workflow: v.string(),
  resource: v.string(),
  connection: v.string(),
  instance: v.string(),
};
export const resourceBindingValidator = v.object({ ...resourceBindingArgs, immutableId: v.optional(v.string()) });
export type ResourceBinding = Infer<typeof resourceBindingValidator>;
/** Every binding a deploy makes of one workflow, which `OrganizationResources.bindAll` writes together. */
export interface WorkflowBindings {
  readonly workflow: string;
  readonly bindings: ReadonlyArray<Omit<ResourceBinding, "workflow">>;
}

/**
 * The tables that hold what each declared resource is bound to and how models are reserved, which the organization's
 * `schema.ts` spreads in. Shares the exact `computePreparation` table definition with `computeLauncherTables` so
 * spreading both into `defineSchema` produces one identical schema without conflict.
 */
export const resourceTables = {
  computePreparation: computeLauncherTables.computePreparation,
  /** A run's selected account. An ended run's slot is reused on the next take for this binding. */
  modelRunClaims: defineTable({
    workflow: v.string(),
    run: v.string(),
    resource: v.string(),
    binding: boundResourceValidator,
    model: v.optional(v.string()),
    connection: v.string(),
    instance: v.string(),
  })
    .index("by_workflow_run", ["workflow", "run"])
    .index("by_account", ["connection", "instance"]),
  workerModelReports: defineTable({ ...modelReport.fields, expiresAt: v.number() })
    .index("by_workflow_account", ["workflow", "account"])
    .index("by_workflow_account_device", ["workflow", "account", "device"]),
  resourceBindings: defineTable({
    workflow: v.string(),
    resource: v.string(),
    connection: v.string(),
    /** What the workflow declared when it was bound. A declaration changed since leaves the resource unbound. */
    provider: v.string(),
    type: v.string(),
    instance: v.string(),
    immutableId: resourceBindingValidator.fields.immutableId,
  })
    .index("by_workflow_resource", ["workflow", "resource"])
    .index("by_provider_workflow", ["provider", "workflow"])
    .index("by_provider_type", ["provider", "type"])
    .index("by_connection", ["connection"]),
};

/** A declared resource a workflow cannot start without, and why it counts as unbound. */
export const unboundResourceValidator = v.object({ workflow: v.string(), resource: v.string(), reason: v.string() });
export type UnboundResource = Infer<typeof unboundResourceValidator>;

/**
 * The latest use of a bound resource that ended, by the time it ended: a run of a step whose access names the resource,
 * or a machine the compute launcher started for it. `worked` is a step run that reached an end state; `failed` is a step
 * run that failed, or a machine that never started, failed, timed out or vanished. `unused` is a resource no such record
 * names yet. A use still under way counts once it ends.
 */
export const resourceUseValidator = v.union(
  v.object({ status: v.literal("worked"), at: v.number(), step: v.string(), endState: v.string() }),
  v.object({ status: v.literal("failed"), at: v.number(), by: v.union(v.literal("step"), v.literal("machine")), name: v.string(), reason: v.string() }),
  v.object({ status: v.literal("unused") }),
);
export type ResourceUse = Infer<typeof resourceUseValidator>;
export type EndedResourceUse = Exclude<ResourceUse, { status: "unused" }>;

const requirement = { name: v.string(), ...resourceDeclarationValidator.fields };
/** A requirement as a member reads it: a bound one also says how its latest use ended. */
export const resourceRequirementWithUseValidator = v.union(
  v.object({ ...requirement, status: v.literal("bound"), binding: boundResourceValidator, use: resourceUseValidator }),
  v.object({ ...requirement, status: v.literal("unbound"), reason: v.string() }),
);
export type ResourceRequirementWithUse = Infer<typeof resourceRequirementWithUseValidator>;
/** A requirement and whether it is met, without its latest use, which starting work never reads. */
export type ResourceRequirement =
  Extract<ResourceRequirementWithUse, { status: "unbound" }> | Omit<Extract<ResourceRequirementWithUse, { status: "bound" }>, "use">;

/** One connection of an organization's connector, with the resource types that connector provides. */
export interface ConnectorConnection {
  readonly connection: string;
  readonly system: string;
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
}

/** One grant on a connector, as its `connection.allow` takes it. */
export interface ConnectorGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
  readonly maybeImmutableId: Option.Option<string>;
}

/** A connection id resolved to its connector mount, system identity, and component-local connection id. */
export interface ConnectorAddress {
  readonly connector: {
    readonly mount: string;
    readonly identity: { readonly system: string };
  };
  readonly componentConnection: string;
}

/** Enabled compute connection metadata returned by the connector inventory. */
export interface ComputeConnectionInfo {
  readonly mount: string;
  readonly providerAccountId: string;
  readonly permissions: ReadonlyArray<string>;
}

/** A query's or mutation's `runQuery`, the only thing the connector inventory reads through. */
export interface InventoryReader {
  runQuery(reference: ComponentFunction<"query">, args: Record<string, unknown>): Promise<unknown>;
}

/** A mutation's `runMutation`, which the connector inventory writes grants through. */
export interface InventoryWriter {
  runMutation(reference: ComponentFunction<"mutation">, args: Record<string, unknown>): Promise<unknown>;
}

/** Structural connector inventory contract required by `OrganizationResources`. */
export interface ResourceConnectorInventory {
  findAddress(connection: string): Option.Option<ConnectorAddress>;
  findConnection(ctx: InventoryReader, connection: string): Promise<Option.Option<ConnectorConnection>>;
  findComputeConnection(ctx: InventoryReader, connection: string, type: string): Promise<Option.Option<ComputeConnectionInfo>>;
  allow(ctx: InventoryWriter, input: { readonly connection: string; readonly holder: string; readonly grants: ReadonlyArray<ConnectorGrant> }): Promise<void>;
}

/** Structural connector inventory contract required by `OrganizationModels`. */
export interface ModelConnectorInventory {
  inferenceAvailable(ctx: InventoryReader, bound: { readonly connection: string; readonly instance: string }, holder: string): Promise<boolean>;
  findModelCapacity(ctx: InventoryReader, binding: BoundResource, holder: string, model: string): Promise<Option.Option<ActivityModelBinding>>;
}

export type ResourceDataModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof resourceTables & typeof computeLauncherTables, true>>;
/** Only `query` of the database, so a server whose schema has more tables than these gives its own. */
export type ResourceReads = Pick<GenericQueryCtx<ResourceDataModel>, "runQuery"> &
  InventoryReader & { readonly db: Pick<GenericDatabaseReader<ResourceDataModel>, "query"> };
export type ResourceWrites = Pick<GenericMutationCtx<ResourceDataModel>, "db" | "runQuery"> & InventoryReader & InventoryWriter;
/** What a step's resources are bound to, by the names it declares them under. */
export type ResourceBindings = Readonly<Record<string, BoundResource>>;
