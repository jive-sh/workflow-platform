import { authorizeWorkerFor, testCredential } from "../sessions";
import { defineSchema, httpRouter, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Predicate } from "effect";
import {
  WORKER_ACCESS_DEFAULTS,
  computeLauncherTables,
  workerFunctions,
  workerHttp,
  workerTables,
  type WorkerAccessInput,
  type WorkflowReferences,
} from "../../src";
import { jsonNull } from "../nulls";
import type { TranscriptFileModel } from "../../src/workflows/transcripts";
import { workflowReferences } from "./workflow-references";

/**
 * An organization's server as its workers reach it: the worker functions and routes over their own tables, and workflow
 * functions that are made here, which answer what a test says and record what they are asked.
 */
const ORGANIZATION = "acme";
export const NULL = jsonNull;
const OWN_ISSUER = "https://acme.convex.site";

export const machine = {
  issuer: "https://api.jive.sh",
  subject: "account-1",
  organization: ORGANIZATION,
  purpose: "work",
  device: "d1",
  deviceName: "laptop",
  workflows: ["review", "tally"],
};
export const intake = { ...machine, purpose: "intake" };
/** The same machine by a token the organization's own server signed. */
export const managed = { ...machine, issuer: OWN_ISSUER, workerKind: "managed" };
/** A machine the launcher started, for one workflow. */
export const compute = {
  ...machine,
  issuer: OWN_ISSUER,
  subject: "compute:pool/w1",
  device: "compute:pool/w1",
  deviceName: "compute worker pool/w1",
  workflows: ["review"],
};
export const launchOf = (more: object) => ({
  worker: "pool/w1",
  workflow: "review",
  holder: "workflow:review",
  connection: "c1",
  resource: "machines",
  step: "write",
  state: "running" as const,
  startedAt: 0,
  deadline: Date.now() + 600_000,
  ...more,
});

/** A run each worker took, and one of another machine. */
export const run = (more: object = {}) => ({ run: "r1", device: "d1", workflow: "review", step: "write", task: "t1", takenAt: 0, ...more });
const reading = (id: string, ...read: ReadonlyArray<string>) => ({ id, access: { services: [], tasks: { read: [...read], write: [] } } });

type Settings = Omit<WorkerAccessInput, "organization" | "module" | "workflows">;
export interface Server {
  readonly settings: Settings;
  /** Whether the organization lets its workers call its resources. */
  readonly callsResources: boolean;
  /** What the internal `take` answers. */
  readonly taken: unknown;
  /** What the internal `complete` and `heartbeat` answer: null, or the end state the run's task was withdrawn to. */
  readonly runAnswer: unknown;
  /** What each workflow registered. */
  readonly registered: unknown;
  readonly workerRuns: ReadonlyArray<object>;
  readonly feedbackItems: ReadonlyArray<object>;
  readonly computeLaunches: ReadonlyArray<object>;
}
export const TAKEN = {
  run: "new",
  workflow: "review",
  step: "write",
  task: { id: "t9", fields: { name: "one" }, files: [], notes: [] },
  resources: { code: { instance: "acme/app" } },
};
export const SERVER: Server = {
  settings: {
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor("review")),
    maybeWorkerWorkflows: Option.some({ work: machine.workflows, intake: intake.workflows }),
    maybeWorkerScopedPool: Option.some("pool"),
    requirePackageVersionFor: [],
    maybeFeedback: Option.some({
      workflow: "review",
      textFile: "item.md",
      earlierTriesFile: "earlier-tries.md",
      fieldsOf: (fields) => fields,
      maybeRetraction: Option.none(),
    }),
  },
  callsResources: true,
  taken: TAKEN,
  runAnswer: NULL,
  registered: {
    package: { name: "review-workflow", version: "1.0.0" },
    graph: { steps: [reading("write"), reading("check", "tally", "secret"), { id: "plain" }] },
  },
  workerRuns: [run(), run({ run: "other", device: "d2" })],
  feedbackItems: [],
  computeLaunches: [],
};

export interface Call {
  readonly name: string;
  readonly args: unknown;
}

/** How many times the worker functions looked up the organization's record of a stored file. */
interface FileReads {
  count: number;
}
/** A function's context whose `db` counts each query of `workerFiles` in `reads`; an action's, which has none, as it is. */
const countingFileReads = (ctx: unknown, reads: FileReads): unknown => {
  if (!Predicate.hasProperty(ctx, "db") || !Predicate.isObject(ctx.db)) return ctx;
  const db = new Proxy(ctx.db, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: ReadonlyArray<unknown>) => {
        if (property === "query" && args[0] === "workerFiles") reads.count++;
        return Reflect.apply(value, target, args);
      };
    },
  });
  return { ...ctx, db };
};
/** The worker functions with each one's reads of `workerFiles` counted. */
const counted = (functions: Readonly<Record<string, object>>, reads: FileReads): Record<string, object> =>
  Object.fromEntries(
    Object.entries(functions).map(([name, registered]): readonly [string, object] => {
      const handler: unknown = Reflect.get(registered, "_handler");
      if (typeof handler !== "function") return [name, registered];
      const countedHandler = (ctx: unknown, args: unknown): unknown => Reflect.apply(handler, registered, [countingFileReads(ctx, reads), args]);
      return [name, { ...registered, _handler: countedHandler }];
    }),
  );

export const start = async (server: Server, references: WorkflowReferences = workflowReferences) => {
  const calls: Array<Call> = [];
  const answering = (name: string, answer: unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
    calls.push({ name, args });
    return answer;
  };
  const access: WorkerAccessInput = {
    ...server.settings,
    organization: ORGANIZATION,
    module: "workers",
    workflows: { ...references, maybeCallResource: Option.filter(references.maybeCallResource, () => server.callsResources) },
  };
  const functions = workerFunctions(access);
  const fileReads: FileReads = { count: 0 };
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/files", method: "POST", handler: routes.storeFile });
  router.route({ path: "/worker/files", method: "GET", handler: routes.readFile });
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/http.ts": () => Promise.resolve({ default: router }),
    "./convex/workers.ts": () => Promise.resolve(counted(functions, fileReads)),
    "./convex/workflows.ts": () =>
      Promise.resolve({
        take: internalMutationGeneric(answering("take", server.taken)),
        complete: internalMutationGeneric(answering("complete", server.runAnswer)),
        fail: internalMutationGeneric(answering("fail", NULL)),
        heartbeat: internalMutationGeneric(answering("heartbeat", server.runAnswer)),
        createTask: internalMutationGeneric(answering("createTask", "made")),
        findTasks: internalQueryGeneric(answering("findTasks", [{ id: "found" }])),
        claimKey: internalMutationGeneric(answering("claimKey", { kind: "held" })),
        waiting: internalQueryGeneric(answering("waiting", [{ workflow: "review", step: "write", heads: ["f1"] }])),
        reportModels: internalMutationGeneric(answering("reportModels", NULL)),
        budgets: internalQueryGeneric(
          answering("budgets", [
            { workflow: "review", budgets: { agents: 1, cpu: 1 } },
            { workflow: "secret", budgets: { agents: 9, cpu: 9 } },
            { workflow: "tally", budgets: NULL },
          ]),
        ),
        workflow: internalQueryGeneric(answering("workflow", server.registered)),
        callResource: internalActionGeneric(answering("callResource", { status: "found" })),
      }),
  });
  await app.run(async ({ db }) => {
    for (const row of server.workerRuns) await db.insert("workerRuns", { ...run(), ...row });
    for (const row of server.feedbackItems)
      await db.insert("feedbackItems", { device: "d1", item: "one", contentHash: "", task: "t0", addedAt: Date.now(), ...row });
    for (const row of server.computeLaunches) await db.insert("computeLaunches", { ...launchOf({}), ...row });
  });

  /** The functions and routes as one caller reaches them: with their token, or with none. */
  const as = (maybeIdentity: Option.Option<object>) => {
    const { sessionToken } = testCredential(maybeIdentity);
    return {
      call: (name: string, args: object): Promise<unknown> => {
        if (name === "resourceCall") return app.action(makeFunctionReference<"action">("workers:resourceCall"), { ...args, sessionToken });
        return ["findTasks", "budgets", "waiting"].includes(name)
          ? app.query(makeFunctionReference<"query">(`workers:${name}`), { ...args, sessionToken })
          : app.mutation(makeFunctionReference<"mutation">(`workers:${name}`), { ...args, sessionToken });
      },
      fetch: (path: string, init: RequestInit): Promise<Response> =>
        app.fetch(path, { ...init, headers: { ...Option.getOrElse(Option.fromUndefinedOr(init.headers), () => ({})), "x-jive-session-token": sessionToken } }),
    };
  };
  /** The rows of one table, without what Convex adds and when they were written. */
  const rowsOf = async (table: "workerRuns" | "workerFiles" | "feedbackItems"): Promise<ReadonlyArray<object>> =>
    (await app.run(({ db }) => db.query(table).withIndex("by_creation_time").take(256))).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => !["_id", "_creationTime", "takenAt", "writtenAt", "addedAt"].includes(name))),
    );
  const storedFiles = async (): Promise<number> => (await app.run(({ db }) => db.system.query("_storage").withIndex("by_creation_time").take(256))).length;
  /** Keeps a file of a task, as `POST /worker/files` does, and answers its name in storage: of a run, or of none as 8.6.0 kept it. */
  const keepFile = (file: Pick<TranscriptFileModel["workerFiles"]["document"], "workflow" | "task" | "run">): Promise<string> =>
    app.run(async ({ db, storage }) => {
      const ref = await storage.store(new Blob(["the draft"]));
      await db.insert("workerFiles", { ref, name: "draft.json", size: 9, device: "d9", writtenAt: 0, ...file });
      return ref;
    });
  /** What the internal function of that name was last asked. */
  const findAsked = (name: string) =>
    Option.map(
      Arr.findLast(calls, (one) => one.name === name),
      ({ args }) => args,
    );
  /** How many times the worker functions have looked up the record of a stored file so far. */
  const fileReadsSoFar = (): number => fileReads.count;
  return { app, functions, calls, findAsked, rowsOf, storedFiles, keepFile, fileReadsSoFar, as, machine: as(Option.some(machine)) };
};
