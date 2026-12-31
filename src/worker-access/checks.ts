import type { DataModelFromSchemaDefinition, GenericActionCtx, GenericDataModel, QueryInitializer, SchemaDefinition } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import { isLiveComputeLaunch, type LaunchReader, type LauncherModel } from "../compute/tables";
import { computeDevice, WORKER_REFUSED, refuseWorkflow, type Worker, type WorkerPurpose } from "./claims";
import { isOrganizationSessionToken } from "../session";
import type { workerTables } from "./tables";

type WorkerTables = DataModelFromSchemaDefinition<SchemaDefinition<typeof workerTables, true>>;
/** The tables the worker functions keep, and the launcher's record of the compute workers it started. */
export type WorkerModel = WorkerTables & Pick<LauncherModel, "computeLaunches">;

/** Convex context surface shared by queries, mutations, and HTTP actions when authorizing a synced worker session. */
export interface WorkerSessionCtx {
  readonly runQuery: GenericActionCtx<GenericDataModel>["runQuery"];
}

/** What the checks read: `runQuery`, the runs devices took, and the compute workers that were started. */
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
export type WorkerSessionAnswer =
  | { readonly status: "allowed"; readonly session: WorkerSession | { readonly worker: string; readonly workflow: string } }
  | { readonly status: "refused"; readonly reason: string };

/**
 * Authorizes a local worker's derived per-organization `sessionToken` (`jive_org_...`) for `purpose` (`"work"` or `"intake"`).
 * Called from both Convex query/mutation contexts (`workerFunctions`, `workflowCommentFunctions`) and HTTP action
 * contexts (`workerHttp`). Must fail closed whenever the session is missing, expired, revoked, stale, or lacks the
 * organization team capability for `purpose`. Only return `{ worker, workflow }` for a verified launch-bound session.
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
  const token = input.sessionToken;
  if (Option.isNone(input.maybeAuthorizeSession) || !isOrganizationSessionToken(token)) {
    return Option.none();
  }
  const answer = await input.maybeAuthorizeSession.value(ctx, {
    organization: input.organization,
    purpose: input.purpose,
    sessionToken: token,
  });
  if (answer.status !== "allowed") return Option.none();
  const workflows = Option.match(input.maybeWorkerWorkflows, {
    onNone: (): ReadonlyArray<string> => ["*"],
    onSome: (byPurpose) => byPurpose[input.purpose],
  });
  if (workflows.length === 0 || !workflows.every(isWorkerName)) return Option.none();
  if ("worker" in answer.session) {
    const { worker, workflow } = answer.session;
    const device = computeDevice(worker);
    if (input.purpose !== "work" || !isWorkerName(worker) || !isWorkerName(device) || !isWorkerName(workflow) || workflow === "*") return Option.none();
    if (!workflows.includes("*") && !workflows.includes(workflow)) return Option.none();
    return Option.some({ issuedBy: "session", device, deviceName: device, workflows: [workflow], maybeAccount: Option.none() });
  }
  const { accountId, maybeDeviceId, maybeDeviceName } = answer.session;
  if (accountId.trim().length === 0 || !isWorkerName(accountId)) return Option.none();
  const device = Option.getOrElse(
    Option.filter(maybeDeviceId, (id) => id.length > 0),
    () => `account:${accountId}`,
  );
  if (!isWorkerName(device) || device.startsWith("compute:")) return Option.none();
  const deviceName = Option.getOrElse(Option.filter(maybeDeviceName, isWorkerName), () => device);
  return Option.some({
    issuedBy: "session",
    device,
    deviceName,
    workflows,
    maybeAccount: Option.some(accountId),
  });
};

export const findDeviceRun = async (ctx: WorkerCtx, { run, device }: Pick<WorkerRun, "run" | "device">) =>
  Option.filter(
    Option.fromNullOr(
      await ctx.db
        .query("workerRuns")
        .withIndex("by_run", (q) => q.eq("run", run))
        .unique(),
    ),
    (row) => row.device === device,
  );

/** Worker and comment functions enforce the same session, launch and run ownership checks. */
export const workerChecks = ({
  organization,
  maybeAuthorizeSession,
  maybeWorkerWorkflows,
}: {
  readonly organization: string;
  readonly maybeAuthorizeSession: Option.Option<AuthorizeWorkerSession>;
  readonly maybeWorkerWorkflows: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
}) => {
  const worker = async (ctx: WorkerCtx, purpose: WorkerPurpose, sessionToken: string): Promise<Worker> => {
    const maybeWorker = await findSessionWorker(ctx, { organization, purpose, sessionToken, maybeAuthorizeSession, maybeWorkerWorkflows });
    if (Option.isNone(maybeWorker)) return refuseWorker();
    const who = maybeWorker.value;
    if (isComputeWorker(who) && !(await isLiveComputeLaunch(ctx.db, organization, who.device, who.workflows))) return refuseWorker();
    return who;
  };

  /** The run's row when this device took it, or a refusal: a run without a row is refused too. */
  const ownRun = async (ctx: WorkerCtx, who: Worker, run: string): Promise<WorkerRun> => {
    const taken = Option.getOrThrowWith(
      await findDeviceRun(ctx, { run, device: who.device }),
      () => new ConvexError({ tag: "RunNotYours", message: "that run isn't this device's" }),
    );
    refuseWorkflow(who, taken.workflow);
    return taken;
  };

  return { worker, ownRun };
};
