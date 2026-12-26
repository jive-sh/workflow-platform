import { internalActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Option, Predicate, Schema } from "effect";
import { componentFunction } from "./component-function";
import { parseComputeFilesystemId } from "./instance";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

/** Environment variables naming the organization's own deploy source repository. */
export const SOURCE_REPOSITORY_VARIABLE = "ORGANIZATION_SOURCE_REPOSITORY";
export const SOURCE_REPOSITORY_ID_VARIABLE = "ORGANIZATION_SOURCE_REPOSITORY_ID";
export const SOURCE_OWNER_ID_VARIABLE = "ORGANIZATION_GITHUB_OWNER_ID";

const REPOSITORY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const NUMERIC_ID = /^[1-9][0-9]{0,15}$/;

/** Reads the deploy-recorded source repository's immutable GitHub id when all three source variables are well-formed. */
export const findSourceRepositoryIdOfEnv = (env: Readonly<Record<string, unknown>>): Option.Option<string> => {
  const wellFormed = (variable: string, form: RegExp) => Option.filter(Option.liftPredicate(Predicate.isString)(env[variable]), (value) => form.test(value));
  const maybeAll = Option.all({
    name: wellFormed(SOURCE_REPOSITORY_VARIABLE, REPOSITORY_NAME),
    immutableId: wellFormed(SOURCE_REPOSITORY_ID_VARIABLE, NUMERIC_ID),
    ownerImmutableId: wellFormed(SOURCE_OWNER_ID_VARIABLE, NUMERIC_ID),
  });
  return Option.map(maybeAll, ({ immutableId }) => immutableId);
};

/** What a compute connector answers to a filesystem's `get` and `create`, where there is one. */
const WithFilesystem = Schema.Struct({
  resource: Schema.Struct({ id: Schema.String, region: Schema.String, sizeGib: Schema.Number, state: Schema.String }),
});
const isMissing = Schema.is(Schema.Struct({ status: Schema.Literal("missing") }));

export interface ComputeFilesystemProvisionInput {
  readonly organization: string;
  readonly components: Readonly<Record<string, object>>;
  /** Returns the immutable repository id recorded by the organization's deploy environment, or none if unset/malformed. */
  readonly findSourceRepositoryId: () => Option.Option<string>;
  /** Resolves `<mount>:<componentConnection>` to the component-local connection id, or none if unknown. */
  readonly findConnectionAddress: (connection: string) => Option.Option<{ readonly componentConnection: string }>;
  /** Checks whether `connection` is an active compute connection providing `"filesystem"`, returning its mount and permissions. */
  readonly findComputeConnection: (
    ctx: GenericActionCtx<GenericDataModel>,
    connection: string,
    type: "filesystem",
  ) => Promise<Option.Option<{ readonly mount: string; readonly permissions: ReadonlyArray<string> }>>;
}

/**
 * Provisions a declared compute filesystem during organization deployment using only the source repository's existing
 * connector grants. Never replaces a grant or resizes an existing share.
 */
export const provisionComputeFilesystem = (input: ComputeFilesystemProvisionInput) => {
  const { organization, components, findSourceRepositoryId, findConnectionAddress, findComputeConnection } = input;
  return internalAction({
    args: {
      organization: v.string(),
      repository: v.string(),
      connection: v.string(),
      instance: v.string(),
      sizeGib: v.number(),
      region: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
      const { connection, instance, sizeGib, region } = args;
      const maybeSourceRepositoryId = findSourceRepositoryId();
      const maybeAddress = findConnectionAddress(connection);
      const maybeParsed = parseComputeFilesystemId(instance);
      if (
        args.organization !== organization ||
        Option.isNone(maybeSourceRepositoryId) ||
        maybeSourceRepositoryId.value !== args.repository ||
        Option.isNone(maybeAddress) ||
        Option.isNone(maybeParsed) ||
        !Number.isSafeInteger(sizeGib) ||
        sizeGib <= 0 ||
        region.trim() === ""
      ) {
        throw new Error("Invalid organization filesystem binding");
      }
      const { mount, permissions } = Option.getOrThrowWith(
        await findComputeConnection(ctx, connection, "filesystem"),
        () => new Error("Filesystem unavailable on this connection"),
      );
      const filesystems = (name: "get" | "create") => componentFunction<"action">(components, { mount, module: "filesystems", name });
      const access = {
        connection: maybeAddress.value.componentConnection,
        caller: { organization, holder: `repository:${maybeSourceRepositoryId.value}` },
      };
      if (!permissions.includes("mount")) throw new Error("The connector cannot look up this filesystem");

      const create = async (): Promise<unknown> => {
        if (!permissions.includes("administer")) throw new Error("The connector does not support creating this filesystem");
        const { pool, name } = maybeParsed.value;
        return await ctx.runAction(filesystems("create"), { ...access, spec: { pool, name, sizeGib, region } });
      };
      const current = await ctx.runAction(filesystems("get"), { ...access, id: instance });
      const maybeConfirmed = Option.filter(
        Schema.decodeUnknownOption(WithFilesystem)(isMissing(current) ? await create() : current),
        ({ resource }) => resource.id === instance && resource.region === region && resource.sizeGib === sizeGib,
      );
      if (Option.isNone(maybeConfirmed)) throw new Error("The connector did not confirm the declared filesystem and its size and region");
      if (maybeConfirmed.value.resource.state !== "ready") throw new Error("The filesystem is still being created. Retry deployment once it is ready.");
    },
  });
};
