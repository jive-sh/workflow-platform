import { ConvexError } from "convex/values";
import type { Option } from "effect";

export { ORG_SESSION_TOKEN_PREFIX } from "../session";

/**
 * What a worker call may do. `work` takes tasks and reports on them; `intake` adds or retracts feedback items.
 */
export const WORKER_PURPOSES = ["work", "intake"] as const;
export type WorkerPurpose = (typeof WORKER_PURPOSES)[number];

export interface Worker {
  /** The machine: synced session's `deviceId` (or `account:<id>` fallback), or `compute:<id>`. Never caller-supplied. */
  readonly device: string;
  /** Human-readable device label for records. */
  readonly deviceName: string;
  /** The workflows the worker may touch (`["*"]` permits any installed workflow for an authorized synced session). */
  readonly workflows: ReadonlyArray<string>;
  readonly issuedBy: "session";
  readonly maybeAccount: Option.Option<string>;
}

export const computeDevice = (worker: string): string => `compute:${worker}`;

/** What a caller is told it may not do: one answer, so a credential of another organization or purpose learns nothing. */
export const WORKER_REFUSED = "This worker's token doesn't allow this.";

const refuse = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: WORKER_REFUSED });
};

/** Whether `worker` is allowed to operate on `workflow`. Wildcard `"*"` applies only to synced-session local workers. */
export const allowsWorkflow = (worker: Worker, workflow: string): boolean => worker.workflows.includes("*") || worker.workflows.includes(workflow);

/** Backwards-compatible alias for `allowsWorkflow`. */
export const namesWorkflow = (worker: Worker, workflow: string): boolean => allowsWorkflow(worker, workflow);

/** Refuses a workflow the worker may not touch (`allowsWorkflow`); used for every workflow a call names, its own and any it reads or writes. */
export const refuseWorkflow = (worker: Worker, workflow: string): void => {
  if (!allowsWorkflow(worker, workflow)) refuse();
};
