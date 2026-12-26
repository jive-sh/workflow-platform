import { defineMachine, defineMachines } from "@convex-dev/state-machines";
import { Option } from "effect";
import type { ReviewSettings } from "../src/graph";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import schema from "./schema";

// A decision belongs to one attempt. A revision returns the task to its BPMN queue for a fresh attempt.
// Only the engine invokes this machine, in the transaction that consumes the worker's running lease.
const review = defineMachine(
  schema,
  {
    name: "review",
    table: "reviews",
    history: false,
    callers: { engine: "The review run is no longer active." },
    events: { engine: { begin: {}, revise: {}, approve: {}, reject: {}, fail: {} } },
    states: {
      start: { on: { begin: { to: "reviewing" } } },
      reviewing: {
        on: {
          revise: { to: "revision" },
          approve: { to: "approval" },
          reject: { to: "rejection" },
          fail: { to: "failure" },
        },
      },
      revision: {},
      approval: {},
      rejection: {},
      failure: {},
    },
  },
  {
    callers: { engine: async ({ db }, { row }) => Option.exists(Option.fromNullOr(await db.get(row.run)), (run) => run.status === "running") },
  },
);
defineMachines(schema, [review]);

export type Review = ReviewSettings;

export async function decide(ctx: MutationCtx, run: Id<"stepRuns">, rules: Review, outcome: string) {
  const event = outcome === rules.revision ? "revise" : outcome === rules.approval ? "approve" : outcome === rules.rejection ? "reject" : "fail";
  const attempt = await review.create(ctx, { run }, { type: "begin" });
  const decision = await review.send(ctx, attempt.id, { type: event });
  if (decision.to === "reviewing") throw new Error("Review did not reach a decision");
  return rules[decision.to];
}

export async function deleteReview(ctx: MutationCtx, run: Id<"stepRuns">) {
  const maybeAttempt = Option.fromNullOr(
    await ctx.db
      .query("reviews")
      .withIndex("by_run", (q) => q.eq("run", run))
      .unique(),
  );
  if (Option.isSome(maybeAttempt)) await ctx.db.delete(maybeAttempt.value._id);
}
