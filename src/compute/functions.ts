import { httpActionGeneric } from "convex/server";
import { Option, Schema } from "effect";
import { componentFunction, findComponentFunction } from "./component-function";
import { workerReportPath } from "./worker-report";

/** The output a worker sends, base64, and the rest of its report, with room to spare. */
const WORKER_REPORT_MAX_BYTES = 128 * 1024;

/** A worker's report as its machine sends it. A machine that never ran its command has no exit code. */
const Report = Schema.Struct({
  worker: Schema.String,
  secret: Schema.String,
  exitCode: Schema.OptionFromNullOr(Schema.Number),
  timedOut: Schema.Boolean,
  outputBase64: Schema.String,
});
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Report));
const encodeReport = Schema.encodeSync(Report);
const isAccepted = Schema.is(Schema.Struct({ status: Schema.Literal("accepted") }));
/** Empty body for status-only HTTP responses, including 204 No Content which forbids a non-null body. */
const NO_BODY = Schema.encodeSync(Schema.Tuple([Schema.OptionFromNullOr(Schema.Never)]))([Option.none()]);
const answerOnly = (status: number) => new Response(...NO_BODY, { status });

export interface ComputeFunctionsInput {
  /** The name the compute connector is mounted under (`computeDigitalOcean`) and the system it connects to (`digitalocean`). */
  readonly mount: string;
  readonly system: string;
  readonly components: Readonly<Record<string, object>>;
}

/**
 * The route a compute connector's worker machine reports its result on. Nothing here runs, reads or removes a worker or a
 * filesystem: the compute launcher alone starts, reads and removes workflows' machines (7.0.0), and a person or CI job
 * reaches the connector through the organization's own connector API.
 */
export const computeFunctions = (input: ComputeFunctionsInput) => {
  const { mount, system, components } = input;
  if (Option.isNone(findComponentFunction<"action">(components, { mount, module: "reports", name: "report" }))) {
    throw new Error(`the compute connector ${mount} has no component; convex.config.ts installs it with installConnectors`);
  }
  return {
    /** The path `workerReport` is routed at in the app's `http.ts`. */
    workerReportPath: workerReportPath(system),
    /**
     * `POST <workerReportPath>`, which the app's `http.ts` routes here: a worker's machine posts its result once, with
     * the one-time secret made for that worker. The connector takes it or not, and the machine learns only which.
     */
    workerReport: httpActionGeneric(async (ctx, request) => {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return answerOnly(413);
      const maybeReport = decodeReport(text);
      if (Option.isNone(maybeReport)) return answerOnly(400);
      const taken = await ctx.runAction(componentFunction<"action">(components, { mount, module: "reports", name: "report" }), encodeReport(maybeReport.value));
      return answerOnly(isAccepted(taken) ? 204 : 403);
    }),
  };
};
