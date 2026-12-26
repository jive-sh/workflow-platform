import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";

/** Result of authorizing a person calling a workflow view or proposal function. */
export type WorkflowPersonAnswer = { readonly status: "allowed" } | { readonly status: "refused"; readonly reason: string };

/** Result of authorizing a person calling a workflow function that attributes reads or writes to an account. */
export type WorkflowAccountAnswer = { readonly status: "allowed"; readonly account: string } | { readonly status: "refused"; readonly reason: string };

/**
 * Authorizes a person calling a workflow view or proposal function for this organization. When `ownerOnly` is true, only
 * an owner of the organization may proceed; otherwise any member may proceed. Workers and CI jobs must be refused.
 */
export type AuthorizeWorkflowPerson = (ctx: { readonly auth: Auth }, input: { readonly ownerOnly: boolean }) => Promise<WorkflowPersonAnswer>;

/**
 * Authorizes a person calling an account-attributed workflow function (such as workflow comments) for this organization.
 * Structurally assignable to `AuthorizeWorkflowPerson`, so an organization can share one person authorizer across views,
 * proposals, and comments. Workers and CI jobs must be refused.
 */
export type AuthorizeWorkflowAccount = (ctx: { readonly auth: Auth }, input: { readonly ownerOnly: boolean }) => Promise<WorkflowAccountAnswer>;

/** Runs `authorizePerson` and throws `WorkflowAccessRefused` unless it explicitly answers `{ status: "allowed" }`. */
export const requireWorkflowPerson = async (ctx: { readonly auth: Auth }, authorizePerson: AuthorizeWorkflowPerson, ownerOnly: boolean): Promise<void> => {
  const answer = await authorizePerson(ctx, { ownerOnly });
  if (answer.status !== "allowed") {
    throw new ConvexError({ tag: "WorkflowAccessRefused", message: answer.reason });
  }
};

/** Runs `authorizePerson` and throws `tag` unless it explicitly answers `{ status: "allowed", account }` with a non-empty account id. */
export const requireWorkflowAccount = async (
  ctx: { readonly auth: Auth },
  authorizePerson: AuthorizeWorkflowAccount,
  ownerOnly: boolean,
  tag = "WorkflowAccessRefused",
): Promise<string> => {
  const answer = await authorizePerson(ctx, { ownerOnly });
  if (answer.status !== "allowed") {
    throw new ConvexError({ tag, message: answer.reason });
  }
  if (answer.account.trim().length === 0) {
    throw new ConvexError({ tag, message: "Only a member of this organization may proceed." });
  }
  return answer.account;
};
