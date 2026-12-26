import { ConvexError } from "convex/values";
import { Cause, Effect, Exit, Option, pipe } from "effect";
import type { MutationCtx } from "./_generated/server";
import type { EngineError } from "./errors";
import { ConvexWorkflowStore, WorkflowStore } from "./store";

/**
 * The runtime boundary between a Convex mutation and the engine: runs one engine operation against this mutation's
 * tables. An expected engine error becomes a ConvexError the caller can read (`data.tag`), and fails the whole
 * transaction, so nothing the operation wrote is kept.
 */
export const runEngine = async <A>(ctx: MutationCtx, operation: Effect.fn.Return<A, EngineError, WorkflowStore>): Promise<A> => {
  const exit = await Effect.runPromiseExit(
    pipe(
      Effect.gen(() => operation),
      Effect.provideService(WorkflowStore, new ConvexWorkflowStore(ctx)),
    ),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  const maybeError = Cause.findErrorOption(exit.cause);
  if (Option.isSome(maybeError)) {
    throw new ConvexError({ tag: maybeError.value._tag, message: maybeError.value.message });
  }
  throw new Error(Cause.pretty(exit.cause));
};
