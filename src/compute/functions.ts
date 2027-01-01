import { httpActionGeneric, makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import { sha256 } from "../worker-access/sha256";
import { componentFunction, findComponentFunction } from "./component-function";
import { reportedOutputOf } from "./machine-runs";
import { withoutSessionTokens } from "./start-failures";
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
const encodeExit = Schema.encodeSync(Schema.Struct({ exitCode: Schema.OptionFromNullOr(Schema.Number) }));
const isAccepted = Schema.is(Schema.Struct({ status: Schema.Literal("accepted") }));
/** Empty body for status-only HTTP responses, including 204 No Content which forbids a non-null body. */
const NO_BODY = Schema.encodeSync(Schema.Tuple([Schema.OptionFromNullOr(Schema.Never)]))([Option.none()]);
const answerOnly = (status: number) => new Response(...NO_BODY, { status });

export interface ComputeFunctionsInput {
  /** The name the compute connector is mounted under (`computeDigitalOcean`) and the system it connects to (`digitalocean`). */
  readonly mount: string;
  readonly system: string;
  readonly components: Readonly<Record<string, object>>;
  /** The module the organization's compute launcher is exported from (`computeLauncher`), whose `report` takes a machine's report. */
  readonly launcherModule: string;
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
  const launcherReport = makeFunctionReference<"mutation", Record<string, unknown>, unknown>(`${input.launcherModule}:report`);
  const launcherReportTaken = makeFunctionReference<"query", Record<string, unknown>, unknown>(`${input.launcherModule}:reportTaken`);
  return {
    /** The path `workerReport` is routed at in the app's `http.ts`. */
    workerReportPath: workerReportPath(system),
    /**
     * `POST <workerReportPath>`, which the app's `http.ts` routes here: a worker's machine posts its result once, with
     * the one-time secret made for that worker, and learns only whether it was taken. A machine of the stateless machine
     * contract (8.0.0) names its `<pool>/<name>`, and its launch takes the report: its output is kept as a file, with
     * session tokens removed. A machine the connector started through its bound operations names its connector tag,
     * which holds no `/`, and the connector takes its report as before.
     */
    workerReport: httpActionGeneric(async (ctx, request) => {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return answerOnly(413);
      const maybeReport = decodeReport(text);
      if (Option.isNone(maybeReport)) return answerOnly(400);
      const report = maybeReport.value;
      if (!report.worker.includes("/")) {
        const taken = await ctx.runAction(componentFunction<"action">(components, { mount, module: "reports", name: "report" }), encodeReport(report));
        return answerOnly(isAccepted(taken) ? 204 : 403);
      }
      const maybeOutput = reportedOutputOf(report.outputBase64);
      if (Option.isNone(maybeOutput)) return answerOnly(400);
      const output = withoutSessionTokens(maybeOutput.value);
      // Nothing is stored for a report nobody would take: the launcher is asked first, and decides again when it takes it.
      const claim = { worker: report.worker, secretHash: await sha256(report.secret), timedOut: report.timedOut };
      if ((await ctx.runQuery(launcherReportTaken, claim)) !== true) return answerOnly(403);
      const outputFile = await ctx.storage.store(new Blob([output], { type: "text/plain" }));
      const reported = { ...claim, ...encodeExit({ exitCode: report.exitCode }), output, outputFile };
      const taken = await ctx.runMutation(launcherReport, reported).catch(async (error: unknown) => {
        await ctx.storage.delete(outputFile);
        throw error;
      });
      if (taken !== "accepted") await ctx.storage.delete(outputFile);
      return answerOnly(taken === "accepted" ? 204 : 403);
    }),
  };
};
