import { describe, expect, test } from "bun:test";
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  httpRouter,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Schema } from "effect";
import platformSchema from "../../component/schema";
import {
  ORG_SESSION_TOKEN_HEADER,
  ORG_SESSION_TOKEN_PREFIX,
  TaskSchema,
  WORKER_ACCESS_DEFAULTS,
  WORKER_ISSUER,
  WORKER_REFUSED,
  WORKFLOW_COMMENTS_DEFAULTS,
  WORKFLOW_FUNCTIONS_DEFAULTS,
  WORKFLOW_VIEW_DEFAULTS,
  Workflow,
  WorkflowComments,
  allowsWorkflow,
  commentTables,
  computeFunctions,
  computeLauncherTables,
  findSessionWorker,
  proposalFunctions,
  proposalTables,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerHttp,
  workerOf,
  workerTables,
  workflowAdmissionTables,
  workflowCommentFunctions,
  workflowFunctions,
  workflowViewFunctions,
  type AuthorizeWorkerSession,
  type AuthorizeWorkflowAccount,
  type AuthorizeWorkflowPerson,
  type Worker,
  type WorkerAccessInput,
  type WorkerPurpose,
  type WorkerSessionCtx,
  type WorkflowConnectorInventory,
} from "../../src";
import { modules } from "../component/modules";
import { workflowOf } from "../components";
import { jsonNull } from "../nulls";
import { SERVER, TAKEN, compute, intake, launchOf, machine, managed, run, signAsServer, type Server } from "./worker-server";
import { workflowReferences } from "./workflow-references";

signAsServer();

const ORGANIZATION = "acme";
const NULL = jsonNull;
const WORKER_REFUSAL = { data: { tag: "WorkerRefused", message: WORKER_REFUSED } };
const HTTP_REFUSED = { status: 403, body: { refused: true, reason: WORKER_REFUSED } };

const TestSessionSchema = Schema.Struct({
  organization: Schema.String,
  accountId: Schema.String,
  deviceId: Schema.OptionFromOptionalKey(Schema.String),
  deviceName: Schema.OptionFromOptionalKey(Schema.String),
  purposes: Schema.Array(Schema.Literals(["work", "intake"])),
  revoked: Schema.Boolean,
});
type TestSessionSpec = typeof TestSessionSchema.Type;
const encodeTestSession = Schema.encodeSync(Schema.fromJsonString(TestSessionSchema));
const decodeTestSession = Schema.decodeUnknownOption(Schema.fromJsonString(TestSessionSchema));

const encodeWorkerSession = (spec: TestSessionSpec): string =>
  `${ORG_SESSION_TOKEN_PREFIX}${Buffer.from(encodeTestSession(spec), "utf8").toString("base64url")}`;

const decodeWorkerSession = (token: string): Option.Option<TestSessionSpec> => {
  if (!token.startsWith(ORG_SESSION_TOKEN_PREFIX)) return Option.none();
  try {
    const raw = Buffer.from(token.slice(ORG_SESSION_TOKEN_PREFIX.length), "base64url").toString("utf8");
    return decodeTestSession(raw);
  } catch {
    return Option.none();
  }
};

const authorizeTestSession: AuthorizeWorkerSession = async (_ctx, { organization, purpose, sessionToken }) => {
  const maybeSpec = decodeWorkerSession(sessionToken);
  if (Option.isNone(maybeSpec)) return { status: "refused", reason: "unknown session" };
  const spec = maybeSpec.value;
  if (spec.revoked || spec.organization !== organization || !spec.purposes.includes(purpose)) {
    return { status: "refused", reason: "session revoked or unauthorized" };
  }
  return {
    status: "allowed",
    session: {
      accountId: spec.accountId,
      maybeDeviceId: spec.deviceId,
      maybeDeviceName: spec.deviceName,
    },
  };
};

const validWorkToken = encodeWorkerSession({
  organization: ORGANIZATION,
  accountId: "account-1",
  deviceId: Option.some("d1"),
  deviceName: Option.some("laptop"),
  purposes: ["work"],
  revoked: false,
});

const validIntakeToken = encodeWorkerSession({
  organization: ORGANIZATION,
  accountId: "account-1",
  deviceId: Option.some("d1"),
  deviceName: Option.some("laptop"),
  purposes: ["intake"],
  revoked: false,
});

const revokedWorkToken = encodeWorkerSession({
  organization: ORGANIZATION,
  accountId: "account-1",
  deviceId: Option.some("d1"),
  deviceName: Option.some("laptop"),
  purposes: ["work"],
  revoked: true,
});

const revokedIntakeToken = encodeWorkerSession({
  organization: ORGANIZATION,
  accountId: "account-1",
  deviceId: Option.some("d1"),
  deviceName: Option.some("laptop"),
  purposes: ["intake"],
  revoked: true,
});

const wrongOrgWorkToken = encodeWorkerSession({
  organization: "other-org",
  accountId: "account-1",
  deviceId: Option.some("d1"),
  deviceName: Option.some("laptop"),
  purposes: ["work"],
  revoked: false,
});

const readJson = async (response: Response) => ({ status: response.status, body: await response.json() });

interface DualServerOptions {
  readonly server: Server;
  readonly maybeAuthorizeSession: Option.Option<AuthorizeWorkerSession>;
  readonly maybeWorkerWorkflows: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
  readonly withRetraction: boolean;
}

const DEFAULT_DUAL_OPTIONS: DualServerOptions = {
  server: SERVER,
  maybeAuthorizeSession: Option.some(authorizeTestSession),
  maybeWorkerWorkflows: Option.some({ work: ["review", "tally"], intake: ["review", "tally"] }),
  withRetraction: false,
};

const startDualWorkerServer = async (options: DualServerOptions = DEFAULT_DUAL_OPTIONS) => {
  const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
  const record = (name: string, answer: unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
    calls.push({ name, args });
    return answer;
  };
  const baseFeedback = Option.getOrThrow(options.server.settings.maybeFeedback);
  const maybeFeedback = options.withRetraction
    ? Option.some({
        ...baseFeedback,
        maybeRetraction: Option.some({ endState: "withdrawn", keepWhenEndedAs: ["done"], changesThatStay: {} }),
      })
    : options.server.settings.maybeFeedback;
  const server: Server = {
    ...options.server,
    settings: {
      ...options.server.settings,
      maybeFeedback,
      maybeAuthorizeSession: options.maybeAuthorizeSession,
      maybeWorkerWorkflows: options.maybeWorkerWorkflows,
    },
  };
  const access: WorkerAccessInput = {
    ...server.settings,
    organization: ORGANIZATION,
    module: "workers",
    workflows: {
      ...workflowReferences,
      maybeCallResource: Option.filter(workflowReferences.maybeCallResource, () => server.callsResources),
      maybeWithdrawTask: options.withRetraction ? Option.some(makeFunctionReference<"mutation">("workflows:withdrawTask")) : Option.none(),
    },
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/files", method: "POST", handler: routes.storeFile });
  router.route({ path: "/worker/files", method: "GET", handler: routes.readFile });
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  router.route({ path: "/worker/feedback/retract", method: "POST", handler: routes.retractFeedback });

  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/http.ts": () => Promise.resolve({ default: router }),
    "./convex/workers.ts": () => Promise.resolve(functions),
    "./convex/workflows.ts": () =>
      Promise.resolve({
        take: internalMutationGeneric(record("take", server.taken)),
        complete: internalMutationGeneric(record("complete", NULL)),
        fail: internalMutationGeneric(record("fail", NULL)),
        heartbeat: internalMutationGeneric(record("heartbeat", NULL)),
        createTask: internalMutationGeneric(record("createTask", "made")),
        withdrawTask: internalMutationGeneric(record("withdrawTask", { outcome: "withdrawn" })),
        findTasks: internalQueryGeneric(record("findTasks", [{ id: "found" }])),
        budgets: internalQueryGeneric(
          record("budgets", [
            { workflow: "review", budgets: { agents: 1, cpu: 1 } },
            { workflow: "secret", budgets: { agents: 9, cpu: 9 } },
            { workflow: "tally", budgets: NULL },
          ]),
        ),
        workflow: internalQueryGeneric(record("workflow", server.registered)),
        task: internalQueryGeneric(record("task", { fields: {}, places: [{ place: "line:in" }], stepRuns: [] })),
        callResource: internalActionGeneric(record("callResource", { status: "found" })),
      }),
  });

  await app.run(async ({ db }) => {
    for (const row of server.workerRuns) await db.insert("workerRuns", { ...run(), ...row });
    for (const row of server.feedbackItems)
      await db.insert("feedbackItems", { device: "d1", item: "one", contentHash: "", task: "t0", addedAt: Date.now(), ...row });
    for (const row of server.computeLaunches) await db.insert("computeLaunches", { ...launchOf({}), ...row });
  });

  const keepFile = (file: { readonly workflow: string; readonly task: string }): Promise<string> =>
    app.run(async ({ db, storage }) => {
      const ref = await storage.store(new Blob(["the draft"]));
      await db.insert("workerFiles", { ref, name: "draft.json", size: 9, device: "d9", writtenAt: 0, ...file });
      return ref;
    });

  const invoke = (caller: ReturnType<typeof app.withIdentity> | typeof app, name: string, args: object) => {
    if (name === "resourceCall") return caller.action(makeFunctionReference<"action">("workers:resourceCall"), { ...args });
    return name === "findTasks" || name === "budgets"
      ? caller.query(makeFunctionReference<"query">(`workers:${name}`), { ...args })
      : caller.mutation(makeFunctionReference<"mutation">(`workers:${name}`), { ...args });
  };

  return { app, calls, keepFile, invoke };
};

describe("Phase 1 dual-accept primitives", () => {
  const fakeCtx: WorkerSessionCtx = {
    auth: {
      getUserIdentity: async () => {
        throw new Error("unexpected getUserIdentity");
      },
    },
    runQuery: async () => {
      throw new Error("unexpected runQuery");
    },
  };

  test("defaults fail closed for synced-session auth", () => {
    expect(Option.isNone(WORKER_ACCESS_DEFAULTS.maybeAuthorizeSession)).toBe(true);
    expect(Option.isNone(WORKER_ACCESS_DEFAULTS.maybeWorkerWorkflows)).toBe(true);
    expect(Option.isNone(WORKFLOW_COMMENTS_DEFAULTS.maybeAuthorizeWorkerSession)).toBe(true);
    expect(Option.isNone(WORKFLOW_COMMENTS_DEFAULTS.maybeWorkerWorkflows)).toBe(true);
  });

  test("allowsWorkflow honors wildcard only for synced-session workers, never JWT workers", () => {
    const sessionWildcard: Worker = {
      issuedBy: "session",
      device: "d1",
      deviceName: "laptop",
      workflows: ["*"],
      maybeAccount: Option.some("account-1"),
    };
    const jiveWildcard: Worker = { issuedBy: "jive", device: "d1", deviceName: "laptop", workflows: ["*"] };
    const orgWildcard: Worker = { issuedBy: "organization", device: "compute:pool/w1", deviceName: "c1", workflows: ["*"] };
    expect(allowsWorkflow(sessionWildcard, "anything")).toBe(true);
    expect(allowsWorkflow(jiveWildcard, "anything")).toBe(false);
    expect(allowsWorkflow(orgWildcard, "anything")).toBe(false);
    expect(() =>
      workerOf(Option.some({ ...machine, workflows: ["*"] }), { organization: ORGANIZATION, purpose: "work", maybeOwnIssuer: Option.none() }),
    ).toThrow(WORKER_REFUSED);
  });

  test("findSessionWorker validates prefix, fail-closed default, account, device namespace, and workflows", async () => {
    expect(
      await findSessionWorker(fakeCtx, {
        organization: ORGANIZATION,
        purpose: "work",
        sessionToken: validWorkToken,
        maybeAuthorizeSession: Option.none(),
        maybeWorkerWorkflows: Option.none(),
      }),
    ).toEqual(Option.none());

    for (const badToken of ["", "   ", "raw_session_token", ORG_SESSION_TOKEN_PREFIX, revokedWorkToken, wrongOrgWorkToken]) {
      expect(
        await findSessionWorker(fakeCtx, {
          organization: ORGANIZATION,
          purpose: "work",
          sessionToken: badToken,
          maybeAuthorizeSession: Option.some(authorizeTestSession),
          maybeWorkerWorkflows: Option.none(),
        }),
      ).toEqual(Option.none());
    }

    const computeSpoofToken = encodeWorkerSession({
      organization: ORGANIZATION,
      accountId: "account-1",
      deviceId: Option.some("compute:pool/w1"),
      deviceName: Option.none(),
      purposes: ["work"],
      revoked: false,
    });
    expect(
      await findSessionWorker(fakeCtx, {
        organization: ORGANIZATION,
        purpose: "work",
        sessionToken: computeSpoofToken,
        maybeAuthorizeSession: Option.some(authorizeTestSession),
        maybeWorkerWorkflows: Option.none(),
      }),
    ).toEqual(Option.none());

    const noDeviceToken = encodeWorkerSession({
      organization: ORGANIZATION,
      accountId: "account-42",
      deviceId: Option.none(),
      deviceName: Option.none(),
      purposes: ["work"],
      revoked: false,
    });
    expect(
      await findSessionWorker(fakeCtx, {
        organization: ORGANIZATION,
        purpose: "work",
        sessionToken: noDeviceToken,
        maybeAuthorizeSession: Option.some(authorizeTestSession),
        maybeWorkerWorkflows: Option.none(),
      }),
    ).toEqual(
      Option.some({
        issuedBy: "session",
        device: "account:account-42",
        deviceName: "account:account-42",
        workflows: ["*"],
        maybeAccount: Option.some("account-42"),
      }),
    );

    expect(
      await findSessionWorker(fakeCtx, {
        organization: ORGANIZATION,
        purpose: "work",
        sessionToken: validWorkToken,
        maybeAuthorizeSession: Option.some(authorizeTestSession),
        maybeWorkerWorkflows: Option.some({ work: [], intake: ["review"] }),
      }),
    ).toEqual(Option.none());
  });
});

describe("Phase 1 dual-accept workerFunctions", () => {
  const WORKER_CALLS: ReadonlyArray<{ readonly name: string; readonly args: Readonly<Record<string, unknown>> }> = [
    { name: "take", args: { steps: [{ workflow: "review", step: "write" }], leaseMs: 60_000 } },
    { name: "complete", args: { workflow: "review", run: "r1", endState: "done" } },
    { name: "fail", args: { workflow: "review", run: "r1", error: "boom" } },
    { name: "heartbeat", args: { workflow: "review", run: "r1", leaseMs: 60_000 } },
    { name: "findTasks", args: { workflow: "review", run: "r1", in: "tally", limit: 1 } },
    { name: "budgets", args: {} },
    { name: "resourceCall", args: { run: "r1", resource: "code", module: "repositories", function: "get" } },
  ];

  test("(a) synced-session auth succeeds for all workerFunctions when sessionToken is supplied", async () => {
    for (const { name, args } of WORKER_CALLS) {
      const { app, calls, invoke } = await startDualWorkerServer();
      await invoke(app, name, { ...args, sessionToken: validWorkToken });
      expect(calls.map((c) => c.name)).toEqual([name === "resourceCall" ? "callResource" : name]);
    }
  });

  test("(a) synced-session take reports per-account model offers without reading ctx.auth", async () => {
    const { app, calls, invoke } = await startDualWorkerServer({
      ...DEFAULT_DUAL_OPTIONS,
      server: {
        ...SERVER,
        workerRuns: [],
        settings: {
          ...SERVER.settings,
          workerModelResources: { review: ["claude"] },
        },
      },
    });
    const offer = { workflow: "review", resource: "claude", model: "claude-sonnet", connector: "Anthropic", available: true };
    const taken = await invoke(app, "take", {
      sessionToken: validWorkToken,
      steps: [{ workflow: "review", step: "write" }],
      leaseMs: 60_000,
      modelGroups: true,
      packageVersions: { review: "1.0.0" },
      modelOffers: [offer],
    });
    expect(taken).toEqual(TAKEN);
    const maybeTakeCall = Arr.findFirst(calls, (c) => c.name === "take");
    expect(Option.map(maybeTakeCall, ({ args }) => args)).toEqual(
      Option.some({
        worker: "d1",
        steps: [{ workflow: "review", step: "write" }],
        leaseMs: 60_000,
        modelGroups: true,
        managed: true,
        modelReports: [
          {
            workflow: "review",
            version: "1.0.0",
            account: "account-1",
            device: "d1",
            offers: [offer],
          },
        ],
      }),
    );
  });

  test("(a) wildcard maybeWorkerWorkflows (Option.none) lets authorized session worker see all workflows", async () => {
    const { app, invoke } = await startDualWorkerServer({ ...DEFAULT_DUAL_OPTIONS, maybeWorkerWorkflows: Option.none() });
    const budgets = await invoke(app, "budgets", { sessionToken: validWorkToken });
    expect(budgets).toEqual([
      { workflow: "review", budgets: { agents: 1, cpu: 1 } },
      { workflow: "secret", budgets: { agents: 9, cpu: 9 } },
      { workflow: "tally", budgets: NULL },
    ]);
  });

  test("(b) fail-closed default rejects sessionToken when maybeAuthorizeSession is not wired, even with valid JWT on ctx.auth", async () => {
    const { app, calls, invoke } = await startDualWorkerServer({
      ...DEFAULT_DUAL_OPTIONS,
      server: { ...SERVER, computeLaunches: [launchOf({})] },
      maybeAuthorizeSession: Option.none(),
    });
    for (const { name, args } of WORKER_CALLS) {
      await expect(invoke(app, name, { ...args, sessionToken: validWorkToken })).rejects.toMatchObject(WORKER_REFUSAL);
      await expect(invoke(app.withIdentity(machine), name, { ...args, sessionToken: validWorkToken })).rejects.toMatchObject(WORKER_REFUSAL);
    }
    expect(calls).toEqual([]);
  });

  test("(c) revoked or invalid sessionToken is refused and NEVER falls back to JWT on ctx.auth", async () => {
    const { app, calls, invoke } = await startDualWorkerServer({
      ...DEFAULT_DUAL_OPTIONS,
      server: {
        ...SERVER,
        workerRuns: [run(), run({ run: "rc", device: compute.device })],
        computeLaunches: [launchOf({})],
      },
    });
    for (const badToken of [revokedWorkToken, validIntakeToken, wrongOrgWorkToken, "not-a-jive-org-token", ""]) {
      for (const { name, args } of WORKER_CALLS) {
        await expect(invoke(app.withIdentity(machine), name, { ...args, sessionToken: badToken })).rejects.toMatchObject(WORKER_REFUSAL);
        await expect(invoke(app.withIdentity(managed), name, { ...args, sessionToken: badToken })).rejects.toMatchObject(WORKER_REFUSAL);
      }
      await expect(invoke(app.withIdentity(compute), "budgets", { sessionToken: badToken })).rejects.toMatchObject(WORKER_REFUSAL);
    }
    expect(calls).toEqual([]);
  });

  test("(d) omitting sessionToken keeps legacy Jive JWT, managed JWT, and live compute JWT working on the same server", async () => {
    const { app, invoke } = await startDualWorkerServer({
      ...DEFAULT_DUAL_OPTIONS,
      server: { ...SERVER, computeLaunches: [launchOf({})] },
    });
    expect(await invoke(app.withIdentity(machine), "budgets", {})).toEqual([
      { workflow: "review", budgets: { agents: 1, cpu: 1 } },
      { workflow: "tally", budgets: NULL },
    ]);
    expect(await invoke(app.withIdentity(managed), "budgets", {})).toEqual([
      { workflow: "review", budgets: { agents: 1, cpu: 1 } },
      { workflow: "tally", budgets: NULL },
    ]);
    expect(await invoke(app.withIdentity(compute), "budgets", {})).toEqual([{ workflow: "review", budgets: { agents: 1, cpu: 1 } }]);
  });
});

describe("Phase 1 dual-accept workerHttp", () => {
  test("(a) accepts X-Jive-Session-Token and Authorization: Bearer jive_org_... for files, feedback, and retraction", async () => {
    for (const headerMode of ["header", "bearer"] as const) {
      const { app } = await startDualWorkerServer({ ...DEFAULT_DUAL_OPTIONS, withRetraction: true });
      const workHeaders: Record<string, string> =
        headerMode === "header" ? { [ORG_SESSION_TOKEN_HEADER]: validWorkToken } : { authorization: `Bearer ${validWorkToken}` };
      const intakeHeaders: Record<string, string> =
        headerMode === "header" ? { [ORG_SESSION_TOKEN_HEADER]: validIntakeToken } : { authorization: `Bearer ${validIntakeToken}` };

      const stored = await app.fetch("/worker/files?run=r1&name=draft.txt", { method: "POST", body: "hello", headers: workHeaders });
      expect(stored.status).toBe(200);
      const { ref } = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, ref: Schema.String }))(await stored.json());
      const fetched = await app.fetch(`/worker/files?run=r1&ref=${ref}`, { headers: workHeaders });
      expect([fetched.status, await fetched.text()]).toEqual([200, "hello"]);

      const added = await app.fetch("/worker/feedback", {
        method: "POST",
        headers: intakeHeaders,
        body: JSON.stringify({ item: "fb-1", text: "feedback body" }),
      });
      expect(await readJson(added)).toEqual({ status: 200, body: { task: "made", added: true } });

      const retracted = await app.fetch("/worker/feedback/retract", {
        method: "POST",
        headers: intakeHeaders,
        body: JSON.stringify({ item: "fb-1" }),
      });
      expect(await readJson(retracted)).toEqual({ status: 200, body: { outcome: "retracted", task: "made", changesThatStay: [] } });
    }
  });

  test("(b) fail-closed default rejects X-Jive-Session-Token and Bearer jive_org_... even with valid JWT on ctx.auth", async () => {
    const { app, keepFile } = await startDualWorkerServer({
      ...DEFAULT_DUAL_OPTIONS,
      maybeAuthorizeSession: Option.none(),
      withRetraction: true,
    });
    const ref = await keepFile({ workflow: "review", task: "t1" });
    for (const headers of [{ [ORG_SESSION_TOKEN_HEADER]: validWorkToken }, { authorization: `Bearer ${validWorkToken}` }]) {
      expect(await readJson(await app.withIdentity(machine).fetch("/worker/files?run=r1&name=a.txt", { method: "POST", body: "x", headers }))).toEqual(
        HTTP_REFUSED,
      );
      expect(await readJson(await app.withIdentity(machine).fetch(`/worker/files?run=r1&ref=${ref}`, { headers }))).toEqual(HTTP_REFUSED);
    }
    for (const headers of [{ [ORG_SESSION_TOKEN_HEADER]: validIntakeToken }, { authorization: `Bearer ${validIntakeToken}` }]) {
      expect(
        await readJson(
          await app.withIdentity(intake).fetch("/worker/feedback", {
            method: "POST",
            headers,
            body: JSON.stringify({ item: "fb-1", text: "hi" }),
          }),
        ),
      ).toEqual(HTTP_REFUSED);
    }
  });

  test("(c) invalid or revoked X-Jive-Session-Token or Bearer jive_org_... is refused and NEVER falls back to JWT", async () => {
    const { app, keepFile } = await startDualWorkerServer({
      ...DEFAULT_DUAL_OPTIONS,
      server: { ...SERVER, feedbackItems: [{ item: "fb-1" }] },
      withRetraction: true,
    });
    const ref = await keepFile({ workflow: "review", task: "t1" });

    for (const headers of [
      { [ORG_SESSION_TOKEN_HEADER]: revokedWorkToken },
      { [ORG_SESSION_TOKEN_HEADER]: "malformed-token" },
      { [ORG_SESSION_TOKEN_HEADER]: "" },
      { authorization: `Bearer ${revokedWorkToken}` },
      { authorization: `Bearer ${ORG_SESSION_TOKEN_PREFIX}` },
      { [ORG_SESSION_TOKEN_HEADER]: revokedWorkToken, authorization: "Bearer some.jwt.token" },
    ]) {
      expect(await readJson(await app.withIdentity(machine).fetch("/worker/files?run=r1&name=a.txt", { method: "POST", body: "x", headers }))).toEqual(
        HTTP_REFUSED,
      );
      expect(await readJson(await app.withIdentity(machine).fetch(`/worker/files?run=r1&ref=${ref}`, { headers }))).toEqual(HTTP_REFUSED);
    }

    for (const headers of [
      { [ORG_SESSION_TOKEN_HEADER]: revokedIntakeToken },
      { [ORG_SESSION_TOKEN_HEADER]: validWorkToken },
      { authorization: `Bearer ${revokedIntakeToken}` },
    ]) {
      expect(
        await readJson(
          await app.withIdentity(intake).fetch("/worker/feedback", {
            method: "POST",
            headers,
            body: JSON.stringify({ item: "fb-2", text: "hi" }),
          }),
        ),
      ).toEqual(HTTP_REFUSED);
      expect(
        await readJson(
          await app.withIdentity(intake).fetch("/worker/feedback/retract", {
            method: "POST",
            headers,
            body: JSON.stringify({ item: "fb-1" }),
          }),
        ),
      ).toEqual(HTTP_REFUSED);
    }
  });

  test("(d) omitting session token headers keeps legacy JWT auth working on workerHttp", async () => {
    const { app } = await startDualWorkerServer();
    const stored = await app.withIdentity(machine).fetch("/worker/files?run=r1&name=legacy.txt", { method: "POST", body: "jwt-ok" });
    expect(stored.status).toBe(200);
    const added = await app.withIdentity(intake).fetch("/worker/feedback", {
      method: "POST",
      body: JSON.stringify({ item: "fb-jwt", text: "from legacy intake jwt" }),
    });
    expect(await readJson(added)).toEqual({ status: 200, body: { task: "made", added: true } });
  });
});

describe("Phase 1 dual-accept workflowCommentFunctions", () => {
  const AddedComment = Schema.Struct({ comment: Schema.String });
  const GotComment = Schema.Struct({ comment: Schema.Struct({ text: Schema.String }) });
  const RepliedComment = Schema.Struct({ comment: Schema.String, created: Schema.Boolean });

  const answeringWorkflow = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "answer",
    task: TaskSchema.make({ fields: Schema.Struct({ source: Schema.String, comment: Schema.String, event: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { task: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      reply: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        access: { ...Workflow.NO_ACCESS, services: [WorkflowComments.WorkflowComments] },
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "task" }, to: { step: "reply" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "reply", endState: "done" }, to: { end: "done" } },
    ],
  });

  const personToken = `${ORG_SESSION_TOKEN_PREFIX}person_alice`;
  const revokedPersonToken = `${ORG_SESSION_TOKEN_PREFIX}person_revoked`;
  const jwtPerson = { issuer: WORKER_ISSUER, subject: "account-jwt", organization: ORGANIZATION, role: "member" };
  const jwtWorker = { ...machine, workflows: ["answer"] };

  const authorizePerson: AuthorizeWorkflowAccount = async (ctx, { maybeSessionToken }) => {
    if (Option.isSome(maybeSessionToken)) {
      if (maybeSessionToken.value === personToken) return { status: "allowed", account: "account-alice" };
      return { status: "refused", reason: "invalid session" };
    }
    const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity());
    if (Option.isSome(maybeIdentity) && maybeIdentity.value["subject"] === "account-jwt") {
      return { status: "allowed", account: "account-jwt" };
    }
    return { status: "refused", reason: "unauthenticated" };
  };

  const setupComments = async (maybeAuthorizeWorkerSession: Option.Option<AuthorizeWorkerSession>) => {
    const components: Record<string, object> = componentsGeneric();
    const app = convexTest(defineSchema({ ...commentTables, ...workerTables, ...computeLauncherTables, ...proposalTables }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/comments.ts": () =>
        Promise.resolve(
          workflowCommentFunctions({
            ...WORKFLOW_COMMENTS_DEFAULTS,
            organization: ORGANIZATION,
            authorizePerson,
            maybeAuthorizeWorkerSession,
            workflows: {
              createTask: makeFunctionReference<"mutation">("workflows:createTask"),
              workflow: makeFunctionReference<"query">("workflows:workflow"),
            },
            maybeAnsweredBy: Option.some("answer"),
            linkOf: ({ workflow, comment }) => `https://app.test/${workflow}/${comment}`,
          }),
        ),
      "./convex/workflows.ts": () =>
        Promise.resolve({
          register: internalMutationGeneric({
            args: {},
            handler: async (ctx) => {
              await ctx.runMutation(workflowOf(components, "answer").workflows.register, { graph: answeringWorkflow.graph });
            },
          }),
          createTask: internalMutationGeneric({
            args: { workflow: v.string(), event: v.optional(v.string()), fields: v.any() },
            handler: async () => "task-1",
          }),
          workflow: internalQueryGeneric({
            args: { workflow: v.string() },
            handler: async (ctx, args) => ctx.runQuery(workflowOf(components, args.workflow).workflows.get, args),
          }),
        }),
    });
    app.registerComponent("answer", platformSchema, modules);
    await app.mutation(makeFunctionReference<"mutation">("workflows:register"), {});
    await app.run(async ({ db }) => {
      await db.insert("workerRuns", { run: "r-comment", device: "d1", workflow: "answer", step: "reply", task: "t1", takenAt: 0 });
    });
    return app;
  };

  test("(a,c,d) member and worker comment functions support sessionToken, refuse invalid sessionToken without JWT fallback, and keep JWT fallback when omitted", async () => {
    const app = await setupComments(Option.some(authorizeTestSession));
    const version = { kind: "current" as const };

    // (a) Synced-session member add/list
    const added = Schema.decodeUnknownSync(AddedComment)(
      await app.mutation(makeFunctionReference<"mutation">("comments:add"), {
        workflow: "answer",
        version,
        element: "step:reply",
        text: "hello from session",
        sessionToken: personToken,
      }),
    );
    const list = await app.query(makeFunctionReference<"query">("comments:list"), {
      workflow: "answer",
      version,
      sessionToken: personToken,
    });
    expect(list).toHaveLength(1);

    // (c) Invalid sessionToken never falls back to JWT for member calls
    await expect(
      app.withIdentity(jwtPerson).query(makeFunctionReference<"query">("comments:list"), {
        workflow: "answer",
        version,
        sessionToken: revokedPersonToken,
      }),
    ).rejects.toMatchObject({ data: { tag: "CommentAccessRefused" } });

    // (a) Synced-session worker commentGet + commentReply
    const got = Schema.decodeUnknownSync(GotComment)(
      await app.query(makeFunctionReference<"query">("comments:commentGet"), {
        run: "r-comment",
        comment: added.comment,
        sessionToken: validWorkToken,
      }),
    );
    expect(got.comment.text).toBe("hello from session");

    const replied = Schema.decodeUnknownSync(RepliedComment)(
      await app.mutation(makeFunctionReference<"mutation">("comments:commentReply"), {
        run: "r-comment",
        conversation: added.comment,
        agent: "bot",
        text: "reply via session",
        key: "k1",
        sessionToken: validWorkToken,
      }),
    );
    expect(replied.created).toBe(true);

    // (c) Revoked sessionToken on worker commentGet NEVER falls back to valid worker JWT
    await expect(
      app.withIdentity(jwtWorker).query(makeFunctionReference<"query">("comments:commentGet"), {
        run: "r-comment",
        comment: added.comment,
        sessionToken: revokedWorkToken,
      }),
    ).rejects.toMatchObject(WORKER_REFUSAL);

    // (d) Omitting sessionToken continues to accept legacy JWT for both member and worker
    expect(await app.withIdentity(jwtPerson).query(makeFunctionReference<"query">("comments:list"), { workflow: "answer", version })).toHaveLength(1);
    const gotByJwt = Schema.decodeUnknownSync(GotComment)(
      await app.withIdentity(jwtWorker).query(makeFunctionReference<"query">("comments:commentGet"), {
        run: "r-comment",
        comment: added.comment,
      }),
    );
    expect(gotByJwt.comment.text).toBe("hello from session");
  });

  test("(b) fail-closed default rejects worker comment sessionToken when maybeAuthorizeWorkerSession is none", async () => {
    const app = await setupComments(Option.none());
    const added = Schema.decodeUnknownSync(AddedComment)(
      await app.mutation(makeFunctionReference<"mutation">("comments:add"), {
        workflow: "answer",
        version: { kind: "current" },
        element: "step:reply",
        text: "hello",
        sessionToken: personToken,
      }),
    );
    await expect(
      app.withIdentity(jwtWorker).query(makeFunctionReference<"query">("comments:commentGet"), {
        run: "r-comment",
        comment: added.comment,
        sessionToken: validWorkToken,
      }),
    ).rejects.toMatchObject(WORKER_REFUSAL);
  });
});

describe("Phase 1 dual-accept workflowViewFunctions, proposalFunctions, workflowFunctions, and computeFunctions", () => {
  const simpleWorkflow = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "writing",
    task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      write: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
    ],
  });

  test("forwards maybeSessionToken across workflowViewFunctions, proposalFunctions, and computeFunctions without JWT fallback", async () => {
    const ownerToken = `${ORG_SESSION_TOKEN_PREFIX}owner_1`;
    const memberToken = `${ORG_SESSION_TOKEN_PREFIX}member_1`;
    const badToken = `${ORG_SESSION_TOKEN_PREFIX}revoked`;
    const jwtOwner = { subject: "jwt-owner", role: "owner" };

    const authorizePerson: AuthorizeWorkflowPerson = async (ctx, { ownerOnly, maybeSessionToken }) => {
      if (Option.isSome(maybeSessionToken)) {
        if (maybeSessionToken.value === ownerToken) return { status: "allowed", account: "session-owner" };
        if (!ownerOnly && maybeSessionToken.value === memberToken) return { status: "allowed", account: "session-member" };
        return { status: "refused", reason: "session refused" };
      }
      const maybeId = Option.fromNullOr(await ctx.auth.getUserIdentity());
      if (Option.isSome(maybeId) && maybeId.value["subject"] === "jwt-owner") {
        return { status: "allowed", account: "jwt-owner" };
      }
      return { status: "refused", reason: "jwt refused" };
    };

    const components: Record<string, object> = componentsGeneric();
    const seenComputeTokens: Array<Option.Option<string>> = [];
    const computeMod = computeFunctions({
      organization: ORGANIZATION,
      mount: "computeDo",
      system: "digitalocean",
      components,
      authorizeCaller: async (ctx, { maybeSessionToken }) => {
        seenComputeTokens.push(maybeSessionToken);
        if (Option.isSome(maybeSessionToken)) {
          if (maybeSessionToken.value === ownerToken) {
            return { status: "allowed", caller: { kind: "person", holder: "account:session-owner", role: "owner" } };
          }
          return { status: "refused", reason: "invalid compute session" };
        }
        const maybeId = Option.fromNullOr(await ctx.auth.getUserIdentity());
        if (Option.isSome(maybeId) && maybeId.value["subject"] === "jwt-owner") {
          return { status: "allowed", caller: { kind: "person", holder: "account:jwt-owner", role: "owner" } };
        }
        return { status: "refused", reason: "unauthenticated" };
      },
    });

    const app = convexTest(defineSchema({ ...workflowAdmissionTables, ...spendingLimitTables, ...proposalTables }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflowView.ts": () =>
        Promise.resolve(
          workflowViewFunctions({
            ...WORKFLOW_VIEW_DEFAULTS,
            authorizePerson,
            workflows: [simpleWorkflow],
            components,
          }),
        ),
      "./convex/proposals.ts": () => Promise.resolve(proposalFunctions({ authorizePerson })),
      "./convex/compute.ts": () => Promise.resolve(computeMod),
      "./convex/workflows.ts": () =>
        Promise.resolve({
          counts: internalQueryGeneric({ args: { workflow: v.string() }, handler: async () => ({ lines: [], steps: [], ends: [] }) }),
          modelGroups: internalQueryGeneric({
            args: { workflow: v.string(), account: v.optional(v.string()), sessionToken: v.optional(v.string()) },
            handler: async () => NULL,
          }),
        }),
    });

    app.registerComponent("writing", defineSchema({}), {
      "./_generated/api.ts": () => Promise.resolve({}),
      "./workflows.ts": () =>
        Promise.resolve({
          get: queryGeneric({ args: { workflow: v.string() }, handler: async () => NULL }),
          counts: queryGeneric({ args: { workflow: v.string() }, handler: async () => ({ lines: [], steps: [], ends: [] }) }),
          setPaused: mutationGeneric({ args: { workflow: v.string(), paused: v.boolean() }, handler: async () => NULL }),
        }),
    });
    app.registerComponent("computeDo", defineSchema({}), {
      "./_generated/api.ts": () => Promise.resolve({}),
      "./connection.ts": () =>
        Promise.resolve({
          forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [{ connection: "c1" }] }),
        }),
      "./workers.ts": () =>
        Promise.resolve({
          get: actionGeneric({
            args: { connection: v.string(), caller: v.any(), id: v.string() },
            handler: async (_ctx, args) => ({ ok: true, caller: args.caller }),
          }),
        }),
    });

    // (a) Synced-session succeeds on workflowView, proposals, compute
    expect(await app.query(makeFunctionReference<"query">("workflowView:workflowPause"), { sessionToken: memberToken })).toBe(false);
    await app.mutation(makeFunctionReference<"mutation">("workflowView:setWorkflowPause"), { paused: true, sessionToken: ownerToken });
    expect(await app.query(makeFunctionReference<"query">("workflowView:workflowPause"), { sessionToken: memberToken })).toBe(true);
    expect(await app.query(makeFunctionReference<"query">("proposals:list"), { workflow: "writing", sessionToken: memberToken })).toEqual([]);
    expect(await app.action(makeFunctionReference<"action">("compute:get"), { id: "w1", sessionToken: ownerToken })).toEqual({
      ok: true,
      caller: { holder: "account:session-owner", organization: ORGANIZATION },
    });

    // (c) Revoked sessionToken refuses even when valid JWT is present on ctx.auth
    await expect(
      app.withIdentity(jwtOwner).query(makeFunctionReference<"query">("workflowView:workflowPause"), { sessionToken: badToken }),
    ).rejects.toMatchObject({ data: { tag: "WorkflowAccessRefused" } });
    await expect(
      app.withIdentity(jwtOwner).query(makeFunctionReference<"query">("proposals:list"), { workflow: "writing", sessionToken: badToken }),
    ).rejects.toMatchObject({ data: { tag: "WorkflowAccessRefused" } });
    expect(await app.withIdentity(jwtOwner).action(makeFunctionReference<"action">("compute:get"), { id: "w1", sessionToken: badToken })).toEqual({
      status: "refused",
      reason: "invalid compute session",
    });

    // (d) Omitting sessionToken falls back to JWT
    expect(await app.withIdentity(jwtOwner).query(makeFunctionReference<"query">("workflowView:workflowPause"), {})).toBe(true);
    expect(await app.withIdentity(jwtOwner).query(makeFunctionReference<"query">("proposals:list"), { workflow: "writing" })).toEqual([]);
    expect(await app.withIdentity(jwtOwner).action(makeFunctionReference<"action">("compute:get"), { id: "w1" })).toEqual({
      ok: true,
      caller: { holder: "account:jwt-owner", organization: ORGANIZATION },
    });
    expect(seenComputeTokens).toEqual([Option.some(ownerToken), Option.some(badToken), Option.none()]);
  });

  test("workflowFunctions supports sessionToken, refuses revoked sessionToken without JWT fallback, and preserves JWT fallback when omitted", async () => {
    const ownerToken = `${ORG_SESSION_TOKEN_PREFIX}wf_owner`;
    const memberToken = `${ORG_SESSION_TOKEN_PREFIX}wf_member`;
    const badToken = `${ORG_SESSION_TOKEN_PREFIX}wf_revoked`;
    const jwtOwner = { subject: "jwt-owner", role: "owner" };

    const authorizePerson: AuthorizeWorkflowPerson = async (ctx, { ownerOnly, maybeSessionToken }) => {
      if (Option.isSome(maybeSessionToken)) {
        if (maybeSessionToken.value === ownerToken) return { status: "allowed", account: "session-owner" };
        if (!ownerOnly && maybeSessionToken.value === memberToken) return { status: "allowed", account: "session-member" };
        return { status: "refused", reason: "session refused" };
      }
      const maybeId = Option.fromNullOr(await ctx.auth.getUserIdentity());
      if (Option.isSome(maybeId) && maybeId.value["subject"] === "jwt-owner") {
        return { status: "allowed" };
      }
      return { status: "refused", reason: "jwt refused" };
    };

    const components: Record<string, object> = componentsGeneric();
    const emptyInventory: WorkflowConnectorInventory = {
      connections: async () => [],
      providing: async () => [],
      findAddress: () => Option.none(),
      findConnection: async () => Option.none(),
      findComputeConnection: async () => Option.none(),
      allow: async () => {},
      inferenceAvailable: async () => false,
      findModelCapacity: async () => Option.none(),
    };

    const app = convexTest(defineSchema({ ...resourceTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflows.ts": () =>
        Promise.resolve(
          workflowFunctions({
            ...WORKFLOW_FUNCTIONS_DEFAULTS,
            organization: ORGANIZATION,
            workerModelResources: {},
            workflowNames: ["writing"],
            workflows: [simpleWorkflow],
            components,
            inventory: emptyInventory,
            otherUses: [],
            boundCalls: { providers: [], dataOnlyProviders: [] },
            authorizePerson,
            findResourceFunction: async () => ({ status: "refused", reason: "none" }),
          }),
        ),
    });

    app.registerComponent("writing", defineSchema({}), {
      "./_generated/api.ts": () => Promise.resolve({}),
      "./workflows.ts": () =>
        Promise.resolve({
          get: queryGeneric({ args: { workflow: v.string() }, handler: async () => NULL }),
          counts: queryGeneric({ args: { workflow: v.string() }, handler: async () => ({ lines: [], steps: [], ends: [] }) }),
        }),
    });

    // (a) Synced session succeeds
    const listedBySession = await app.query(makeFunctionReference<"query">("workflows:list"), { sessionToken: memberToken });
    expect(listedBySession).toHaveLength(1);
    expect(await app.query(makeFunctionReference<"query">("workflows:requirements"), { workflow: "writing", sessionToken: memberToken })).toEqual([]);
    expect(await app.query(makeFunctionReference<"query">("workflows:checkNeeds"), { workflows: [], sessionToken: memberToken })).toEqual([]);

    // (c) Revoked session refuses even when valid JWT is on ctx.auth (never falls back)
    await expect(app.withIdentity(jwtOwner).query(makeFunctionReference<"query">("workflows:list"), { sessionToken: badToken })).rejects.toMatchObject({
      data: { tag: "WorkflowAccessRefused" },
    });
    await expect(
      app.withIdentity(jwtOwner).mutation(makeFunctionReference<"mutation">("workflows:unbind"), {
        workflow: "writing",
        resource: "code",
        sessionToken: memberToken,
      }),
    ).rejects.toMatchObject({ data: { tag: "WorkflowAccessRefused" } });

    // (d) Omitting sessionToken falls back to JWT
    const listedByJwt = await app.withIdentity(jwtOwner).query(makeFunctionReference<"query">("workflows:list"), {});
    expect(listedByJwt).toHaveLength(1);
  });
});
