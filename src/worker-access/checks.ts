import type { Auth, DataModelFromSchemaDefinition, GenericActionCtx, GenericDataModel, QueryInitializer, SchemaDefinition } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import { findLiveLaunch, type LaunchReader, type LauncherModel } from "../compute/tables";
import { ORG_SESSION_TOKEN_PREFIX, WORKER_REFUSED, refuseWorkflow, workerOf, type Worker, type WorkerPurpose } from "./claims";
import { ownIssuerOfServer } from "./own-issuer";
import type { workerTables } from "./tables";

type WorkerTables = DataModelFromSchemaDefinition<SchemaDefinition<typeof workerTables, true>>;
/** The tables the worker functions keep, and the launcher's record of the compute workers it started. */
export type WorkerModel = WorkerTables & Pick<LauncherModel, "computeLaunches">;

/** Convex context surface shared by queries, mutations, and HTTP actions when authorizing a synced worker session. */
export interface WorkerSessionCtx {
  readonly auth: Auth;
  readonly runQuery: GenericActionCtx<GenericDataModel>["runQuery"];
}

/** What the checks read: the caller's identity, `runQuery`, the runs devices took, and the compute workers that were started. */
export interface WorkerCtx extends WorkerSessionCtx {
  readonly db: LaunchReader & { query(table: "workerRuns"): QueryInitializer<WorkerTables["workerRuns"]> };
}

/** A run as `workerRuns` records it when a device takes it. */
export interface WorkerRun {
  readonly run: string;
  readonly device: string;
  readonly workflow: string;
  readonly step: string;
  readonly task: string;
}

/** Authenticated session metadata for a local worker proxied through `jive-daemon` (zero central `role` claim). */
export interface WorkerSession {
  readonly accountId: string;
  readonly maybeDeviceId: Option.Option<string>;
  readonly maybeDeviceName: Option.Option<string>;
}

/** Result of authorizing a local worker's derived per-organization `sessionToken`. */
export type WorkerSessionAnswer = { readonly status: "allowed"; readonly session: WorkerSession } | { readonly status: "refused"; readonly reason: string };

/**
 * Authorizes a local worker's derived per-organization `sessionToken` (`jive_org_...`) for `purpose` (`"work"` or `"intake"`).
 * Called from both Convex query/mutation contexts (`workerFunctions`, `workflowCommentFunctions`) and HTTP action
 * contexts (`workerHttp`). Must fail closed whenever the session is missing, expired, revoked, stale, or lacks the
 * organization team capability for `purpose`.
 */
export type AuthorizeWorkerSession = (
  ctx: WorkerSessionCtx,
  input: { readonly organization: string; readonly purpose: WorkerPurpose; readonly sessionToken: string },
) => Promise<WorkerSessionAnswer>;

/** Whether a worker is a machine the organization's launcher started, by the device its token names. */
export const isComputeWorker = ({ device }: Worker): boolean => device.startsWith("compute:");

const isWorkerName = (value: string): boolean => value.length > 0 && value.length <= 200;

const refuseWorker = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: WORKER_REFUSED });
};

/**
 * Resolves a local worker's `sessionToken` (`jive_org_...`) through `maybeAuthorizeSession`, enforcing every account,
 * device, and workflow invariant (`jive_org_` prefix, `accountId` non-empty, `device` never in the `compute:` namespace,
 * workflow allowlist non-empty). Answers `Option.none()` on any refusal or invalid session so callers fail closed uniformly.
 */
export const findSessionWorker = async (
  ctx: WorkerSessionCtx,
  input: {
    readonly organization: string;
    readonly purpose: WorkerPurpose;
    readonly sessionToken: string;
    readonly maybeAuthorizeSession: Option.Option<AuthorizeWorkerSession>;
    readonly maybeWorkerWorkflows: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
  },
): Promise<Option.Option<Worker>> => {
  const token = input.sessionToken.trim();
  if (Option.isNone(input.maybeAuthorizeSession) || !token.startsWith(ORG_SESSION_TOKEN_PREFIX) || token.length <= ORG_SESSION_TOKEN_PREFIX.length) {
    return Option.none();
  }
  const answer = await input.maybeAuthorizeSession.value(ctx, {
    organization: input.organization,
    purpose: input.purpose,
    sessionToken: token,
  });
  if (answer.status !== "allowed") return Option.none();
  const { accountId, maybeDeviceId, maybeDeviceName } = answer.session;
  if (accountId.trim().length === 0 || !isWorkerName(accountId)) return Option.none();
  const device = Option.getOrElse(
    Option.filter(maybeDeviceId, (id) => id.length > 0),
    () => `account:${accountId}`,
  );
  if (!isWorkerName(device) || device.startsWith("compute:")) return Option.none();
  const deviceName = Option.getOrElse(Option.filter(maybeDeviceName, isWorkerName), () => device);
  const workflows = Option.match(input.maybeWorkerWorkflows, {
    onNone: (): ReadonlyArray<string> => ["*"],
    onSome: (byPurpose) => byPurpose[input.purpose],
  });
  if (workflows.length === 0 || !workflows.every(isWorkerName)) return Option.none();
  return Option.some({
    issuedBy: "session",
    device,
    deviceName,
    workflows,
    maybeAccount: Option.some(accountId),
  });
};

/**
 * The two checks every function a worker calls makes before it reads or writes anything:
 * 1. `worker`: prefers `sessionToken` (`jive_org_...`) via `maybeAuthorizeSession` whenever supplied (failing closed
 *    without falling back to `ctx.auth.getUserIdentity()`), and falls back to the JWT path (`workerOf` + live
 *    `computeLaunches` check for compute workers) only when `sessionToken` is omitted.
 * 2. `ownRun`: ensures the run named is one this device took.
 * `workerFunctions` and the worker functions of `workflowCommentFunctions` both use these, so a worker is let in by one rule.
 */
export const workerChecks = ({
  organization,
  maybeAuthorizeSession,
  maybeWorkerWorkflows,
}: {
  readonly organization: string;
  readonly maybeAuthorizeSession: Option.Option<AuthorizeWorkerSession>;
  readonly maybeWorkerWorkflows: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
}) => {
  /**
   * The worker the call's credential names. When `maybeSessionToken` is present, authenticates strictly via
   * `maybeAuthorizeSession` (failing closed without falling back to `ctx.auth.getUserIdentity()`). Otherwise verifies
   * the JWT identity via `workerOf` and confirms compute worker launches are still live.
   */
  const worker = async (ctx: WorkerCtx, purpose: WorkerPurpose, maybeSessionToken: Option.Option<string> = Option.none()): Promise<Worker> => {
    if (Option.isSome(maybeSessionToken)) {
      const maybeSession = await findSessionWorker(ctx, {
        organization,
        purpose,
        sessionToken: maybeSessionToken.value,
        maybeAuthorizeSession,
        maybeWorkerWorkflows,
      });
      if (Option.isNone(maybeSession)) return refuseWorker();
      return maybeSession.value;
    }
    const who = workerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization, purpose, maybeOwnIssuer: ownIssuerOfServer() });
    if (who.issuedBy === "organization" && isComputeWorker(who)) {
      const isAnothers = (maybeOwner: Option.Option<string>) => Option.exists(maybeOwner, (owner) => owner !== organization);
      const maybeLaunch = Option.filter(
        await findLiveLaunch(ctx.db, who.device, who.workflows),
        (launch) => !isAnothers(Option.map(Option.fromUndefinedOr(launch.receipt), (one) => one.organization)),
      );
      if (Option.isNone(maybeLaunch)) return refuseWorker();
    }
    return who;
  };

  /** The run's row when this device took it, or a refusal: a run without a row is refused too. */
  const ownRun = async (ctx: WorkerCtx, who: Worker, run: string): Promise<WorkerRun> => {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("workerRuns")
        .withIndex("by_run", (q) => q.eq("run", run))
        .unique(),
    );
    const taken = Option.getOrThrowWith(
      Option.filter(maybeRow, ({ device }) => device === who.device),
      () => new ConvexError({ tag: "RunNotYours", message: "that run isn't this device's" }),
    );
    refuseWorkflow(who, taken.workflow);
    return taken;
  };

  return { worker, ownRun };
};
