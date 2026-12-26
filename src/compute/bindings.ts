import type { FunctionReference, GenericMutationCtx } from "convex/server"
import { compareValues, convexToJson, type Infer } from "convex/values"
import { Array as Arr, Option, Schema, Struct } from "effect"
import type { WorkflowDefinition } from "../definition/workflow"
import { computeResourcesOf, generativeResourceNames, isModelAlternative, type BoundResource, type WorkflowGraph, type WorkflowPackage } from "../graph"
import { declaredResource, modelGroupOf, permits, resourcesOf } from "../graph-reads"
import { optionalField } from "../optional-field"
import type { providerMachineValidator } from "./machine"

type BoundRequest = {
  connection: string
  caller: { organization: string; holder: string }
  /** The installed pool ID. */
  id: string
}
export type CreateWorker = BoundRequest & {
  spec: Infer<typeof providerMachineValidator> & { pool: string; name: string; environment: Record<string, string> }
}
export type ExistingWorker = BoundRequest & { worker: string }

/** The organization supplies the connector caller and the operations for this exact binding. */
export interface WorkerCapability {
  readonly caller: BoundRequest["caller"]
  readonly workers: {
    readonly createBound: FunctionReference<"action", "internal", CreateWorker>
    readonly getBound: FunctionReference<"action", "internal", ExistingWorker>
    readonly removeBound: FunctionReference<"action", "internal", ExistingWorker>
  }
}

export interface WorkerRequest {
  readonly workflow: string
  readonly step: string
  readonly resource: string
  readonly permission: "run"
  readonly binding: BoundResource
}

export type Requirement = { name: string } & ({ status: "bound"; binding: BoundResource } | { status: "unbound"; reason: string })
type RegisteredGroup = NonNullable<WorkflowGraph["modelGroups"]>[string]

/** The app owns its resource inventory and signing key. Nothing from a task supplies a binding or a function. */
export interface ComputeLauncherInput {
  readonly organization: string
  readonly module: string
  readonly mount: string
  readonly workerModule: string
  /** Forward the connector mount's trusted pool setting when that deployment is scoped. */
  readonly workerScopedPool?: string
  readonly workflows: ReadonlyArray<WorkflowDefinition<any, any>>
  readonly components: Readonly<Record<string, object>>
  readonly resources: {
    requirementsFor(ctx: GenericMutationCtx<any>, workflow: string): Promise<ReadonlyArray<Requirement>>
    firstAvailableModel(ctx: GenericMutationCtx<any>, workflow: string, names: ReadonlyArray<string>,
      bound: Readonly<Record<string, BoundResource>>): Promise<{ binding: BoundResource } | null>
    modelChoiceAvailable?(ctx: GenericMutationCtx<any>, workflow: string, group: RegisteredGroup,
      bound: Readonly<Record<string, BoundResource>>): Promise<boolean>
    workerCapability(ctx: GenericMutationCtx<any>, request: WorkerRequest): Promise<WorkerCapability | null>
  }
  readonly readSpendingLimit: (ctx: GenericMutationCtx<any>) => Promise<{ holds: boolean }>
  readonly organizationIssuer: () => string | undefined
  readonly signingKey: () => string | undefined
  readonly signWorkerToken: (claims: {
    organization: string; worker: string; workflow: string; expiresAt: number; now: number; issuer: string; signingKey: string | undefined
  }) => Promise<string>
}

export type Registration = { graph: WorkflowGraph; package?: WorkflowPackage }
export type Reservation = { worker: string; resource: string; step?: string; draining?: boolean; proposed?: boolean }
export type Capacity = { resource: string; most?: number; steps: string[] }

// The published library is rooted at src. Its component fixture checks these references against codegen.
export interface LauncherComponent {
  workflows: { get: FunctionReference<"query", "internal", { workflow: string }, Registration | null> }
  worker: {
    machineDemand: FunctionReference<"mutation", "internal", {
      workflow: string; live: Reservation[]; available: Capacity[]; refreshOnly?: boolean; confirm?: string
    }, { start: string[]; drain: string[]; more: boolean }>
  }
}

export type BoundMachine = {
  resource: string
  binding: BoundResource
  connection: string
  pool: string
  module: string
  machine: Infer<typeof providerMachineValidator>
}

const Missing = Schema.OptionFromNullOr(Schema.Never)
/** What a fingerprint says of a resource nobody declared or bound, and of a workflow of no package. */
const NEITHER = Schema.encodeSync(Schema.Struct({ declaration: Missing, binding: Missing }))({ declaration: Option.none(), binding: Option.none() })
const NO_PACKAGE = Schema.encodeSync(Schema.Struct({ package: Missing }))({ package: Option.none() })

type Bound = Readonly<Record<string, BoundResource>>
/** A step's machine now, and a fingerprint of everything that decides what it runs. */
export type FingerprintedMachine = BoundMachine & { identity: string }

/**
 * The machines a workflow's steps may have now, by its registered graph and its bindings: `byStep` for every step with a
 * machine that is bound whole, and `available` for those of them that could also run a task.
 */
export async function boundMachines(input: {
  readonly definition: WorkflowDefinition<any, any>
  readonly maybeRegistered: Option.Option<Registration>
  readonly requirements: ReadonlyArray<Requirement>
  readonly mount: string
  readonly holdAgents: boolean
  /** Whether a model is free now, for a step without a group. None to ask lets the step run. */
  readonly maybeModelAvailable: Option.Option<(names: ReadonlyArray<string>, bound: Bound) => Promise<boolean>>
  /** Whether a choice of a group is free now. None to ask keeps the group's steps from running. */
  readonly maybeModelChoiceAvailable: Option.Option<(group: RegisteredGroup, bound: Bound) => Promise<boolean>>
  readonly maybeScopedPool: Option.Option<string>
}) {
  const available: Capacity[] = []
  const byStep = new Map<string, FingerprintedMachine>()
  const { definition, mount } = input
  const maybeCurrent = Option.filter(input.maybeRegistered, ({ graph }) => compareValues(graph, definition.graph) === 0)
  if (Option.isNone(maybeCurrent)) return { available, byStep }
  const maybePackage = Option.fromUndefinedOr(maybeCurrent.value.package)
  const maybePackageModule = Option.map(Option.filter(maybePackage, ({ name }) => name.length > 0), ({ name }) => `${name}/workflows`)
  const isElsewhere = (binding: BoundResource) => Option.exists(input.maybeScopedPool, (pool) =>
    binding.provider === "compute" && binding.connection.startsWith(mount + ":") &&
    ((binding.type === "worker" && binding.instance !== pool) || (binding.type === "filesystem" && !binding.instance.startsWith(pool + "/"))))
  const bindings = new Map<string, BoundResource>()
  for (const requirement of input.requirements) {
    if (requirement.status === "unbound") {
      if (isModelAlternative(definition.graph, requirement.name)) continue
      return { available, byStep }
    }
    if (isElsewhere(requirement.binding)) return { available, byStep }
    bindings.set(requirement.name, requirement.binding)
  }
  const boundAs = (name: string) => Option.fromUndefinedOr(bindings.get(name))
  const graph = definition.graph
  for (const { resource, steps } of computeResourcesOf(graph)) {
    let maybeMost = Option.none<number>()
    const maybeWorker = Option.filter(boundAs(resource), (binding) =>
      binding.provider === "compute" && binding.type === "worker" && binding.connection.startsWith(mount + ":") &&
      Option.exists(declaredResource(graph, resource), (declaration) => permits(declaration, "run")))
    if (Option.isNone(maybeWorker)) continue
    const worker = maybeWorker.value
    const connection = worker.connection.slice(mount.length + 1)
    if (!connection || !worker.instance || /[/*]/.test(worker.instance)) continue
    const ready: string[] = []
    for (const id of steps) {
      const maybeStep = Arr.findFirst(graph.steps, (one) => one.id === id)
      const maybeMachine = Option.flatMap(maybeStep, (one) => Option.fromUndefinedOr(one.machine))
      if (Option.isNone(maybeStep) || Option.isNone(maybeMachine)) continue
      const step = maybeStep.value
      const spec = Struct.omit(maybeMachine.value, ["module", "most"])
      maybeMost = Option.orElse(Option.fromUndefinedOr(maybeMachine.value.most), () => maybeMost)
      const maybeModule = Option.filter(Option.orElse(Option.fromUndefinedOr(maybeMachine.value.module), () => maybePackageModule), (one) => one.length > 0)
      if (Option.isNone(maybeModule)) continue
      const filesystems = spec.filesystems.flatMap((mounted) => {
        const maybeBound = Option.filter(boundAs(mounted.filesystem), (binding) =>
          binding.connection === worker.connection && binding.provider === "compute" && binding.type === "filesystem" &&
          /^[^/*]+\/[^/*]+$/.test(binding.instance) && resourcesOf(step).includes(mounted.filesystem) &&
          Option.exists(declaredResource(graph, mounted.filesystem), (declaration) => permits(declaration, "mount")))
        return Option.toArray(Option.map(maybeBound, ({ instance }) => ({ ...mounted, filesystem: instance })))
      })
      if (filesystems.length !== spec.filesystems.length) continue
      const resolved = { resource, binding: worker, connection, pool: worker.instance, module: maybeModule.value, machine: { ...spec, filesystems } }
      const maybeGroup = modelGroupOf(graph, step)
      if (Option.isSome(Option.fromUndefinedOr(step.modelGroup)) && Option.isNone(maybeGroup)) continue
      // Canonical Convex field order makes the fingerprint independent of object insertion order.
      const access = resourcesOf(step).map((name) => ({
        name, ...NEITHER, ...optionalField("declaration", declaredResource(graph, name)), ...optionalField("binding", boundAs(name)),
      }))
      const maybeCanonical = Option.fromNullOr(convexToJson({
        mount, step, access, resolved, ...NO_PACKAGE, ...optionalField("package", maybePackage), ...optionalField("group", maybeGroup),
      }))
      const bytes = new TextEncoder().encode(JSON.stringify(Option.getOrThrow(maybeCanonical)))
      const digest = await crypto.subtle.digest("SHA-256", bytes)
      const identity = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
      byStep.set(id, { ...resolved, identity })
      if (input.holdAgents && step.kind === "agent") continue
      const bound = Object.fromEntries(bindings)
      if (Option.isSome(maybeGroup)) {
        if (Option.isNone(input.maybeModelChoiceAvailable) || !await input.maybeModelChoiceAvailable.value(maybeGroup.value, bound)) continue
      } else {
        const models = generativeResourceNames(graph, step)
        if (models.length > 0 && Option.isSome(input.maybeModelAvailable) && !await input.maybeModelAvailable.value(models, bound)) continue
      }
      ready.push(id)
    }
    available.push({ resource, ...optionalField("most", maybeMost), steps: ready })
  }
  return { available, byStep }
}
