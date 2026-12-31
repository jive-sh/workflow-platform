import { Option, Result, Schema } from "effect";

/** A refusal a Convex call fails with: the engine's and the worker checks' `ConvexError`s carry their tag in `data`. */
const Refusal = Schema.Struct({ data: Schema.Struct({ tag: Schema.String }) });

/** Whether a call is let through: `runAllowed`, `recordFile`, `tasks.withdraw` and the like refuse by throwing. */
export const attempt = async <Answer>(call: () => Promise<Answer>): Promise<Result.Result<Answer, unknown>> => {
  try {
    return Result.succeed(await call());
  } catch (error) {
    return Result.fail(error);
  }
};

/** The tag of the refusal a call failed with, or none for any other failure. */
export const findRefusalTag = (failure: unknown): Option.Option<string> => Option.map(Schema.decodeUnknownOption(Refusal)(failure), ({ data }) => data.tag);

/**
 * The refusals `workerFunctions`' `resourceCall` throws before it reaches a connector: the worker's session or run isn't
 * its own (`worker`, `ownRun`), or the call's arguments are over `MAX_FIELDS_BYTES` (`refuseOver`). Only these are a
 * refusal of a resource call. Any other failure, a connector's own `ConvexError` included, is a call that got no answer.
 */
const ResourceCallRefusal = Schema.Struct({
  data: Schema.Struct({ tag: Schema.Literals(["WorkerRefused", "RunNotYours", "WorkerRequestTooLarge"]), message: Schema.String }),
});

/** The refusal of `resourceCall` a call failed with, by its tag and words, or none for any other failure. */
export const findResourceCallRefusal = (failure: unknown): Option.Option<{ readonly tag: string; readonly message: string }> =>
  Option.map(Schema.decodeUnknownOption(ResourceCallRefusal)(failure), ({ data }) => data);
