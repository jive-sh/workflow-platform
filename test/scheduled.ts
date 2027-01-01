import { onTestFinished } from "bun:test";
import type { GenericDataModel, GenericMutationCtx } from "convex/server";

/** What of a mutation's context cancelling needs: the system tables and the scheduler, the same whatever the schema. */
interface SchedulingCtx {
  readonly db: { readonly system: GenericMutationCtx<GenericDataModel>["db"]["system"] };
  readonly scheduler: GenericMutationCtx<GenericDataModel>["scheduler"];
}
/** `run` of a convex-test backend, as `(handler) => t.run(handler)` passes it on. */
type Run = (handler: (ctx: SchedulingCtx) => Promise<void>) => Promise<void>;

/** More than any test here schedules: a day of wakes, one each minute, is 2,880 jobs with their cancellations. */
const MOST_JOBS = 16_384;

/**
 * Cancels, when the test that calls it ends, every function the backend still has scheduled. convex-test runs a scheduled
 * function from a real `setTimeout` that nothing ends, and the launcher's wake schedules the next one each minute, so a
 * wake a test left pending ran about a minute later inside whichever test was running then: with a `crypto.randomUUID` that
 * test had replaced, it moved the names that test counts (run 53083831330 of verify/with-turn-fields). A cancelled job's timer still
 * fires, and does nothing.
 */
export const cancelScheduledWhenTestEnds = (run: Run): void => {
  onTestFinished(() =>
    run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(MOST_JOBS);
      for (const job of jobs) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
    }),
  );
};
