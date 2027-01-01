import type { GenericDataModel, GenericMutationCtx } from "convex/server";
import { Array as Arr, Option, Record } from "effect";
import { computeWorker, type BoundResource } from "../graph";
import { allows, declaredResource, resourcesOf } from "../graph-reads";
import type { ComputeLauncherInput } from "./bindings";
import { computeLauncherFunctions } from "./launcher";
import { prepareCompute, requireActiveCompute, type PrepareComputeInput } from "./prepare";

/** The launcher's resource hooks the host passes on unchanged. */
type PassedResource = "requirementsFor" | "findAvailableModel" | "modelChoiceAvailable" | "findConnectionsOfAccount";

/**
 * Host-level compute launcher configuration: wires activation gating (`requireActiveCompute`), the check that a step's
 * machine may run on its binding, and `prepareCompute` around `computeLauncherFunctions` without duplicating scheduling logic.
 */
export interface ComputeHostLauncherInput extends Pick<
  ComputeLauncherInput,
  | "organization"
  | "module"
  | "mount"
  | "workerModule"
  | "maybeWorkerScopedPool"
  | "connector"
  | "workflows"
  | "components"
  | "readSpendingLimit"
  | "findOrganizationSiteUrl"
  | "getWorkerSessionToken"
> {
  readonly connectors: {
    readonly organization: string;
    readonly installed: ReadonlyArray<{ readonly mount: string }>;
  };
  readonly resources: Pick<ComputeLauncherInput["resources"], PassedResource> & {
    /** Current bound resources listed in `step`'s access for `workflow`, or none when the step lists none. */
    findBoundFor(
      ctx: GenericMutationCtx<GenericDataModel>,
      input: { readonly workflow: string; readonly step: string },
    ): Promise<Option.Option<Readonly<Record<string, BoundResource>>>>;
  };
  readonly maybeMigrateLegacyBindings: PrepareComputeInput["maybeMigrateLegacyBindings"];
}

/**
 * Builds the full compute launcher module (`wake`, `launch`, `launched`, `claim`, `worker`, `settle`, `prepare`) for an
 * organization's Convex app, gating resource reads and machine starts on `computePreparation` activation.
 */
export const computeHostLauncherFunctions = (input: ComputeHostLauncherInput) => {
  const { organization, connectors, workflows, mount, module, maybeWorkerScopedPool, components, resources } = input;
  if (!organization || connectors.organization !== organization || connectors.installed.filter((one) => one.mount === mount).length !== 1) {
    throw new Error("Compute requires one installed connector of this organization");
  }
  const scope = { organization, mount, maybeWorkerScopedPool };
  const byName = new Map(workflows.map((one) => [one.name, one]));

  const platform = computeLauncherFunctions({
    organization,
    module,
    mount,
    workerModule: input.workerModule,
    maybeWorkerScopedPool,
    connector: input.connector,
    workflows,
    components,
    resources: {
      async requirementsFor(ctx, workflow) {
        await requireActiveCompute(ctx.db, scope);
        return await resources.requirementsFor(ctx, workflow);
      },
      findAvailableModel: (ctx, names, bound) => resources.findAvailableModel(ctx, names, bound),
      modelChoiceAvailable: (ctx, workflow, group, bound) => resources.modelChoiceAvailable(ctx, workflow, group, bound),
      findConnectionsOfAccount: (ctx, asked) => resources.findConnectionsOfAccount(ctx, asked),
      async mayRunMachine(ctx, request) {
        await requireActiveCompute(ctx.db, scope);
        const { workflow, step, resource, binding, permission } = request;
        if (permission !== "run") return false;
        const maybeWorkflow = Option.fromUndefinedOr(byName.get(workflow));
        if (Option.isNone(maybeWorkflow)) return false;
        const { graph } = maybeWorkflow.value;
        const maybeStep = Arr.findFirst(graph.steps, (one) => one.id === step);
        const maybeDeclared = declaredResource(graph, resource);
        const stepAllows = Option.exists(maybeStep, (entry) => Option.isSome(Option.fromUndefinedOr(entry.machine)) && resourcesOf(entry).includes(resource));
        const declarationAllows = Option.exists(maybeDeclared, (declared) => allows(declared, { ...computeWorker, permission: "run" }));
        if (!stepAllows || !declarationAllows) return false;
        const maybeCurrent = Option.flatMap(await resources.findBoundFor(ctx, { workflow, step }), Record.get(resource));
        return Option.exists(
          maybeCurrent,
          (current) =>
            current.provider === binding.provider &&
            current.type === binding.type &&
            current.connection === binding.connection &&
            current.instance === binding.instance &&
            current.connection.startsWith(`${mount}:`),
        );
      },
    },
    readSpendingLimit: input.readSpendingLimit,
    findOrganizationSiteUrl: input.findOrganizationSiteUrl,
    getWorkerSessionToken: input.getWorkerSessionToken,
  });

  return {
    ...platform,
    prepare: prepareCompute({ ...scope, components, module, maybeMigrateLegacyBindings: input.maybeMigrateLegacyBindings }),
  };
};
