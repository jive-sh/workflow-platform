import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import { isOrganizationSessionToken } from "../session";

/** Convex context surface shared by queries, mutations, and actions when authorizing a workflow person. */
export interface WorkflowAuthCtx {
  readonly runQuery: GenericActionCtx<GenericDataModel>["runQuery"];
}

/** Result of authorizing a person calling a workflow, workflow view, or proposal function. */
export type WorkflowPersonAnswer =
  { readonly status: "allowed" } | { readonly status: "allowed"; readonly account: string } | { readonly status: "refused"; readonly reason: string };

/** Result of authorizing a person calling a workflow function that attributes reads or writes to an account. */
export type WorkflowAccountAnswer = { readonly status: "allowed"; readonly account: string } | { readonly status: "refused"; readonly reason: string };

/** Inputs passed to `AuthorizeWorkflowPerson` and `AuthorizeWorkflowAccount`. */
export interface AuthorizeWorkflowPersonInput {
  readonly ownerOnly: boolean;
  /** Derived per-organization session token (`jive_org_...`) supplied by the caller. */
  readonly sessionToken: string;
}

/**
 * Authorizes a person calling a workflow, workflow view, or proposal function for this organization. When `ownerOnly` is
 * true, only an owner (or a caller holding `workflows:manage`) may proceed; otherwise any authorized member may proceed.
 * Workers and CI jobs must be refused. Returning `account` lets `activityRuntime` and `modelGroups` attribute per-account
 * worker model reports.
 */
export type AuthorizeWorkflowPerson = (ctx: WorkflowAuthCtx, input: AuthorizeWorkflowPersonInput) => Promise<WorkflowPersonAnswer>;

/**
 * Authorizes a person calling an account-attributed workflow function (such as workflow comments) for this organization.
 * Structurally assignable to `AuthorizeWorkflowPerson`, so an organization can share one person authorizer across views,
 * proposals, and comments. Workers and CI jobs must be refused.
 */
export type AuthorizeWorkflowAccount = (ctx: WorkflowAuthCtx, input: AuthorizeWorkflowPersonInput) => Promise<WorkflowAccountAnswer>;

/**
 * Runs `authorizePerson` and throws `WorkflowAccessRefused` unless it explicitly answers `{ status: "allowed" }`.
 * Returns the authorized person's non-empty account id when the authorizer provides one.
 */
export const requireWorkflowPerson = async (
  ctx: WorkflowAuthCtx,
  authorizePerson: AuthorizeWorkflowPerson,
  input: AuthorizeWorkflowPersonInput,
): Promise<Option.Option<string>> => {
  if (!isOrganizationSessionToken(input.sessionToken)) throw new ConvexError({ tag: "WorkflowAccessRefused", message: "Invalid organization session." });
  const answer = await authorizePerson(ctx, input);
  if (answer.status !== "allowed") {
    throw new ConvexError({ tag: "WorkflowAccessRefused", message: answer.reason });
  }
  return "account" in answer ? Option.filter(Option.some(answer.account), (account) => account.trim().length > 0) : Option.none();
};

/** Runs `authorizePerson` and throws `tag` unless it explicitly answers `{ status: "allowed", account }` with a non-empty account id. */
export const requireWorkflowAccount = async (
  ctx: WorkflowAuthCtx,
  authorizePerson: AuthorizeWorkflowAccount,
  input: AuthorizeWorkflowPersonInput,
  tag = "WorkflowAccessRefused",
): Promise<string> => {
  if (!isOrganizationSessionToken(input.sessionToken)) throw new ConvexError({ tag, message: "Invalid organization session." });
  const answer = await authorizePerson(ctx, input);
  if (answer.status !== "allowed") {
    throw new ConvexError({ tag, message: answer.reason });
  }
  if (answer.account.trim().length === 0) {
    throw new ConvexError({ tag, message: "Only a member of this organization may proceed." });
  }
  return answer.account;
};
