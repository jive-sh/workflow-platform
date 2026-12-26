import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";

/** Result of authorizing a person calling a workflow view or proposal function. */
export type WorkflowPersonAnswer = { readonly status: "allowed" } | { readonly status: "refused"; readonly reason: string };

/**
 * Authorizes a person calling a workflow view or proposal function for this organization. When `ownerOnly` is true, only
 * an owner of the organization may proceed; otherwise any member may proceed. Workers and CI jobs must be refused.
 */
export type AuthorizeWorkflowPerson = (ctx: { readonly auth: Auth }, input: { readonly ownerOnly: boolean }) => Promise<WorkflowPersonAnswer>;

/** Runs `authorizePerson` and throws `WorkflowAccessRefused` unless it explicitly answers `{ status: "allowed" }`. */
export const requireWorkflowPerson = async (ctx: { readonly auth: Auth }, authorizePerson: AuthorizeWorkflowPerson, ownerOnly: boolean): Promise<void> => {
  const answer = await authorizePerson(ctx, { ownerOnly });
  if (answer.status !== "allowed") {
    throw new ConvexError({ tag: "WorkflowAccessRefused", message: answer.reason });
  }
};
