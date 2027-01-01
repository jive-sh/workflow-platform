import { httpActionGeneric } from "convex/server";
import { Option, Record, Result, Schema } from "effect";
import { findSessionWorker, type WorkerSessionCtx } from "./checks";
import { ORG_SESSION_TOKEN_PREFIX, WORKER_REFUSED, allowsWorkflow, type Worker, type WorkerPurpose } from "./claims";
import { MAX_FEEDBACK_BYTES, MAX_FEEDBACK_ID, MAX_FILE_BYTES, MAX_FILE_NAME } from "./limits";
import { attempt, findRefusalTag } from "./refusals";
import { FeedbackRetraction, RETRACTION_NOT_OFFERED, RETRACTION_RUNS_LEFT_OUT, statusOfRetraction } from "./retraction";
import type { WorkerAccessInput, WorkerFunctionReference } from "./settings";
import { sha256 } from "./sha256";
import { FEEDBACK_STATUS_NOT_OFFERED, FeedbackStatus, statusOfFeedbackStatus } from "./status";

export { ORG_SESSION_TOKEN_PREFIX };

/** Dedicated HTTP header carrying a derived per-organization session credential (`jive_org_...`). */
export const ORG_SESSION_TOKEN_HEADER = "x-jive-session-token";

/** The references the HTTP routes call, as an app's generated API or `workerFunctions(...).references` gives them. */
export interface WorkerHttpReferences {
  readonly runAllowed: WorkerFunctionReference<"query">;
  readonly fileAllowed: WorkerFunctionReference<"query">;
  readonly recordFile: WorkerFunctionReference<"mutation">;
  readonly recordFeedback: WorkerFunctionReference<"mutation">;
  readonly forgetFile: WorkerFunctionReference<"mutation">;
  readonly retractFeedback: WorkerFunctionReference<"mutation">;
  readonly feedbackStatus: WorkerFunctionReference<"query">;
}

/** An HTTP answer with nothing cached and nothing readable by another origin. */
const answer = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (status: number, reason: string): Response => answer(status, { refused: true, reason });
/** One answer to whatever the worker may not do. */
const refuseWorker = (status = 403): Response => refuse(status, WORKER_REFUSED);

const FeedbackItem = Schema.fromJsonString(
  Schema.Struct({
    item: Schema.String,
    text: Schema.String.check(Schema.isMinLength(1)),
    earlierTries: Schema.OptionFromOptionalKey(Schema.String),
  }),
);
const Recorded = Schema.Struct({ task: Schema.String, added: Schema.Boolean });
const RetractedItem = Schema.fromJsonString(Schema.Struct({ item: Schema.String }));
/** The status of a feedback item that wasn't recorded, by the tag of its refusal. Every other refusal is the worker's: 403. */
const STATUS_OF_REFUSAL: Readonly<Record<string, number>> = { FeedbackDiffers: 409, WorkerRequestTooLarge: 429 };

/** A request's body, or none when it is larger than `limit`, which its declared length may already say. */
const findBody = async (request: Request, limit: number): Promise<Option.Option<ArrayBuffer>> => {
  if (Option.exists(Option.fromNullOr(request.headers.get("content-length")), (declared) => Number(declared) > limit)) return Option.none();
  return Option.filter(Option.some(await request.arrayBuffer()), ({ byteLength }) => byteLength <= limit);
};

const textOfQuery = (request: Request, name: string): string => Option.getOrElse(Option.fromNullOr(new URL(request.url).searchParams.get(name)), () => "");

/** An explicit session header takes precedence, even when malformed. */
const findSessionToken = (request: Request): Option.Option<string> => {
  const maybeHeaderToken = Option.fromNullOr(request.headers.get(ORG_SESSION_TOKEN_HEADER));
  if (Option.isSome(maybeHeaderToken)) return Option.some(maybeHeaderToken.value.trim());
  return Option.flatMap(Option.fromNullOr(request.headers.get("authorization")), (header) =>
    Option.filter(
      Option.flatMap(Option.fromNullOr(/^Bearer\s+(\S+)$/i.exec(header.trim())), (found) => Option.fromUndefinedOr(found[1])),
      (token) => token.startsWith(ORG_SESSION_TOKEN_PREFIX),
    ),
  );
};

/**
 * The HTTP routes a worker uses: `POST /worker/files?run=&name=` keeps a file for the run, `GET /worker/files?run=&ref=`
 * reads one, `POST /worker/feedback` adds a feedback item, `POST /worker/feedback/retract` retracts one, and
 * `GET /worker/feedback?item=` reads what became of one.
 *
 * Send the organization session in X-Jive-Session-Token or as a bearer credential.
 */
export const workerHttp = (
  {
    organization,
    maybeFeedback,
    maybeAuthorizeSession,
    maybeWorkerWorkflows,
  }: Pick<WorkerAccessInput, "organization" | "maybeFeedback" | "maybeAuthorizeSession" | "maybeWorkerWorkflows">,
  references: WorkerHttpReferences,
) => {
  interface AuthenticatedWorker {
    readonly worker: Worker;
    readonly sessionToken: string;
  }

  const findWorker = async (ctx: WorkerSessionCtx, request: Request, purpose: WorkerPurpose): Promise<Option.Option<AuthenticatedWorker>> => {
    const maybeSessionToken = findSessionToken(request);
    if (Option.isNone(maybeSessionToken)) return Option.none();
    const sessionToken = maybeSessionToken.value;
    const resolved = await attempt(() => findSessionWorker(ctx, { organization, purpose, sessionToken, maybeAuthorizeSession, maybeWorkerWorkflows }));
    return Option.map(Option.flatten(Result.getSuccess(resolved)), (worker) => ({ worker, sessionToken }));
  };

  /** The authenticated intake worker when its credential may act on the feedback workflow: what every feedback route requires. */
  const findFeedbackWorker = async (ctx: WorkerSessionCtx, request: Request): Promise<Option.Option<AuthenticatedWorker>> =>
    Option.map(
      Option.filter(Option.all({ auth: await findWorker(ctx, request, "intake"), feedback: maybeFeedback }), ({ auth, feedback }) =>
        allowsWorkflow(auth.worker, feedback.workflow),
      ),
      ({ auth }) => auth,
    );

  return {
    storeFile: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findWorker(ctx, request, "work");
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const { sessionToken } = maybeAuth.value;
      const run = textOfQuery(request, "run");
      const name = textOfQuery(request, "name");
      if (run === "" || name === "" || name.length > MAX_FILE_NAME) return refuse(400, "a file needs a run and a name");
      if (Result.isFailure(await attempt(() => ctx.runQuery(references.runAllowed, { run, sessionToken })))) return refuseWorker();
      const maybeBody = await findBody(request, MAX_FILE_BYTES);
      if (Option.isNone(maybeBody)) return refuse(413, "the file is too large");
      const ref = await ctx.storage.store(new Blob([maybeBody.value]));
      const recorded = await attempt(() => ctx.runMutation(references.recordFile, { run, ref, name, size: maybeBody.value.byteLength, sessionToken }));
      if (Result.isSuccess(recorded)) return answer(200, { name, ref });
      await ctx.runMutation(references.forgetFile, { ref });
      return refuseWorker();
    }),
    readFile: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findWorker(ctx, request, "work");
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const { sessionToken } = maybeAuth.value;
      const run = textOfQuery(request, "run");
      const ref = textOfQuery(request, "ref");
      if (run === "" || ref === "") return refuse(400, "a file read needs a run and a file");
      const allowed = await attempt(() => ctx.runQuery(references.fileAllowed, { run, ref, sessionToken }));
      if (Result.isFailure(allowed) || Option.isNone(Option.fromNullOr(allowed.success))) return refuseWorker();
      return Option.match(Option.fromNullOr(await ctx.storage.get(ref)), {
        onNone: () => refuse(404, "no such file"),
        onSome: (file) => new Response(file, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }),
      });
    }),
    addFeedback: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findFeedbackWorker(ctx, request);
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const { sessionToken } = maybeAuth.value;
      const maybeBody = await findBody(request, MAX_FEEDBACK_BYTES * 2);
      if (Option.isNone(maybeBody)) return refuse(413, "the item is too large");
      const maybeItem = Schema.decodeUnknownOption(FeedbackItem)(new TextDecoder().decode(maybeBody.value));
      if (Option.isNone(maybeItem)) return refuse(400, "not a feedback item");
      const { item, text } = maybeItem.value;
      const maybeEarlier = Option.filter(maybeItem.value.earlierTries, (earlier) => earlier !== "");
      if ([text, ...Option.toArray(maybeEarlier)].some(({ length }) => length > MAX_FEEDBACK_BYTES)) return refuse(413, "the item is too large");
      const contentHash = await sha256(text);
      const ref = await ctx.storage.store(new Blob([text]));
      const maybeEarlierRef = Option.isSome(maybeEarlier) ? Option.some(await ctx.storage.store(new Blob([maybeEarlier.value]))) : Option.none();
      const forget = async (): Promise<void> => {
        for (const stored of [ref, ...Option.toArray(maybeEarlierRef)]) await ctx.runMutation(references.forgetFile, { ref: stored });
      };
      const recorded = await attempt(async () =>
        Schema.decodeUnknownSync(Recorded)(
          await ctx.runMutation(references.recordFeedback, {
            item,
            contentHash,
            ref,
            size: text.length,
            ...Record.getSomes({ earlierRef: maybeEarlierRef }),
            sessionToken,
          }),
        ),
      );
      if (Result.isFailure(recorded)) {
        await forget();
        const maybeStatus = Option.flatMap(findRefusalTag(recorded.failure), (tag) => Record.get(STATUS_OF_REFUSAL, tag));
        return refuseWorker(Option.getOrElse(maybeStatus, () => 403));
      }
      if (!recorded.success.added) await forget();
      return answer(200, recorded.success);
    }),
    /**
     * `POST /worker/feedback/retract` with `{ "item": "<id>" }`: the device that added the item withdraws its task, in one
     * transaction (`retractFeedback`). Answers 200, 404 or 409 with `{ outcome, … }`; an organization that retracts nothing
     * answers 404 with a refusal and no outcome, and a task with more runs than one read gives 409 with a refusal.
     */
    retractFeedback: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findFeedbackWorker(ctx, request);
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const { sessionToken } = maybeAuth.value;
      const maybeBody = await findBody(request, MAX_FEEDBACK_ID * 4);
      if (Option.isNone(maybeBody)) return refuse(413, "the request is too large");
      const maybeItem = Schema.decodeUnknownOption(RetractedItem)(new TextDecoder().decode(maybeBody.value));
      if (Option.isNone(maybeItem)) return refuse(400, "not a feedback item's id");
      const { item } = maybeItem.value;
      const retracted = await attempt(() => ctx.runMutation(references.retractFeedback, { item, sessionToken }));
      if (Result.isFailure(retracted)) {
        if (Option.contains(findRefusalTag(retracted.failure), RETRACTION_NOT_OFFERED.tag)) return refuse(404, RETRACTION_NOT_OFFERED.message);
        if (Option.contains(findRefusalTag(retracted.failure), RETRACTION_RUNS_LEFT_OUT.tag)) return refuse(409, RETRACTION_RUNS_LEFT_OUT.message);
        return refuseWorker();
      }
      const done = Schema.decodeUnknownSync(FeedbackRetraction)(retracted.success);
      return answer(statusOfRetraction(done), done);
    }),
    /**
     * `GET /worker/feedback?item=<id>`: where a feedback item the calling device added is now, writing nothing
     * (`feedbackStatus`), under the same intake credential and checks as adding and retracting one. Answers 200 with
     * `{ outcome: "queued" | "inStep" | "ended" | "retracted", task, … }`, or 404 with `{ outcome: "notFound" }` for an item
     * this device never added, whoever else did; an organization that tells no status answers 404 with a refusal.
     */
    feedbackStatus: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findFeedbackWorker(ctx, request);
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const { sessionToken } = maybeAuth.value;
      const maybeItem = Option.fromNullOr(new URL(request.url).searchParams.get("item"));
      if (Option.isNone(maybeItem)) return refuse(400, "not a feedback item's id");
      const read = await attempt(() => ctx.runQuery(references.feedbackStatus, { item: maybeItem.value, sessionToken }));
      if (Result.isFailure(read)) {
        if (Option.contains(findRefusalTag(read.failure), FEEDBACK_STATUS_NOT_OFFERED.tag)) return refuse(404, FEEDBACK_STATUS_NOT_OFFERED.message);
        return refuseWorker();
      }
      const status = Schema.decodeUnknownSync(FeedbackStatus)(read.success);
      return answer(statusOfFeedbackStatus(status), status);
    }),
  };
};
