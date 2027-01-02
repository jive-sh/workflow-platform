import { v, type Infer } from "convex/values";
import type { Immutable } from "../immutable";

/** A filesystem a machine mounts: the bound share's ID (`<pool>/<name>`) and where. */
const mountedFilesystem = { filesystem: v.string(), path: v.string(), readOnly: v.optional(v.boolean()) };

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
  filesystems: v.array(v.object(mountedFilesystem)),
});

/**
 * What a connector is asked to create: each filesystem with the immutable ID its binding stores, so the machine mounts the
 * share that was bound and never another of the same name; and for a warm workflow's machine no `timeoutSeconds`, as it
 * runs until it is removed.
 */
export const createdMachineValidator = v.object({
  ...providerMachineValidator.fields,
  timeoutSeconds: v.optional(v.number()),
  filesystems: v.array(v.object({ ...mountedFilesystem, immutableId: v.string() })),
});

export const machineValidator = v.object({
  ...providerMachineValidator.fields,
  module: v.optional(v.string()),
  most: v.optional(v.number()),
  /**
   * The filesystem resource, one of `filesystems`, that holds the step's bare git mirrors (6.8.0). The platform's own field,
   * like `module` and `most`: the connector never sees it.
   */
  gitMirrors: v.optional(v.string()),
});

/** The fields of a machine that only the platform reads, left out of what a connector is asked to create. */
export const PLATFORM_MACHINE_FIELDS = ["module", "most", "gitMirrors"] as const;

type BaseMachineSpec = Immutable<Infer<typeof machineValidator>>;

/**
 * A workflow names declared filesystem resources here. The provider receives the bound IDs.
 * Preserves the literal container `Image` type when narrowed (via `as const`, `machineSpec`, or `Workflow.machine`),
 * defaulting to `string` for callers that do not narrow.
 */
export type MachineSpec<Image extends string = string> = Omit<BaseMachineSpec, "image"> & { readonly image: Image };
export type MachineNetwork = MachineSpec["network"];

/** Constructs a `MachineSpec` while preserving the literal `image` string type without requiring `as const`. */
export const machineSpec = <const Image extends string>(spec: MachineSpec<Image>): MachineSpec<Image> => spec;

/** Maximum starts and maximum refreshes in one launcher mutation, independent of workflow limits. */
export const MACHINE_BATCH = 32;

/**
 * How far past one task's `timeoutSeconds` a warm machine's session reaches when the launcher starts or renews it. The
 * machine renews it between tasks once less than a task's limit and `WARM_RENEWAL_MARGIN_MS` is left, so it writes its
 * launch row about every 25 minutes (about 58 writes a day), and one that stops renewing is removed at most this long plus
 * one task's limit after its last renewal.
 */
export const WARM_SESSION_EXTENSION_MS = 30 * 60_000;

/**
 * How much more than one task's limit a warm machine keeps on its session before it asks for a task: enough for the
 * renewal, the take and the report around the task itself. The launcher's take check asks for the task's limit alone.
 */
export const WARM_RENEWAL_MARGIN_MS = 5 * 60_000;

/**
 * How often a warm machine asks `take` again while the launcher's answer still shows a task it gave nothing for: `take`
 * may refuse for what the answer doesn't show (no model free, the spending hold, an in-progress limit per value), and the
 * launcher counts that machine as the one for the task. The launcher claims its workflow every 60 seconds too, while it runs.
 */
export const WARM_RETAKE_AFTER_MS = 60_000;

/** The session deadline of a warm machine started or renewed `now` whose step's tasks may take `timeoutSeconds`. Pure. */
export const warmSessionDeadline = (input: { readonly now: number; readonly timeoutSeconds: number }): number =>
  input.now + input.timeoutSeconds * 1000 + WARM_SESSION_EXTENSION_MS;
