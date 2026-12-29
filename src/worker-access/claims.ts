import { ConvexError } from "convex/values";
import { Option } from "effect";

/**
 * WHO A WORKER IS (Phase 1 dual-accept):
 * - A local machine worker proxied through `jive-daemon`, authenticated via push-synced per-organization session
 *   (`syncedSessions`) and authorized locally via organization team permissions (`issuedBy: "session"`).
 * - A legacy Jive-signed worker JWT (`WORKER_ISSUER`, `issuedBy: "jive"`) or managed org-signed JWT (`workerKind:
 *   "managed"`, `issuedBy: "organization"`), accepted ONLY when `sessionToken` is omitted during rollout.
 * - Or a compute worker the organization's own launcher started (`organization-tokens.ts`), signed by this server's
 *   `WORKER_SIGNING_KEY` (`issuedBy: "organization"`, `device: "compute:..."`).
 */

/** Jive's issuer: kept during Phase 1 rollout alongside synced-session auth. */
export const WORKER_ISSUER = "https://api.jive.sh";

/** Prefix of derived per-organization session credentials (`jive_org_...`). */
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

/** What a token for this organization is made for (a worker's, or a job's for the CI gate), so a token of one organization opens no other. */
export const organizationAudience = (organization: string): string => `jive-organization:${organization}`;

/** What an access token for a person of this organization is made for: the app's token, signed by Jive's server with `typ` `jive-organization-access+jwt`. */
export const organizationAccessAudience = (organization: string): string => `jive-organization-access:${organization}`;

/**
 * What a worker call may do. `work` takes tasks and reports on them; `intake` adds or retracts feedback items. A token
 * has exactly one, and a purpose added later (such as a reader's) opens nothing here.
 */
export const WORKER_PURPOSES = ["work", "intake"] as const;
export type WorkerPurpose = (typeof WORKER_PURPOSES)[number];

interface BaseWorker {
  /** The machine: synced session's `deviceId` (or `account:<id>` fallback), Jive's device id, or `compute:<id>`. Never caller-supplied. */
  readonly device: string;
  /** Human-readable device label for records. */
  readonly deviceName: string;
  /** The workflows the worker may touch (`["*"]` permits any installed workflow for an authorized synced session). */
  readonly workflows: ReadonlyArray<string>;
}

/** An authenticated worker: either a synced-session local worker (`issuedBy: "session"`) or a JWT worker (`"jive"` or `"organization"`). */
export type Worker =
  (BaseWorker & { readonly issuedBy: "session"; readonly maybeAccount: Option.Option<string> }) | (BaseWorker & { readonly issuedBy: "jive" | "organization" });

const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;
const isJwtWorkflowName = (value: unknown): value is string => isName(value) && value !== "*";
const isWorkflowList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every(isJwtWorkflowName);

/** What a caller is told it may not do: one answer, so a credential of another organization or purpose learns nothing. */
export const WORKER_REFUSED = "This worker's token doesn't allow this.";

const refuse = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: WORKER_REFUSED });
};

const findIssuedBy = (issuer: unknown, maybeOwnIssuer: Option.Option<string>): Option.Option<"jive" | "organization"> => {
  if (issuer === WORKER_ISSUER) return Option.some("jive");
  return Option.map(
    Option.filter(maybeOwnIssuer, (own) => own === issuer),
    () => "organization",
  );
};

/**
 * The worker a JWT names, for one organization and purpose. The identity is Convex's, already checked against the
 * issuer's keys, the audience and the expiry: this checks what it claims, before anything is read or written.
 */
export const workerOf = (
  maybeIdentity: Option.Option<Readonly<Record<string, unknown>>>,
  expected: {
    readonly organization: string;
    readonly purpose: WorkerPurpose;
    /** This server's own issuer (`CONVEX_SITE_URL`), whose tokens name compute or managed workers; with none, it signs none. */
    readonly maybeOwnIssuer: Option.Option<string>;
  },
): Worker => {
  if (Option.isNone(maybeIdentity)) return refuse();
  const identity = maybeIdentity.value;
  const maybeIssuedBy = findIssuedBy(identity["issuer"], expected.maybeOwnIssuer);
  if (Option.isNone(maybeIssuedBy)) return refuse();
  const issuedBy = maybeIssuedBy.value;
  if (issuedBy === "organization") {
    const compute = typeof identity["device"] === "string" && identity["device"].startsWith("compute:");
    const maybeWorkerKind = Option.fromUndefinedOr(identity["workerKind"]);
    if (compute ? expected.purpose !== "work" || Option.isSome(maybeWorkerKind) : !Option.contains(maybeWorkerKind, "managed")) return refuse();
  }
  if (identity["organization"] !== expected.organization) return refuse();
  if (identity["purpose"] !== expected.purpose) return refuse();
  const { device, deviceName, workflows } = identity;
  if (!isName(device) || !isName(deviceName) || !isWorkflowList(workflows)) return refuse();
  return { issuedBy, device, deviceName, workflows };
};

/** Whether `worker` is allowed to operate on `workflow`. Wildcard `"*"` applies only to synced-session local workers. */
export const allowsWorkflow = (worker: Worker, workflow: string): boolean =>
  (worker.issuedBy === "session" && worker.workflows.includes("*")) || worker.workflows.includes(workflow);

/** Backwards-compatible alias for `allowsWorkflow`. */
export const namesWorkflow = (worker: Worker, workflow: string): boolean => allowsWorkflow(worker, workflow);

/** Refuses a workflow the worker may not touch (`allowsWorkflow`); used for every workflow a call names, its own and any it reads or writes. */
export const refuseWorkflow = (worker: Worker, workflow: string): void => {
  if (!allowsWorkflow(worker, workflow)) refuse();
};
