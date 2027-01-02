import type { DefaultFunctionArgs, FunctionReference, FunctionType, FunctionVisibility } from "convex/server";
import { Option } from "effect";
import type { WorkerModelResources } from "../workflows/model-offers";
import type { AuthorizeWorkerSession } from "./checks";
import type { WorkerPurpose } from "./claims";

/** A function by its app's generated API, or by `makeFunctionReference`, whose type calls every function public. */
export type WorkerFunctionReference<Type extends FunctionType> = FunctionReference<Type, FunctionVisibility, DefaultFunctionArgs, unknown>;

/** The organization's own workflow functions (`workflowFunctions`), as its app's generated `internal` names them. */
export interface WorkflowReferences {
  readonly take: WorkerFunctionReference<"mutation">;
  readonly complete: WorkerFunctionReference<"mutation">;
  readonly fail: WorkerFunctionReference<"mutation">;
  readonly heartbeat: WorkerFunctionReference<"mutation">;
  readonly findTasks: WorkerFunctionReference<"query">;
  readonly budgets: WorkerFunctionReference<"query">;
  readonly createTask: WorkerFunctionReference<"mutation">;
  readonly workflow: WorkerFunctionReference<"query">;
  readonly task: WorkerFunctionReference<"query">;
  /**
   * One resource function of the connector a run's resource is bound to (`workflowFunctions`' `callResource`). With none,
   * `resourceCall` refuses every call, and no step of these workers may use `Resources`.
   */
  readonly maybeCallResource: Option.Option<WorkerFunctionReference<"action">>;
  /**
   * Withdraws one task of a workflow (`{ workflow, task, endState, note }`), calling its component's `tasks.withdraw`. With
   * none, `POST /worker/feedback/retract` refuses every item.
   */
  readonly maybeWithdrawTask: Option.Option<WorkerFunctionReference<"mutation">>;
  /**
   * Where one task of a workflow is now (`{ workflow, task }`, `workflowFunctions`' `taskStatus`), read from a fixed few
   * rows. With none, `GET /worker/feedback?item=` refuses every item.
   */
  readonly maybeTaskStatus: Option.Option<WorkerFunctionReference<"query">>;
  /**
   * Which of a long-lived worker's steps could hand out a task now (`workflowFunctions`' `waiting`). With none, the
   * worker query `waiting` refuses, and workers ask `take` on their own timer as before.
   */
  readonly maybeWaiting: Option.Option<WorkerFunctionReference<"query">>;
  /**
   * Keeps a waiting worker's report of its own models current between takes (`workflowFunctions`' `reportModels`). With
   * none, `reportModels` refuses, and a worker's report lasts only as long after its last take.
   */
  readonly maybeReportModels: Option.Option<WorkerFunctionReference<"mutation">>;
  /**
   * Claims a key for a running run's task (`workflowFunctions`' `claimKey`). With none, the worker mutation
   * `claimKey` refuses, and a step's `Tasks.claimKey` fails saying so.
   */
  readonly maybeClaimKey: Option.Option<WorkerFunctionReference<"mutation">>;
}

/**
 * How a feedback item handed over by mistake is retracted, as its workflow says (skill refinement's `retraction`): the
 * final end its task is withdrawn to, the ends an item is kept at instead because it already changed what the workflow
 * changes, and, by step, what a step that acts outside the platform leaves in place.
 */
export interface RetractionSettings {
  readonly endState: string;
  readonly keepWhenEndedAs: ReadonlyArray<string>;
  readonly changesThatStay: Readonly<Record<string, string>>;
}

/** The workflow a feedback item becomes a task of, and the fields and files that task starts with. */
export interface FeedbackSettings {
  readonly workflow: string;
  readonly fieldsOf: (input: { readonly item: string; readonly machine: string; readonly earlierTries: boolean }) => Readonly<Record<string, unknown>>;
  /** The name of the file holding the item's text. */
  readonly textFile: string;
  readonly earlierTriesFile: string;
  /** With none, `POST /worker/feedback/retract` refuses every item. */
  readonly maybeRetraction: Option.Option<RetractionSettings>;
}

export interface WorkerAccessInput {
  /** The one pool this organization's compute workers may belong to, or none where any may work. Trusted connector setting, never supplied by the worker. */
  readonly maybeWorkerScopedPool: Option.Option<string>;
  /** The Jive organization whose server this is. */
  readonly organization: string;
  /** The app module that exports these functions, so its own references can be made. */
  readonly module: string;
  readonly workflows: WorkflowReferences;
  /** Workflow names for which a worker must report the exact registered package version on every take: `[]` lets a worker of any version take steps. */
  readonly requirePackageVersionFor: ReadonlyArray<string>;
  /** Managed worker resources allowed on each package-version-gated workflow. */
  readonly workerModelResources: WorkerModelResources;
  /** With none, no feedback item is taken. */
  readonly maybeFeedback: Option.Option<FeedbackSettings>;
  /**
   * Authorizes a local worker's derived per-organization `sessionToken` (`syncedSessions` + local team permissions).
   * With none, synced-session worker calls fail closed.
   */
  readonly maybeAuthorizeSession: Option.Option<AuthorizeWorkerSession>;
  /**
   * Optional per-purpose workflow allowlist for synced-session local workers; with none, authorized local workers may
   * serve any installed workflow.
   */
  readonly maybeWorkerWorkflows: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
}

/**
 * What an organization that says nothing else gives its workers: no feedback items, no models of their own, no synced
 * session authorizer (failing closed for session tokens), and no per-purpose workflow restriction. Spread it first:
 * `{ ...WORKER_ACCESS_DEFAULTS, organization, … }`. It leaves out `maybeWorkerScopedPool` and
 * `requirePackageVersionFor`, since a worker may do more without them: an organization always says which it means.
 */
export const WORKER_ACCESS_DEFAULTS: Pick<WorkerAccessInput, "workerModelResources" | "maybeFeedback" | "maybeAuthorizeSession" | "maybeWorkerWorkflows"> = {
  workerModelResources: {},
  maybeFeedback: Option.none(),
  maybeAuthorizeSession: Option.none(),
  maybeWorkerWorkflows: Option.none(),
};
