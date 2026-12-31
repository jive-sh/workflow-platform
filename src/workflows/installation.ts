import { ConvexError } from "convex/values";
import { Result } from "effect";
import type { AdmissionModel } from "./admission";
import { WorkflowDeclarations } from "./declarations";
import { refuseWorkflowListsThatDiffer } from "./install";
import { installedWorkflowsOf, type OrganizationWorkflow } from "./installed";
import type { WorkerModelResources } from "./model-offers";
import { OrganizationModels } from "./models";
import { OrganizationResources } from "./organization-resources";
import { boundCallResolver, type BoundCallProviders } from "./resource-call";
import type { ResourceUseRecords } from "./resource-uses";
import type { ConnectorConnection, InventoryReader, ModelConnectorInventory, ResourceConnectorInventory, ResourceDataModel } from "./resources";
import type { SpendingModel } from "./spending-limit";
import { encodedTaskFields } from "./task-fields";

/** The tables the functions over an organization's workflows read and write. */
export type WorkflowModel = ResourceDataModel & SpendingModel & AdmissionModel;

/**
 * The organization's own connectors, as the functions over its workflows read them: what `OrganizationResources` and
 * `OrganizationModels` need, every connection of every installed connector, and the installed connectors that provide a
 * kind of resource whatever connections they have. `jive-abstract-organization`'s `ConnectorInventory` is one.
 */
export interface WorkflowConnectorInventory extends ResourceConnectorInventory, ModelConnectorInventory {
  connections(ctx: InventoryReader): Promise<ReadonlyArray<ConnectorConnection>>;
  providing(ctx: InventoryReader, provider: string): Promise<ReadonlyArray<unknown>>;
}

export interface WorkflowInstallation {
  /** The Jive organization whose server this is. */
  readonly organization: string;
  /** The model resources each workflow's own workers provide, by the workflow's name: `{}` where every model is a connector's. */
  readonly workerModelResources: WorkerModelResources;
  /** The names `installWorkflows` installed a component under (`installed.ts`). */
  readonly workflowNames: ReadonlyArray<string>;
  /** The workflows' definitions (`installedWorkflows.ts`); definitions naming other workflows than `workflowNames` are refused. */
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  /** The app's `components` (generated, or `componentsGeneric()`), where each workflow's component is found under its name. */
  readonly components: Readonly<Record<string, object>>;
  readonly inventory: WorkflowConnectorInventory;
  /** Where uses of the workflows' resources are recorded beside their step runs (`machineLaunchUses` with the compute launcher), read for `requirements`. */
  readonly otherUses: ReadonlyArray<ResourceUseRecords>;
  /** The resource providers whose operations a run's bound call is checked against (`boundCallResolver`). */
  readonly boundCalls: BoundCallProviders;
}
export type Installation = ReturnType<typeof workflowInstallation>;

/** What an organization installed, as every function over its workflows reads it. */
export const workflowInstallation = (input: WorkflowInstallation) => {
  const { organization, workerModelResources, workflowNames, workflows, components, inventory, otherUses } = input;
  refuseWorkflowListsThatDiffer({ workflowNames, workflows });
  const { list, byName, installed } = installedWorkflowsOf({ workflows, components });
  const boundCalls = boundCallResolver(input.boundCalls);
  const declarations = new WorkflowDeclarations(byName, workerModelResources);
  const resources = new OrganizationResources(
    declarations,
    inventory,
    otherUses,
    boundCalls.canonicalBindingId,
    boundCalls.pinnedPermissionsOf,
    boundCalls.requiresImmutableId,
  );
  const models = new OrganizationModels(declarations, inventory);
  /** Task fields as Convex stores them, refused where the workflow's task schema does. */
  const checkedFields = (workflow: string, fields: unknown): object =>
    Result.getOrThrowWith(
      encodedTaskFields({ workflow: installed(workflow).definition, fields }),
      (message) => new ConvexError({ tag: "InvalidTaskFields", message }),
    );
  return { organization, components, list, installed, inventory, declarations, resources, models, boundCalls, checkedFields };
};
