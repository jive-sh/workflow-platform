import type { GenericDataModel, FunctionReference, GenericMutationCtx } from "convex/server";
import { compareValues, convexToJson, type Infer } from "convex/values";
import { Array as Arr, Option, Schema, Struct } from "effect";
import type { AnyWorkflow } from "../definition/workflow";
import { computeResourcesOf, generativeResourceNames, isModelAlternative, warmKeepingOf, type BoundResource, type WorkflowGraph } from "../graph";
import { declaredResource, modelGroupOf, permits, resourcesOf } from "../graph-reads";
import { optionalField } from "../optional-field";
import type * as Wire from "./component-validators";
import type { maybeRegistrationSummary } from "../workflows/component-validators";
import { PLATFORM_MACHINE_FIELDS, type createdMachineValidator, type providerMachineValidator } from "./machine";

/**
 * What the launcher sends with each of the compute connector's `workers.createBound`, `getBound` and `removeBound`, the
 * three only it calls: the connection, the organization, the pool, and whose machine it is. The connector decides
 * nothing else about the caller.
 */
type BoundRequest = {
  connection: string;
  organization: string;
  /** The installed pool ID. */
  id: string;
  /**
   * Whose machine it is: its workflow's `workflowHolder`, the holder string the connector's grants named before 7.0.0. The
   * connector keeps it with the machine it creates, and answers a get or remove only for the same owner.
   */
  owner: string;
};
export type CreateWorker = BoundRequest & {
  spec: Infer<typeof createdMachineValidator> & { pool: string; name: string; environment: Record<string, string> };
};
export type ExistingWorker = BoundRequest & { worker: string };

/**
 * What the launcher sends with each call of the stateless machine contract (8.0.0): the connection, the organization, the
 * pool, the worker id it chose, and its own deployment, which with the organization and the worker id names the machine's
 * label. No owner: the launch row alone proves whose machine it is.
 */
export type MachineRequest = { connection: string; organization: string; id: string; worker: string; deployment: string };
export type CreateMachine = MachineRequest & {
  spec: Omit<Infer<typeof createdMachineValidator>, "filesystems"> & {
    filesystems: Array<CreatedMount>;
    environment: Record<string, string>;
    report: { url: string; secret: string };
  };
};

/**
 * Which of the compute provider's contracts the connector at `mount` implements, as its installed version says: `bound`
 * (`createBound`, `getBound`, `removeBound`: the connector keeps each machine's run), or `machine` (0.8.0's
 * `createMachine`, `getMachine`, `destroyMachine`, `listMachines`: the launcher keeps it, and the machine reports to
 * `workerReportPath(system)`). Either way a launch already started keeps the contract it was started with.
 */
export type ConnectorContract = { readonly contract: "bound" } | { readonly contract: "machine"; readonly system: string };

export interface WorkerRequest {
  readonly workflow: string;
  readonly step: string;
  readonly resource: string;
  readonly permission: "run";
  readonly binding: BoundResource;
}

export type Requirement = { name: string } & ({ status: "bound"; binding: BoundResource } | { status: "unbound"; reason: string });
type RegisteredGroup = NonNullable<WorkflowGraph["modelGroups"]>[string];

/** The app owns its resource inventory and worker sessions. Nothing from a task supplies a binding or a function. */
export interface ComputeLauncherInput {
  readonly organization: string;
  readonly module: string;
  readonly mount: string;
  readonly workerModule: string;
  /** The connector mount's trusted pool setting, for a deployment that is scoped to one pool. */
  readonly maybeWorkerScopedPool: Option.Option<string>;
  readonly connector: ConnectorContract;
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /** The app's components: each installed workflow's by its name, and the compute connector's at `mount`. */
  readonly components: Readonly<Record<string, object>>;
  readonly resources: {
    requirementsFor(ctx: GenericMutationCtx<GenericDataModel>, workflow: string): Promise<ReadonlyArray<Requirement>>;
    /** The model a step without a group would be given now; none when no model it may use is free. */
    findAvailableModel(
      ctx: GenericMutationCtx<GenericDataModel>,
      names: ReadonlyArray<string>,
      bound: Readonly<Record<string, BoundResource>>,
    ): Promise<Option.Option<{ binding: BoundResource }>>;
    /** Whether a choice of a step's model group is free now. */
    modelChoiceAvailable(
      ctx: GenericMutationCtx<GenericDataModel>,
      workflow: string,
      group: RegisteredGroup,
      bound: Readonly<Record<string, BoundResource>>,
    ): Promise<boolean>;
    /** Whether the organization lets a step's machine run on this binding now; false refuses it one. */
    mayRunMachine(ctx: GenericMutationCtx<GenericDataModel>, request: WorkerRequest): Promise<boolean>;
    /**
     * The organization's active connections (the connector's own ids, as a launch keeps them) to the cloud `account` that
     * reach `pool`, which a machine's removal goes through once the connection that started it can't (disconnected, say):
     * removing a machine only lowers what it costs, and its label carries the organization and this deployment. `account`
     * is what the connector's `createMachine` answered. None where there are none.
     */
    findConnectionsOfAccount(
      ctx: GenericMutationCtx<GenericDataModel>,
      asked: { readonly account: string; readonly pool: string },
    ): Promise<ReadonlyArray<string>>;
  };
  readSpendingLimit(ctx: GenericMutationCtx<GenericDataModel>): Promise<{ holds: boolean }>;
  readonly findOrganizationSiteUrl: () => Option.Option<string>;
  /**
   * Resolve a synced session restricted to this launch. Never pass a person's session to a machine. It must give the same
   * token for the same launch and deadline, with no call outside the deployment: the launcher also calls it in the
   * mutation that renews a warm machine's session and in the query that checks the session a warm machine presents.
   */
  readonly getWorkerSessionToken: (launch: { organization: string; worker: string; workflow: string; expiresAt: number }) => Promise<string>;
}

export type Registration = Infer<typeof Wire.registration>;
export type Reservation = Infer<typeof Wire.reservation>;
export type Capacity = Infer<typeof Wire.capacity>;

// The published library is rooted at src. Its component fixture checks these references against codegen.
export interface LauncherComponent {
  workflows: {
    get: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof Wire.maybeRegistration>>;
    registrationSummary: FunctionReference<"query", "internal", { workflow: string }, Infer<typeof maybeRegistrationSummary>>;
  };
  worker: {
    machineDemand: FunctionReference<"mutation", "internal", Infer<typeof Wire.demand>, { start: string[]; drain: string[]; more: boolean }>;
    hasMachineWork: FunctionReference<"query", "internal", Infer<typeof Wire.machineWorkFor>, boolean>;
    waiting: FunctionReference<"query", "internal", Infer<typeof Wire.waitingFor>, Infer<typeof Wire.waitingAnswer>>;
    hasTaken: FunctionReference<"query", "internal", Infer<typeof Wire.takenBy>, boolean>;
  };
}

export type BoundMachine = {
  resource: string;
  binding: BoundResource;
  connection: string;
  pool: string;
  module: string;
  machine: Infer<typeof providerMachineValidator>;
};

const Missing = Schema.OptionFromNullOr(Schema.Never);
/** What a fingerprint says of a resource nobody declared or bound, and of a workflow of no package. */
const NEITHER = Schema.encodeSync(Schema.Struct({ declaration: Missing, binding: Missing }))({ declaration: Option.none(), binding: Option.none() });
const NO_PACKAGE = Schema.encodeSync(Schema.Struct({ package: Missing }))({ package: Option.none() });

type Bound = Readonly<Record<string, BoundResource>>;
/** A filesystem as the connector is asked to mount it: with the immutable ID its binding stores. */
export type CreatedMount = Infer<typeof createdMachineValidator>["filesystems"][number];
/**
 * A step's machine now, and a fingerprint of everything that decides what it runs, its filesystems' bindings and their
 * immutable IDs included; `mounts` is its filesystems as the connector is asked to mount them.
 */
export type FingerprintedMachine = BoundMachine & { identity: string; mounts: ReadonlyArray<CreatedMount> };

/**
 * The machines a workflow's steps may have now, by its registered graph and its bindings: `byStep` for every step with a
 * machine that is bound whole, and `available` for those of them that could also run a task.
 */
export async function boundMachines(input: {
  readonly definition: AnyWorkflow;
  readonly maybeRegistered: Option.Option<Registration>;
  readonly requirements: ReadonlyArray<Requirement>;
  readonly mount: string;
  readonly holdAgents: boolean;
  /** Whether a model is free now, for a step without a group. None to ask lets the step run. */
  readonly maybeModelAvailable: Option.Option<(names: ReadonlyArray<string>, bound: Bound) => Promise<boolean>>;
  /** Whether a choice of a group is free now. With none to ask, the group's steps don't run. */
  readonly maybeModelChoiceAvailable: Option.Option<(group: RegisteredGroup, bound: Bound) => Promise<boolean>>;
  readonly maybeScopedPool: Option.Option<string>;
}) {
  const available: Capacity[] = [];
  const byStep = new Map<string, FingerprintedMachine>();
  const { definition, mount } = input;
  const maybeCurrent = Option.filter(input.maybeRegistered, ({ graph }) => compareValues(graph, definition.graph) === 0);
  if (Option.isNone(maybeCurrent)) return { available, byStep };
  const maybePackage = Option.fromUndefinedOr(maybeCurrent.value.package);
  const maybePackageModule = Option.map(
    Option.filter(maybePackage, ({ name }) => name.length > 0),
    ({ name }) => `${name}/workflows`,
  );
  const isElsewhere = (binding: BoundResource) =>
    Option.exists(
      input.maybeScopedPool,
      (pool) =>
        binding.provider === "compute" &&
        binding.connection.startsWith(mount + ":") &&
        ((binding.type === "worker" && binding.instance !== pool) || (binding.type === "filesystem" && !binding.instance.startsWith(pool + "/"))),
    );
  const bindings = new Map<string, BoundResource>();
  for (const requirement of input.requirements) {
    if (requirement.status === "unbound") {
      if (isModelAlternative(definition.graph, requirement.name)) continue;
      return { available, byStep };
    }
    if (isElsewhere(requirement.binding)) return { available, byStep };
    bindings.set(requirement.name, requirement.binding);
  }
  const boundAs = (name: string) => Option.fromUndefinedOr(bindings.get(name));
  const graph = definition.graph;
  for (const { resource, steps } of computeResourcesOf(graph)) {
    let maybeMost = Option.none<number>();
    const maybeWorker = Option.filter(
      boundAs(resource),
      (binding) =>
        binding.provider === "compute" &&
        binding.type === "worker" &&
        binding.connection.startsWith(mount + ":") &&
        Option.exists(declaredResource(graph, resource), (declaration) => permits(declaration, "run")),
    );
    if (Option.isNone(maybeWorker)) continue;
    const worker = maybeWorker.value;
    const connection = worker.connection.slice(mount.length + 1);
    if (!connection || !worker.instance || /[/*]/.test(worker.instance)) continue;
    const ready: string[] = [];
    for (const id of steps) {
      const maybeStep = Arr.findFirst(graph.steps, (one) => one.id === id);
      const maybeMachine = Option.flatMap(maybeStep, (one) => Option.fromUndefinedOr(one.machine));
      if (Option.isNone(maybeStep) || Option.isNone(maybeMachine)) continue;
      const step = maybeStep.value;
      const spec = Struct.omit(maybeMachine.value, PLATFORM_MACHINE_FIELDS);
      maybeMost = Option.orElse(Option.fromUndefinedOr(maybeMachine.value.most), () => maybeMost);
      const maybeModule = Option.filter(
        Option.orElse(Option.fromUndefinedOr(maybeMachine.value.module), () => maybePackageModule),
        (one) => one.length > 0,
      );
      if (Option.isNone(maybeModule)) continue;
      // A filesystem whose binding stores no immutable ID gives the step no machine: the connector mounts by that ID.
      const mounts = spec.filesystems.flatMap((mounted) => {
        const maybeBound = Option.filter(
          boundAs(mounted.filesystem),
          (binding) =>
            binding.connection === worker.connection &&
            binding.provider === "compute" &&
            binding.type === "filesystem" &&
            /^[^/*]+\/[^/*]+$/.test(binding.instance) &&
            resourcesOf(step).includes(mounted.filesystem) &&
            Option.exists(declaredResource(graph, mounted.filesystem), (declaration) => permits(declaration, "mount")),
        );
        const maybeMount = Option.flatMap(maybeBound, (binding) => {
          const maybeImmutableId = Option.filter(Option.fromUndefinedOr(binding.immutableId), (id) => id.length > 0);
          return Option.map(maybeImmutableId, (id): CreatedMount => ({ ...mounted, filesystem: binding.instance, immutableId: id }));
        });
        return Option.toArray(maybeMount);
      });
      if (mounts.length !== spec.filesystems.length) continue;
      const filesystems = mounts.map((mount) => Struct.omit(mount, ["immutableId"]));
      const resolved = { resource, binding: worker, connection, pool: worker.instance, module: maybeModule.value, machine: { ...spec, filesystems } };
      const maybeGroup = modelGroupOf(graph, step);
      if (Option.isSome(Option.fromUndefinedOr(step.modelGroup)) && Option.isNone(maybeGroup)) continue;
      // Canonical Convex field order makes the fingerprint independent of object insertion order.
      const access = resourcesOf(step).map((name) => ({
        name,
        ...NEITHER,
        ...optionalField("declaration", declaredResource(graph, name)),
        ...optionalField("binding", boundAs(name)),
      }));
      const maybeCanonical = Option.fromNullOr(
        convexToJson({
          mount,
          step,
          access,
          resolved,
          ...NO_PACKAGE,
          ...optionalField("package", maybePackage),
          ...optionalField("group", maybeGroup),
          // Absent for a workflow that keeps no machine warm, so its machines keep the identity they had.
          ...optionalField("keepWarm", warmKeepingOf(graph)),
        }),
      );
      const bytes = new TextEncoder().encode(JSON.stringify(Option.getOrThrow(maybeCanonical)));
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const identity = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      byStep.set(id, { ...resolved, identity, mounts });
      if (input.holdAgents && step.kind === "agent") continue;
      const bound = Object.fromEntries(bindings);
      if (Option.isSome(maybeGroup)) {
        if (Option.isNone(input.maybeModelChoiceAvailable) || !(await input.maybeModelChoiceAvailable.value(maybeGroup.value, bound))) continue;
      } else {
        const models = generativeResourceNames(graph, step);
        if (models.length > 0 && Option.isSome(input.maybeModelAvailable) && !(await input.maybeModelAvailable.value(models, bound))) continue;
      }
      ready.push(id);
    }
    available.push({ resource, ...optionalField("most", maybeMost), steps: ready });
  }
  return { available, byStep };
}
