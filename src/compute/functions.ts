import { actionGeneric, httpActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Option, Predicate, Result, Schema } from "effect";
import { isOrganizationSessionToken } from "../session";
import { componentFunction, findComponentFunction } from "./component-function";
import { workerReportPath } from "./worker-report";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

/** The output a worker sends, base64, and the rest of its report, with room to spare. */
const WORKER_REPORT_MAX_BYTES = 128 * 1024;

const refused = (reason: string) => ({ status: "refused" as const, reason });

const Connections = Schema.Array(Schema.Struct({ connection: Schema.String }));

/** A worker's report as its machine sends it. A machine that never ran its command has no exit code. */
const Report = Schema.Struct({
  worker: Schema.String,
  secret: Schema.String,
  exitCode: Schema.OptionFromNullOr(Schema.Number),
  timedOut: Schema.Boolean,
  outputBase64: Schema.String,
});
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Report));
const encodeReport = Schema.encodeSync(Report);
const isAccepted = Schema.is(Schema.Struct({ status: Schema.Literal("accepted") }));
/** Empty body for status-only HTTP responses, including 204 No Content which forbids a non-null body. */
const NO_BODY = Schema.encodeSync(Schema.Tuple([Schema.OptionFromNullOr(Schema.Never)]))([Option.none()]);
const answerOnly = (status: number) => new Response(...NO_BODY, { status });

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));
const IdCiArgs = Schema.Struct({
  connection: Schema.OptionFromOptionalKey(NonEmptyString),
  id: NonEmptyString,
});
const SpecCiArgs = Schema.Struct({
  connection: Schema.OptionFromOptionalKey(NonEmptyString),
  spec: Schema.Unknown,
});
const decodeIdCiArgs = Schema.decodeUnknownOption(IdCiArgs);
const decodeSpecCiArgs = Schema.decodeUnknownOption(SpecCiArgs);

/** Who is calling a compute connector action, resolved by the organization's auth/CI gate. */
export type ComputeCaller =
  { readonly kind: "job"; readonly holder: string } | { readonly kind: "person"; readonly holder: string; readonly role: "owner" | "member" };

export type ComputeCallerAnswer = { readonly status: "allowed"; readonly caller: ComputeCaller } | { readonly status: "refused"; readonly reason: string };

type Context = GenericActionCtx<GenericDataModel>;

/** A CI HTTP operation handler compatible with `installCiHttp`: returns nothing (undefined) when arguments are invalid. */
export type ComputeCiOperation = (ctx: Context, args: Readonly<Record<string, unknown>>) => Promise<unknown>;

interface Resolved {
  readonly caller: ComputeCaller;
  readonly connection: string;
}

type ComputeCredential = { readonly sessionToken: string } | { readonly ci: true };

export interface ComputeFunctionsInput {
  readonly organization: string;
  /** The name the compute connector is mounted under (`computeDigitalOcean`) and the system it connects to (`digitalocean`). */
  readonly mount: string;
  readonly system: string;
  readonly components: Readonly<Record<string, object>>;
  /** Authenticates the caller of an action (synced-session person via `sessionToken` or verified CI pipeline job) for this organization. */
  readonly authorizeCaller: (ctx: Context, input: ComputeCredential) => Promise<ComputeCallerAnswer>;
}

/**
 * Running a compute connector's workers and filesystems through one of the organization's compute connections, for a
 * job the CI gate lets in or a person with a synced session. Each call acts as its caller's holder, and the connector
 * enforces grants. Only an owner may replace a holder's grants via `allow`.
 */
export const computeFunctions = (input: ComputeFunctionsInput) => {
  const { organization, mount, system, components, authorizeCaller } = input;
  if (Option.isNone(findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }))) {
    throw new Error(`the compute connector ${mount} has no component; convex.config.ts installs it with installConnectors`);
  }

  /** The caller and the connection to act through: the one named, if it is the organization's, or its only one. */
  const resolve = async (
    ctx: Context,
    maybeNamed: Option.Option<string>,
    credential: ComputeCredential,
  ): Promise<Result.Result<Resolved, ReturnType<typeof refused>>> => {
    if ("sessionToken" in credential && !isOrganizationSessionToken(credential.sessionToken)) return Result.fail(refused("Invalid organization session."));
    const who = await authorizeCaller(ctx, credential);
    if (who.status !== "allowed") return Result.fail(refused(who.reason));
    if ("ci" in credential !== (who.caller.kind === "job")) return Result.fail(refused("Wrong caller type."));
    const connections = Schema.decodeUnknownSync(Connections)(
      await ctx.runQuery(componentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }), { organization }),
    );
    if (connections.length === 0) return Result.fail(refused(`The organization has no ${system} connection.`));
    if (Option.isNone(maybeNamed) && connections.length > 1) return Result.fail(refused(`The organization has several ${system} connections; name one.`));
    const maybeChosen = Option.match(maybeNamed, {
      onNone: () => Arr.head(connections),
      onSome: (named) => Arr.findFirst(connections, ({ connection }) => named === connection || named === `${mount}:${connection}`),
    });
    return Result.fromOption(
      Option.map(maybeChosen, ({ connection }) => ({ caller: who.caller, connection })),
      () => refused(`That isn't one of the organization's ${system} connections.`),
    );
  };

  const identity = { connection: v.optional(v.string()), sessionToken: v.string() };
  /** One of the connector's functions, run on the connection the call names, or the only one, as the caller's holder. */
  const asCaller =
    (module: "workers" | "filesystems", name: "create" | "get" | "remove") =>
    async (ctx: Context, maybeConnection: Option.Option<string>, own: Readonly<Record<string, unknown>>, credential: ComputeCredential): Promise<unknown> => {
      const found = await resolve(ctx, maybeConnection, credential);
      if (Result.isFailure(found)) return found.failure;
      return await ctx.runAction(componentFunction<"action">(components, { mount, module, name }), {
        connection: found.success.connection,
        caller: { holder: found.success.caller.holder, organization },
        ...own,
      });
    };
  const run = asCaller("workers", "create");
  const get = asCaller("workers", "get");
  const remove = asCaller("workers", "remove");
  const createFilesystem = asCaller("filesystems", "create");
  const removeFilesystem = asCaller("filesystems", "remove");

  const functions = {
    /**
     * The trusted setup: an owner replaces every compute grant of one holder, a repository of the organization's (by
     * GitHub's repository id) or the owner's own account. Only the grants named here are written, and nothing a worker
     * call sends ever becomes one.
     */
    allow: action({
      args: {
        ...identity,
        holder: v.union(v.object({ repository: v.string() }), v.object({ account: v.literal("self") })),
        grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) })),
      },
      handler: async (ctx, args) => {
        const { holder, grants } = args;
        const found = await resolve(ctx, Option.fromUndefinedOr(args.connection), { sessionToken: args.sessionToken });
        if (Result.isFailure(found)) return found.failure;
        const { caller, connection } = found.success;
        if (caller.kind !== "person" || caller.role !== "owner") return refused("Only an owner of this organization may grant compute.");
        if (grants.some((grant) => Option.isSome(Option.fromUndefinedOr(grant.immutableId))))
          return refused(`${system} compute grants accept resource names only.`);
        if ("repository" in holder && !/^[0-9]{1,20}$/.test(holder.repository)) return refused("A repository is named by its GitHub repository id.");
        const granted = "repository" in holder ? `repository:${holder.repository}` : caller.holder;
        await ctx.runMutation(componentFunction<"mutation">(components, { mount, module: "connection", name: "allow" }), {
          connection,
          organization,
          holder: granted,
          grants,
        });
        return { status: "allowed" as const, holder: granted };
      },
    }),
    /** Starts a worker from `spec`, the compute provider's worker spec, passed to the connector, which checks it, unchanged. */
    run: action({
      args: { ...identity, spec: v.any() },
      handler: async (ctx, args) => await run(ctx, Option.fromUndefinedOr(args.connection), { spec: args.spec }, { sessionToken: args.sessionToken }),
    }),
    /** A worker: its state, exit code and output, before and after its machine is gone. */
    get: action({
      args: { ...identity, id: v.string() },
      handler: async (ctx, args) => await get(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, { sessionToken: args.sessionToken }),
    }),
    /** Removes a worker at once. */
    remove: action({
      args: { ...identity, id: v.string() },
      handler: async (ctx, args) => await remove(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, { sessionToken: args.sessionToken }),
    }),
    /** Makes a filesystem, which workers granted `mount` on it may mount. */
    createFilesystem: action({
      args: { ...identity, spec: v.any() },
      handler: async (ctx, args) =>
        await createFilesystem(ctx, Option.fromUndefinedOr(args.connection), { spec: args.spec }, { sessionToken: args.sessionToken }),
    }),
    /** Removes a filesystem. */
    removeFilesystem: action({
      args: { ...identity, id: v.string() },
      handler: async (ctx, args) => await removeFilesystem(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, { sessionToken: args.sessionToken }),
    }),
    /** The path `workerReport` is routed at in the app's `http.ts`. */
    workerReportPath: workerReportPath(system),
    /**
     * `POST <workerReportPath>`, which the app's `http.ts` routes here: a worker's machine posts its result once, with
     * the one-time secret made for that worker. The connector takes it or not, and the machine learns only which.
     */
    workerReport: httpActionGeneric(async (ctx, request) => {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return answerOnly(413);
      const maybeReport = decodeReport(text);
      if (Option.isNone(maybeReport)) return answerOnly(400);
      const taken = await ctx.runAction(componentFunction<"action">(components, { mount, module: "reports", name: "report" }), encodeReport(maybeReport.value));
      return answerOnly(isAccepted(taken) ? 204 : 403);
    }),
  };

  type Call = ReturnType<typeof asCaller>;
  const routeById =
    (call: Call): ComputeCiOperation =>
    async (ctx, args) => {
      const maybeDecoded = decodeIdCiArgs(args, { onExcessProperty: "error" });
      if (Option.isNone(maybeDecoded)) return;
      const { connection: maybeConnection, id } = maybeDecoded.value;
      return await call(ctx, maybeConnection, { id }, { ci: true });
    };
  const routeBySpec =
    (call: Call): ComputeCiOperation =>
    async (ctx, args) => {
      if (!Object.hasOwn(args, "spec") || !Predicate.isNotUndefined(args["spec"])) return;
      const maybeDecoded = decodeSpecCiArgs(args, { onExcessProperty: "error" });
      if (Option.isNone(maybeDecoded)) return;
      const { connection: maybeConnection, spec } = maybeDecoded.value;
      return await call(ctx, maybeConnection, { spec }, { ci: true });
    };

  const createShare = routeBySpec(createFilesystem);
  const removeShare = routeById(removeFilesystem);

  return {
    ...functions,
    // Preserve the public member and CI routes. Both use the filesystem connector and its current grants.
    createVolume: functions.createFilesystem,
    removeVolume: functions.removeFilesystem,
    ci: {
      "/ci/compute/run": routeBySpec(run),
      "/ci/compute/get": routeById(get),
      "/ci/compute/remove": routeById(remove),
      "/ci/compute/create-filesystem": createShare,
      "/ci/compute/create-volume": createShare,
      "/ci/compute/remove-filesystem": removeShare,
      "/ci/compute/remove-volume": removeShare,
    },
  };
};
