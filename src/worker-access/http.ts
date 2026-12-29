import { httpActionGeneric } from "convex/server";
import { Option, Record, Result, Schema } from "effect";
import { findSessionWorker, type WorkerSessionCtx } from "./checks";
import { ORG_SESSION_TOKEN_PREFIX, WORKER_REFUSED, allowsWorkflow, workerOf, type Worker, type WorkerPurpose } from "./claims";
import { MAX_FEEDBACK_BYTES, MAX_FEEDBACK_ID, MAX_FILE_BYTES, MAX_FILE_NAME } from "./limits";
import { ownIssuerOfServer } from "./own-issuer";
import { attempt, findRefusalTag } from "./refusals";
import { FeedbackRetraction, RETRACTION_NOT_OFFERED, statusOfRetraction } from "./retraction";
import type { WorkerAccessInput, WorkerFunctionReference } from "./settings";
import { sha256 } from "./sha256";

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

/**
 * Extracts an explicitly supplied synced-session token from either `X-Jive-Session-Token` (preferred; any presence of
 * this header forces session auth with zero JWT fallback) or `Authorization: Bearer jive_org_...`.
 */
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
 * reads one, `POST /worker/feedback` adds a feedback item, and `POST /worker/feedback/retract` retracts one.
 *
 * Accepts either:
 * - `X-Jive-Session-Token: jive_org_...` or `Authorization: Bearer jive_org_...` (a derived per-organization session
 *   token authenticated via `maybeAuthorizeSession`, failing closed with no JWT fallback when present), OR
 * - `Authorization: Bearer <jwt>` verified by Convex `auth.config.ts` and `workerOf` when no session token is supplied.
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
    readonly maybeSessionToken: Option.Option<string>;
  }

  const findWorker = async (ctx: WorkerSessionCtx, request: Request, purpose: WorkerPurpose): Promise<Option.Option<AuthenticatedWorker>> => {
    const maybeSessionToken = findSessionToken(request);
    if (Option.isSome(maybeSessionToken)) {
      const resolved = await attempt(() =>
        findSessionWorker(ctx, {
          organization,
          purpose,
          sessionToken: maybeSessionToken.value,
          maybeAuthorizeSession,
          maybeWorkerWorkflows,
        }),
      );
      return Option.map(Option.flatten(Result.getSuccess(resolved)), (worker) => ({ worker, maybeSessionToken }));
    }
    const maybeJwt = Result.getSuccess(
      await attempt(async () => workerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization, purpose, maybeOwnIssuer: ownIssuerOfServer() })),
    );
    return Option.map(maybeJwt, (worker) => ({ worker, maybeSessionToken: Option.none() }));
  };

  /** The authenticated intake worker when its credential may act on the feedback workflow: what both feedback routes require. */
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
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
      const run = textOfQuery(request, "run");
      const name = textOfQuery(request, "name");
      if (run === "" || name === "" || name.length > MAX_FILE_NAME) return refuse(400, "a file needs a run and a name");
      if (Result.isFailure(await attempt(() => ctx.runQuery(references.runAllowed, { run, ...sessionArgs })))) return refuseWorker();
      const maybeBody = await findBody(request, MAX_FILE_BYTES);
      if (Option.isNone(maybeBody)) return refuse(413, "the file is too large");
      const ref = await ctx.storage.store(new Blob([maybeBody.value]));
      const recorded = await attempt(() => ctx.runMutation(references.recordFile, { run, ref, name, size: maybeBody.value.byteLength, ...sessionArgs }));
      if (Result.isSuccess(recorded)) return answer(200, { name, ref });
      await ctx.runMutation(references.forgetFile, { ref });
      return refuseWorker();
    }),
    readFile: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findWorker(ctx, request, "work");
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
      const run = textOfQuery(request, "run");
      const ref = textOfQuery(request, "ref");
      if (run === "" || ref === "") return refuse(400, "a file read needs a run and a file");
      const allowed = await attempt(() => ctx.runQuery(references.fileAllowed, { run, ref, ...sessionArgs }));
      if (Result.isFailure(allowed) || Option.isNone(Option.fromNullOr(allowed.success))) return refuseWorker();
      return Option.match(Option.fromNullOr(await ctx.storage.get(ref)), {
        onNone: () => refuse(404, "no such file"),
        onSome: (file) => new Response(file, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }),
      });
    }),
    addFeedback: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findFeedbackWorker(ctx, request);
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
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
            ...sessionArgs,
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
     * answers 404 with a refusal and no outcome.
     */
    retractFeedback: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findFeedbackWorker(ctx, request);
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
      const maybeBody = await findBody(request, MAX_FEEDBACK_ID * 4);
      if (Option.isNone(maybeBody)) return refuse(413, "the request is too large");
      const maybeItem = Schema.decodeUnknownOption(RetractedItem)(new TextDecoder().decode(maybeBody.value));
      if (Option.isNone(maybeItem)) return refuse(400, "not a feedback item's id");
      const { item } = maybeItem.value;
      const retracted = await attempt(() => ctx.runMutation(references.retractFeedback, { item, ...sessionArgs }));
      if (Result.isFailure(retracted)) {
        if (Option.contains(findRefusalTag(retracted.failure), RETRACTION_NOT_OFFERED.tag)) return refuse(404, RETRACTION_NOT_OFFERED.message);
        return refuseWorker();
      }
      const done = Schema.decodeUnknownSync(FeedbackRetraction)(retracted.success);
      return answer(statusOfRetraction(done), done);
    }),
  };
};
