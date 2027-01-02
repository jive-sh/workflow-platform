import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Option, Predicate, Record, Schema } from "effect";
import { PLATFORM_VERSION, STATED_PLATFORM_VERSION_KEY } from "../../src/platform-version";
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS } from "../../worker";
import { answerFetch } from "../fetch";
import { type Entry } from "./backend";
import { jsonNull } from "../nulls";

/** What an organization's server answers to a call of one function; what it throws is the call's error. */
export type Answers = Readonly<Record<string, (args: unknown) => unknown>>;

const URL_OF_FUNCTIONS = "https://organization.example";
export const URL_OF_ROUTES = "https://organization-site.example";
export const TOKEN = "jive_org_worker";

const Call = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Tuple([Schema.Unknown]) }));
const Measured = Schema.Struct({ ownCpuSeconds: Schema.Number, peakMemoryMb: Schema.Number });

const FileRequest = Schema.Struct({
  run: Schema.String,
  name: Schema.OptionFromOptionalKey(Schema.String),
  ref: Schema.OptionFromOptionalKey(Schema.String),
});

/** What the transcript says for the platform version a worker states beside its workflows' versions (8.4.0), which each release changes. */
const STATED_VERSION = "the platform version the worker runs";

/** A value as it is in JSON, without what differs from run to run: a stack's lines, what the process used, and the platform's version. */
const pinned = (value: unknown): unknown => {
  if (typeof value === "string") {
    return value
      .split("\n")
      .filter((line) => !/^\s+at /.test(line))
      .join("\n");
  }
  if (Array.isArray(value)) return value.map(pinned);
  if (!Predicate.isObject(value)) return value;
  const measured = Option.isSome(Schema.decodeUnknownOption(Measured)(value));
  // The children's CPU is measured too, and stays pinned as being there: 8.0.0's organizations require the number.
  return Record.map(value, (item, key) => {
    if (key === STATED_PLATFORM_VERSION_KEY && item === PLATFORM_VERSION) return STATED_VERSION;
    return measured && (key === "ownCpuSeconds" || key === "peakMemoryMb" || (key === "childCpuSeconds" && typeof item === "number"))
      ? "a number"
      : pinned(item);
  });
};

/** The organization's server as a worker reaches it: every request it gets is written down, and answered from `answers`. */
export const organization = (answers: Answers) => {
  const entries: Array<Entry> = [];
  const note = (step: string, value: unknown) => {
    const json = JSON.stringify(Option.getOrElse(Option.fromNullishOr(value), () => jsonNull));
    entries.push({ step, value: pinned(Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(json)) });
  };
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const authorization = Option.getOrElse(Option.fromNullOr(request.headers.get("authorization")), () => "nobody");
    if (request.url.startsWith(URL_OF_ROUTES)) {
      const body = await request.text();
      note(`${request.method} ${url.pathname}${url.search} by ${authorization}`, body);
      const { name, run, ref } = Schema.decodeUnknownSync(FileRequest)(Object.fromEntries(url.searchParams));
      if (Option.isSome(ref)) return new Response("kept bytes");
      return Response.json({ name: Option.getOrElse(name, () => "nameless"), ref: `kept/${run}` });
    }
    const { path, args } = Schema.decodeSync(Call)(await request.text());
    note(`${url.pathname} ${path} by ${authorization}`, args[0]);
    const maybeAnswer = Record.get(answers, path.slice(path.indexOf(":") + 1));
    const reply = Option.match(maybeAnswer, {
      onNone: () => ({ status: "error", errorMessage: `there is no function ${path}`, logLines: [] }),
      onSome: (said) => {
        try {
          return { status: "success", value: Option.getOrElse(Option.fromNullishOr(said(args[0])), () => jsonNull), logLines: [] };
        } catch (error) {
          return { status: "error", errorMessage: String(error), logLines: [] };
        }
      },
    });
    return Response.json(reply);
  };
  const standIn = answerFetch(answer);
  return { entries, note, close: standIn.end };
};
export type Organization = ReturnType<typeof organization>;

/** The functions a worker calls, by the names an organization exports them under. */
const mutation = (name: string) => makeFunctionReference<"mutation">(`workers:${name}`);
const query = (name: string) => makeFunctionReference<"query">(`workers:${name}`);
export const FUNCTIONS = {
  take: mutation("take"),
  complete: mutation("complete"),
  fail: mutation("fail"),
  heartbeat: mutation("heartbeat"),
  findTasks: query("findTasks"),
};

export const convex = () => {
  const client = new ConvexHttpClient(URL_OF_FUNCTIONS, { logger: false });
  return client;
};
/** The client a worker makes of an organization that has every function, and of one that has only those every version had. */
export const wholeClient = () =>
  new ConvexWorkflowPlatformClient(
    convex(),
    {
      ...FUNCTIONS,
      maybeBudgets: Option.some(query("budgets")),
      maybeComments: Option.some({ get: query("commentGet"), react: mutation("commentReact"), reply: mutation("commentReply"), edit: mutation("commentEdit") }),
      maybeResourceCall: Option.some(makeFunctionReference<"action">("workers:resourceCall")),
      maybeClaimKey: Option.some(mutation("claimKey")),
    },
    { sessionToken: TOKEN },
  );
export const bareClient = () => new ConvexWorkflowPlatformClient(convex(), { ...WORKER_FUNCTION_DEFAULTS, ...FUNCTIONS }, { sessionToken: TOKEN });
