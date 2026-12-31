/**
 * Issue 46: a resource call the organization refuses reaches the step as `ResourceCallRefused`, with the refusal's tag and
 * message, so the step can tell a refusal that will repeat from an organization it can't reach. A call that got no answer,
 * and every failure of a connector or of the server itself, still reaches it as `ResourceCallFailed`.
 */
import { afterEach, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Effect, Option, pipe, Predicate, Result, Schema } from "effect";
import { FileStore, FileStoreError, type IFileStore } from "../../src/definition/file-store";
import { Resources } from "../../src/definition/resources";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { MAX_FIELDS_BYTES, refuseOver } from "../../src/worker-access/limits";
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS, WorkflowPlatformClient } from "../../worker/platform-client";
import { workOnce, WORKER_DEFAULTS } from "../../worker/worker";
import { answerFetch } from "../fetch";
import { QuietOrganization, takenFrom } from "./fakes";

const URL_OF_FUNCTIONS = "https://organization.example";
const mutation = (name: string) => makeFunctionReference<"mutation">(`workers:${name}`);

/** The arguments the worker sent with its resource call, as the organization's `resourceCall` reads them. */
const Sent = Schema.fromJsonString(Schema.Struct({ args: Schema.Tuple([Schema.Struct({ args: Schema.Unknown })]) }));
/** How Convex answers a function that returned `value`. */
const answered = (value: unknown) => Response.json({ status: "success", value, logLines: [] });
/** How Convex answers a function that threw `error`: a `ConvexError`'s data goes with it, and any other error's only as words. */
const threw = (error: unknown) =>
  Response.json(
    { status: "error", errorMessage: String(error), ...(error instanceof ConvexError ? { errorData: error.data } : {}), logLines: [] },
    { status: 560 },
  );
/** The organization's `resourceCall`: its own size check (`refuseOver`), and then what a row says the rest of it does. */
const resourceCall = (rest: () => Response) => (sent: unknown) => {
  try {
    refuseOver("the call's arguments", sent, MAX_FIELDS_BYTES);
  } catch (error) {
    return threw(error);
  }
  return rest();
};

const bound = (connection: string, instance: string) => ({ connection, provider: "git-host", type: "repository", instance });
const calling = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "calling",
  task: TaskSchema.make({ fields: Schema.Struct({ resource: Schema.String, size: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  resources: {
    source: { provider: "git-host", type: "repository", permissions: ["read"] },
    local: { provider: "git-host", type: "repository", permissions: ["read"] },
  },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    call: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, services: [Resources], resources: ["source", "local"] },
      run: function* ({ fields }) {
        const resources = yield* Resources;
        const args = { text: "x".repeat(fields.size) };
        const result = yield* Effect.result(Effect.gen(() => resources.call({ resource: fields.resource, module: "repositories", function: "get", args })));
        seen.push(
          Result.isSuccess(result)
            ? { answered: result.success }
            : { _tag: result.failure._tag, ...(Predicate.hasProperty(result.failure, "refusal") ? { refusal: result.failure.refusal } : {}) },
        );
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "call" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "call", endState: "done" }, to: { end: "done" } },
  ],
});
const seen: Array<unknown> = [];

/** An organization that hands out one run of `call`, and whose resource calls go over HTTP to its Convex deployment. */
class Organization extends QuietOrganization {
  private readonly convex = new ConvexWorkflowPlatformClient(
    new ConvexHttpClient(URL_OF_FUNCTIONS, { logger: false }),
    {
      ...WORKER_FUNCTION_DEFAULTS,
      take: mutation("take"),
      complete: mutation("complete"),
      fail: mutation("fail"),
      heartbeat: mutation("heartbeat"),
      findTasks: makeFunctionReference<"query">("workers:findTasks"),
      maybeResourceCall: Option.some(makeFunctionReference<"action">("workers:resourceCall")),
    },
    { sessionToken: "jive_org_worker" },
  );
  constructor(private readonly fields: { readonly resource: string; readonly size: number }) {
    super();
  }
  override *takeNext() {
    return Option.some(
      takenFrom({
        run: "run-1",
        workflow: "calling",
        step: "call",
        task: { id: "task-1", fields: this.fields, files: [], notes: [] },
        resources: { source: bound("c1", "i1"), local: bound("worker", "i2") },
      }),
    );
  }
  override resourceCalls() {
    return this.convex.resourceCalls();
  }
}

const noFiles: IFileStore = {
  *write({ name }) {
    return yield* Effect.fail(new FileStoreError({ file: name, cause: "unused" }));
  },
  *read({ name }) {
    return yield* Effect.fail(new FileStoreError({ file: name, cause: "unused" }));
  },
};

/** One way a resource call can go: what the step asks, what the organization's deployment does with it, and what the step gets. */
interface Row {
  readonly name: string;
  readonly fields: { readonly resource: string; readonly size: number };
  /** What the deployment answers the call's own arguments with; what it throws, the worker's fetch fails with. */
  readonly organization: (sent: unknown) => Response;
  /** How many resource calls the worker sends: none for one it refuses itself. */
  readonly sends: number;
  readonly reaches: unknown;
}

const cases: ReadonlyArray<Row> = [
  {
    name: "arguments over the organization's cap",
    fields: { resource: "source", size: MAX_FIELDS_BYTES },
    organization: resourceCall(() => answered({ status: "found" })),
    sends: 1,
    reaches: { _tag: "ResourceCallRefused", refusal: { tag: "WorkerRequestTooLarge", message: "the call's arguments is too large" } },
  },
  {
    name: "a run the organization says isn't the worker's",
    fields: { resource: "source", size: 1 },
    organization: resourceCall(() => threw(new ConvexError({ tag: "RunNotYours", message: "that run isn't this device's" }))),
    sends: 1,
    reaches: { _tag: "ResourceCallRefused", refusal: { tag: "RunNotYours", message: "that run isn't this device's" } },
  },
  {
    name: "a resource outside the step's access",
    fields: { resource: "other", size: 1 },
    organization: resourceCall(() => answered({ status: "found" })),
    sends: 0,
    reaches: { _tag: "ResourceCallRefused", refusal: { tag: "OutsideStepAccess", message: "step call does not list the resource other in its access" } },
  },
  {
    name: "a resource bound to the worker's own connection",
    fields: { resource: "local", size: 1 },
    organization: resourceCall(() => answered({ status: "found" })),
    sends: 0,
    reaches: { _tag: "ResourceCallRefused", refusal: { tag: "OutsideStepAccess", message: "this resource has no remote connector grant" } },
  },
  {
    name: "an organization it can't reach",
    fields: { resource: "source", size: 1 },
    organization: (): Response => {
      throw new TypeError("fetch failed");
    },
    sends: 1,
    reaches: { _tag: "ResourceCallFailed" },
  },
  {
    name: "a deployment answering 503",
    fields: { resource: "source", size: 1 },
    organization: () => new Response("Service Unavailable", { status: 503 }),
    sends: 1,
    reaches: { _tag: "ResourceCallFailed" },
  },
  {
    name: "a deployment answering 429",
    fields: { resource: "source", size: 1 },
    organization: () => new Response("Too Many Requests", { status: 429 }),
    sends: 1,
    reaches: { _tag: "ResourceCallFailed" },
  },
  {
    name: "an unexpected error in the organization's server",
    fields: { resource: "source", size: 1 },
    organization: resourceCall(() => threw(new Error("[Request ID: 1] Server Error"))),
    sends: 1,
    reaches: { _tag: "ResourceCallFailed" },
  },
  {
    name: "a connector's own tagged error, such as its rate limit",
    fields: { resource: "source", size: 1 },
    organization: resourceCall(() => threw(new ConvexError({ tag: "RateLimited", message: "try again in a minute" }))),
    sends: 1,
    reaches: { _tag: "ResourceCallFailed" },
  },
  {
    name: "the server's answer that a call is outside the binding, which the step's provider client reads",
    fields: { resource: "source", size: 1 },
    organization: resourceCall(() => answered({ status: "refused", reason: "The requested operation is outside this resource binding." })),
    sends: 1,
    reaches: { answered: { status: "refused", reason: "The requested operation is outside this resource binding." } },
  },
];

let restore = () => {};
afterEach(() => {
  restore();
  seen.length = 0;
});

test.each(cases)("$name reaches the step as it should", async ({ fields, organization, sends, reaches }) => {
  const sent: Array<unknown> = [];
  const spy = answerFetch(async (request) => {
    const { args } = Schema.decodeSync(Sent)(await request.text());
    sent.push(args[0].args);
    return organization(args[0].args);
  });
  restore = () => spy.mockRestore();
  const result = await Effect.runPromise(
    pipe(
      Effect.gen(() => workOnce({ ...WORKER_DEFAULTS, worker: "w", workflows: [calling], leaseMs: 60_000 })),
      Effect.provideService(WorkflowPlatformClient, new Organization(fields)),
      Effect.provideService(FileStore, noFiles),
    ),
  );
  expect(result).toMatchObject({ outcome: "completed" });
  expect(sent).toHaveLength(sends);
  expect(seen).toEqual([reaches]);
});
