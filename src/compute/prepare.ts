import { internalMutationGeneric, type GenericMutationCtx, type MutationBuilder } from "convex/server";
import { v, type GenericId } from "convex/values";
import { Equal, Option, Schema } from "effect";
import { isTrue, optionalField } from "../optional-field";
import { componentFunction } from "./component-function";
import { validComputeInstance } from "./instance";
import { activateComputeScheduler } from "./launcher";
import type { ComputePreparation, LauncherModel, PreparationReader } from "./tables";

type LegacyResourceBindingDocument = {
  _id: GenericId<"resourceBindings">;
  _creationTime: number;
  connection: string;
  provider: string;
  type: string;
};

/**
 * Compile-time model for `prepareCompute` and `migrateLegacyVolumeBindings`: `LauncherModel` plus the `resourceBindings`
 * table shape for deployments migrating legacy `compute`/`volume` rows to `filesystem`.
 */
export type ComputePrepareModel = LauncherModel & {
  resourceBindings: {
    document: LegacyResourceBindingDocument;
    fieldPaths: keyof LegacyResourceBindingDocument;
    indexes: {
      by_id: ["_id"];
      by_creation_time: ["_creationTime"];
      by_provider_type: ["provider", "type", "_creationTime"];
    };
    searchIndexes: Record<string, never>;
    vectorIndexes: Record<string, never>;
  };
};

const internalMutation: MutationBuilder<ComputePrepareModel, "internal"> = internalMutationGeneric;

/** The one compute installation of an organization: its connector's mount, and the pool its workers are kept to, where it has one. */
export interface ComputeScope {
  readonly organization: string;
  readonly mount: string;
  readonly maybeWorkerScopedPool: Option.Option<string>;
}

/** Input to `prepareCompute`. */
export interface PrepareComputeInput extends ComputeScope {
  readonly components: Readonly<Record<string, object>>;
  /** The Convex module that exports the launcher's functions. */
  readonly module: string;
  /**
   * Optional hook to migrate legacy `volume` bindings in the host's `resourceBindings` table to `filesystem` within the
   * same preparation transaction. Pass `Option.some(migrateLegacyVolumeBindings)` for deployments that keep
   * `resourceBindings`.
   */
  readonly maybeMigrateLegacyBindings: Option.Option<(ctx: GenericMutationCtx<ComputePrepareModel>, ownedConnections: ReadonlySet<string>) => Promise<void>>;
}

const Attached = Schema.Array(Schema.Struct({ connection: Schema.String }));
/** What a connector says of a connection it exports, beside the sealed credential, which nothing here reads. */
const Exported = Schema.OptionFromNullOr(
  Schema.Struct({
    system: Schema.String,
    organization: Schema.String,
    uses: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ organization: Schema.String }))),
  }),
);
const Migrated = Schema.Struct({ grants: Schema.Number, resources: Schema.Number });
const PreparationState = Schema.Struct({
  organization: Schema.String,
  mount: Schema.String,
  active: Schema.Boolean,
  workerScopedPool: Schema.OptionFromOptionalKey(Schema.String),
});
const decodePreparationState = Schema.decodeUnknownOption(PreparationState);

const hasPool = (state: ComputePreparation, { maybeWorkerScopedPool }: ComputeScope): boolean =>
  Equal.equals(Option.fromUndefinedOr(state.workerScopedPool), maybeWorkerScopedPool);

/** A failed deploy may still refresh old workers, but cannot start a machine with partially migrated permissions. */
export const requireActiveCompute = async (db: PreparationReader, scope: ComputeScope): Promise<void> => {
  const maybeState = decodePreparationState(await db.query("computePreparation").withIndex("by_creation_time").unique());
  const isActive = Option.exists(
    maybeState,
    (state) =>
      state.active &&
      state.organization === scope.organization &&
      state.mount === scope.mount &&
      Equal.equals(state.workerScopedPool, scope.maybeWorkerScopedPool),
  );
  if (!isActive) throw new Error("Compute deployment is not active");
};

/**
 * Migrates legacy `provider: "compute", type: "volume"` rows in `resourceBindings` to `type: "filesystem"` for every
 * connection in `ownedConnections`, preserving each binding's ID and any existing immutable share ID.
 */
export const migrateLegacyVolumeBindings = async (ctx: GenericMutationCtx<ComputePrepareModel>, ownedConnections: ReadonlySet<string>): Promise<void> => {
  const legacy = await ctx.db
    .query("resourceBindings")
    .withIndex("by_provider_type", (q) => q.eq("provider", "compute").eq("type", "volume"))
    .take(512);
  for (const { _id, connection } of legacy) {
    if (ownedConnections.has(connection)) await ctx.db.patch(_id, { type: "filesystem" });
  }
};

/** Migrate metadata in one transaction. Sealed credentials never leave the mutation or reach deployment logs. */
export const prepareCompute = (input: PrepareComputeInput) => {
  const { organization, mount, maybeWorkerScopedPool, components, module, maybeMigrateLegacyBindings } = input;
  /** Whether this organization owns an exported connection, or shares one that a person's account owns. */
  const isOurs = ({ system, organization: holder, uses: maybeUses }: Option.Option.Value<typeof Exported.Type>): boolean =>
    system === "digitalocean" &&
    (holder === organization || (/^account:.+/.test(holder) && Option.exists(maybeUses, (shared) => shared.some((use) => use.organization === organization))));

  return internalMutation({
    args: {
      organization: v.string(),
      activate: v.optional(v.boolean()),
      provision: v.optional(v.array(v.object({ connection: v.string(), instance: v.string() }))),
    },
    returns: v.object({ grants: v.number(), resources: v.number() }),
    handler: async (ctx, args) => {
      if (args.organization !== organization) throw new Error("Compute deployment belongs to another organization");
      // Reject a mismatched provisioning request before deployment can make any paid call.
      const provision = Option.getOrElse(Option.fromUndefinedOr(args.provision), () => []);
      if (
        !provision.every(
          ({ connection, instance }) =>
            connection.startsWith(`${mount}:`) &&
            validComputeInstance("filesystem", instance) &&
            Option.match(maybeWorkerScopedPool, { onNone: () => true, onSome: (pool) => instance.startsWith(`${pool}/`) }),
        )
      ) {
        throw new Error("Filesystem provisioning is outside the compute installation");
      }
      const maybeState = Option.fromNullOr(await ctx.db.query("computePreparation").withIndex("by_creation_time").unique());
      if (Option.exists(maybeState, (state) => state.organization !== organization || state.mount !== mount)) throw new Error("Compute installation changed");
      if (isTrue(Option.fromUndefinedOr(args.activate))) {
        const { _id } = Option.getOrThrowWith(
          Option.filter(maybeState, (state) => hasPool(state, input)),
          () => new Error("Prepare compute before activation"),
        );
        await ctx.db.patch(_id, { active: true });
        // Scheduling and enabling starts commit together, including on a repeated deployment.
        await activateComputeScheduler(ctx, { module });
        return { grants: 0, resources: 0 };
      }
      const attached =
        mount === "computeDigitalOcean"
          ? Schema.decodeUnknownSync(Attached)(
              await ctx.runQuery(componentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }), { organization }),
            )
          : [];
      const counts = { grants: 0, resources: 0 };
      for (const { connection } of attached) {
        const maybeStored = Schema.decodeUnknownSync(Exported)(
          await ctx.runQuery(componentFunction<"query">(components, { mount, module: "connection", name: "exportSealed" }), { organization, connection }),
        );
        const stored = Option.getOrThrowWith(Option.filter(maybeStored, isOurs), () => new Error("Unexpected compute connection owner"));
        const changed = Schema.decodeUnknownSync(Migrated)(
          await ctx.runMutation(componentFunction<"mutation">(components, { mount, module: "connection", name: "migrateFilesystems" }), {
            organization: stored.organization,
            connection,
          }),
        );
        counts.grants += changed.grants;
        counts.resources += changed.resources;
      }
      if (Option.isSome(maybeMigrateLegacyBindings)) {
        const owned = new Set(attached.map(({ connection }) => `${mount}:${connection}`));
        await maybeMigrateLegacyBindings.value(ctx, owned);
      }
      const prepared = { organization, mount, active: false, ...optionalField("workerScopedPool", maybeWorkerScopedPool) };
      await Option.match(maybeState, {
        onNone: () => ctx.db.insert("computePreparation", prepared),
        onSome: ({ _id }) => ctx.db.replace(_id, prepared),
      });
      return counts;
    },
  });
};
