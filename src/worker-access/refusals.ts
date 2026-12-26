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
