import { v, type Infer } from "convex/values"

export const providerMachineValidator = v.object({
  image: v.string(),
  command: v.array(v.string()),
  cpus: v.number(),
  memoryGib: v.number(),
  timeoutSeconds: v.number(),
  network: v.union(
    v.object({ kind: v.literal("none") }),
    v.object({ kind: v.literal("internet") }),
    v.object({ kind: v.literal("addresses"), addresses: v.array(v.string()), ports: v.optional(v.array(v.number())) }),
  ),
  filesystems: v.array(v.object({ filesystem: v.string(), path: v.string(), readOnly: v.optional(v.boolean()) })),
})

export const machineValidator = v.object({
  ...providerMachineValidator.fields,
  module: v.optional(v.string()),
  most: v.optional(v.number()),
})

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> }
/** A workflow names declared filesystem resources here. The provider receives the bound IDs. */
export type MachineSpec = Immutable<Infer<typeof machineValidator>>
export type MachineNetwork = MachineSpec["network"]

/** Maximum starts and maximum refreshes in one launcher mutation, independent of workflow limits. */
export const MACHINE_BATCH = 32

export const CHECK_HOLDER = "organization:compute-check"
