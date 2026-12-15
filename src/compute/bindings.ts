import type { FunctionReference, GenericMutationCtx } from "convex/server"
import { compareValues, convexToJson, type Infer } from "convex/values"
import type { WorkflowDefinition } from "../definition/workflow"
import { computeResourcesOf, generativeResourceNames, type BoundResource, type WorkflowGraph, type WorkflowPackage } from "../graph"
import type { providerMachineValidator } from "./machine"

export interface Grant {
  resourceType: string
  instance: string
  permission: string
}

export type Requirement = { name: string } & ({ status: "bound"; binding: BoundResource } | { status: "unbound"; reason: string })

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
    reconcileGrants(ctx: GenericMutationCtx<any>, input: { workflow: string; connection: string }): Promise<void>
    grantsOn(ctx: GenericMutationCtx<any>, input: { workflow: string; connection: string }): Promise<ReadonlyArray<Grant>>
  }
  readonly inventory: { connections(ctx: GenericMutationCtx<any>): Promise<ReadonlyArray<{ connection: string }>> }
  readonly workflowHolder: (workflow: string) => string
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

export interface ComputeProvider {
  connection: { allow: FunctionReference<"mutation", "internal", { holder: string; organization: string; connection: string; grants: Grant[] }, null> }
  workers: { create: FunctionReference<"action", "internal">; get: FunctionReference<"action", "internal">; remove: FunctionReference<"action", "internal"> }
}

export type BoundMachine = {
  resource: string
  connection: string
  pool: string
  module: string
  machine: Infer<typeof providerMachineValidator>
}

export async function boundMachines(input: {
  definition: WorkflowDefinition<any, any>
  registered: Registration | null
  requirements: ReadonlyArray<Requirement>
  mount: string
  holdAgents: boolean
  modelAvailable?: (names: ReadonlyArray<string>, bound: Readonly<Record<string, BoundResource>>) => Promise<boolean>
  workerScopedPool?: string | undefined
}) {
  const available: Capacity[] = []
  const byStep = new Map<string, BoundMachine & { identity: string }>()
  const { registered, definition } = input
  if (!registered || compareValues(registered.graph, definition.graph) !== 0) return { available, byStep }
  const packageName = registered.package?.name
  const bindings = new Map<string, BoundResource>()
  for (const requirement of input.requirements) {
    if (requirement.status === "unbound") return { available, byStep }
    const binding = requirement.binding
    if (input.workerScopedPool !== undefined && binding.provider === "compute" && binding.connection.startsWith(input.mount + ":")) {
      if (binding.type === "worker" && binding.instance !== input.workerScopedPool) return { available, byStep }
      if (binding.type === "filesystem" && !binding.instance.startsWith(input.workerScopedPool + "/")) return { available, byStep }
    }
    bindings.set(requirement.name, binding)
  }
  const graph = input.definition.graph
  for (const { resource, steps } of computeResourcesOf(graph)) {
    let most: number | undefined
    const worker = bindings.get(resource)
    if (!worker || worker.provider !== "compute" || worker.type !== "worker" || !worker.connection.startsWith(input.mount + ":")) continue
    const connection = worker.connection.slice(input.mount.length + 1)
    if (!connection || !worker.instance || /[/*]/.test(worker.instance)) continue
    const ready: string[] = []
    for (const id of steps) {
      const step = graph.steps.find((one) => one.id === id)
      if (!step?.machine) continue
      const { module = packageName && `${packageName}/workflows`, most: cap, ...spec } = step.machine
      if (cap !== undefined) most = cap
      if (!module) continue
      const filesystems = spec.filesystems.flatMap((mount) => {
        const binding = bindings.get(mount.filesystem)
        if (binding?.connection !== worker.connection || binding.provider !== "compute" || binding.type !== "filesystem"
          || !/^[^/*]+\/[^/*]+$/.test(binding.instance) || !step.access?.resources?.includes(mount.filesystem)
          || !graph.resources?.[mount.filesystem]?.permissions?.includes("mount")) return []
        return [{ ...mount, filesystem: binding.instance }]
      })
      if (filesystems.length !== spec.filesystems.length) continue
      const resolved = { resource, connection, pool: worker.instance, module, machine: { ...spec, filesystems } }
      // Canonical Convex field order makes the fingerprint independent of object insertion order.
      const access = (step.access?.resources ?? []).map((name) => ({
        name, declaration: graph.resources?.[name] ?? null, binding: bindings.get(name) ?? null,
      }))
      const bytes = new TextEncoder().encode(JSON.stringify(convexToJson({
        mount: input.mount, step, access, resolved, package: registered.package ?? null,
      })))
      const digest = await crypto.subtle.digest("SHA-256", bytes)
      const identity = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
      byStep.set(id, { ...resolved, identity })
      if (input.holdAgents && step.kind === "agent") continue
      const models = generativeResourceNames(graph, step)
      if (models.length && input.modelAvailable && !await input.modelAvailable(models, Object.fromEntries(bindings))) continue
      ready.push(id)
    }
    available.push({ resource, ...(most === undefined ? {} : { most }), steps: ready })
  }
  return { available, byStep }
}
