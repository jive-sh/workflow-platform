import type { GenericDataModel, GenericMutationCtx } from "convex/server";
import { Array as Arr, Option, Predicate, Record, pipe } from "effect";
import { computeWorker, type BoundResource } from "../graph";
import { allows, declaredResource, resourcesOf } from "../graph-reads";
import type { ComputeLauncherInput, WorkerCapability } from "./bindings";
import { computeLauncherFunctions } from "./launcher";
import { prepareCompute, requireActiveCompute, type PrepareComputeInput } from "./prepare";
import { workflowHolder } from "./tables";

const read = (value: unknown, name: string): Option.Option<unknown> => (Predicate.isObject(value) ? Option.fromNullishOr(value[name]) : Option.none());

const isWorkersModule = (value: unknown): value is WorkerCapability["workers"] =>
  Predicate.isObject(value) &&
  Predicate.isNotNullish(value["createBound"]) &&
  Predicate.isNotNullish(value["getBound"]) &&
  Predicate.isNotNullish(value["removeBound"]);

const findBoundWorkers = (components: Readonly<Record<string, object>>, mount: string): Option.Option<WorkerCapability["workers"]> =>
  pipe(
    read(components, mount),
    Option.flatMap((component) => read(component, "workers")),
    Option.filter(isWorkersModule),
  );

/**
 * Host-level compute launcher configuration: wires activation gating (`requireActiveCompute`), bound-worker capability
 * resolution, and `prepareCompute` around `computeLauncherFunctions` without duplicating scheduling logic.
 */
export interface ComputeHostLauncherInput extends Pick<
  ComputeLauncherInput,
  | "organization"
  | "module"
  | "mount"
  | "workerModule"
  | "maybeWorkerScopedPool"
  | "workflows"
  | "components"
  | "readSpendingLimit"
  | "findOrganizationIssuer"
  | "findSigningKey"
  | "signWorkerToken"
> {
  readonly connectors: {
    readonly organization: string;
    readonly installed: ReadonlyArray<{ readonly mount: string }>;
  };
  readonly resources: Pick<ComputeLauncherInput["resources"], "requirementsFor" | "findAvailableModel" | "modelChoiceAvailable"> & {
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
 * organization's Convex app, gating resource reads and capability grants on `computePreparation` activation.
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
    workflows,
    components,
    resources: {
      async requirementsFor(ctx, workflow) {
        await requireActiveCompute(ctx.db, scope);
        return await resources.requirementsFor(ctx, workflow);
      },
      findAvailableModel: (ctx, workflow, names, bound) => resources.findAvailableModel(ctx, workflow, names, bound),
      modelChoiceAvailable: (ctx, workflow, group, bound) => resources.modelChoiceAvailable(ctx, workflow, group, bound),
      async findWorkerCapability(ctx, request) {
        await requireActiveCompute(ctx.db, scope);
        const { workflow, step, resource, binding, permission } = request;
        if (permission !== "run") return Option.none();
        const maybeWorkflow = Option.fromUndefinedOr(byName.get(workflow));
        if (Option.isNone(maybeWorkflow)) return Option.none();
        const { graph } = maybeWorkflow.value;
        const maybeStep = Arr.findFirst(graph.steps, (one) => one.id === step);
        const maybeDeclared = declaredResource(graph, resource);
        const stepAllows = Option.exists(maybeStep, (entry) => Option.isSome(Option.fromUndefinedOr(entry.machine)) && resourcesOf(entry).includes(resource));
        const declarationAllows = Option.exists(maybeDeclared, (declared) => allows(declared, { ...computeWorker, permission: "run" }));
        if (!stepAllows || !declarationAllows) return Option.none();
        const maybeCurrent = Option.flatMap(await resources.findBoundFor(ctx, { workflow, step }), Record.get(resource));
        const matchesBinding = Option.exists(
          maybeCurrent,
          (current) =>
            current.provider === binding.provider &&
            current.type === binding.type &&
            current.connection === binding.connection &&
            current.instance === binding.instance &&
            current.connection.startsWith(`${mount}:`),
        );
        if (!matchesBinding) return Option.none();
        return Option.map(findBoundWorkers(components, mount), ({ createBound, getBound, removeBound }) => ({
          caller: { organization, holder: workflowHolder(workflow) },
          workers: { createBound, getBound, removeBound },
        }));
      },
    },
    readSpendingLimit: input.readSpendingLimit,
    findOrganizationIssuer: input.findOrganizationIssuer,
    findSigningKey: input.findSigningKey,
    signWorkerToken: input.signWorkerToken,
  });

  return {
    ...platform,
    prepare: prepareCompute({ ...scope, components, module, maybeMigrateLegacyBindings: input.maybeMigrateLegacyBindings }),
  };
};
