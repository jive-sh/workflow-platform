import { expect, setSystemTime, test } from "bun:test";
import { defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import schema from "../../component/schema";
import {
  WORKER_ACCESS_DEFAULTS,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
  type AuthorizeWorkerSession,
} from "../../src";
import { modules } from "../component/modules";
import { found } from "../present";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { compute, intake, launchOf, machine } from "../worker-access/worker-server";
import { workflowReferences } from "../worker-access/workflow-references";
import { functionsOf, graphOf, member, NULL, ORGANIZATION, owner, RESOURCES, review, SERVER, start, type Server } from "./workflow-server";

const workflow = review.name;
const source = Option.getOrThrow(review.package);
const choice = { resource: "opus", model: "big" };
const server: Server = {
  ...SERVER,
  tasks: { t1: { id: "t1", workflow } },
  resources: { opus: Option.getOrThrow(Record.get(RESOURCES, choice.resource)) },
  lists: [choice.resource],
  workerModels: [choice.resource],
  bindings: [],
  groups: { writer: { kind: "agent", choices: [choice] } },
  maybeGroup: Option.some("writer"),
};
const writer = { ...machine, subject: member.subject };
const offer = (remainingPercent: number) => ({
  ...choice,
  workflow,
  connector: "First",
  available: true,
  plan: "Claude Max",
  windows: [{ window: "Weekly", remainingPercent, resetsAt: 4_000_000 }],
});
const steps = [{ workflow, step: "write" }];
const poll = { leaseMs: 120_000, steps, modelGroups: true, packageVersions: { [workflow]: source.version }, modelOffers: [offer(63)] };
const snapshot = { workflow, version: source.version, account: writer.subject, device: writer.device, offers: poll.modelOffers };

const reportingWorker = async (authorize: AuthorizeWorkerSession = authorizeWorkerFor(workflow)) => {
  const workers = workerFunctions({
    ...WORKER_ACCESS_DEFAULTS,
    organization: ORGANIZATION,
    module: "workers",
    workflows: workflowReferences,
    maybeAuthorizeSession: Option.some(authorize),
    maybeWorkerWorkflows: Option.some({ work: [workflow], intake: [] }),
    maybeWorkerScopedPool: Option.none(),
    workerModelResources: { [workflow]: server.workerModels },
    requirePackageVersionFor: [workflow],
  });
  const app = convexTest(defineSchema({ ...resourceTables, ...workerTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workers,
    "./convex/workflows.ts": async () => functionsOf(server),
  });
  const component = app.registerComponent<ComponentApi>(workflow, schema, modules);
  await app.mutation(component.workflows.register, { graph: graphOf(server), package: source });
  await app.finishAllScheduledFunctions(() => {});
  const sessionToken = sessionFor(writer);
  const take = (args: object) => app.mutation(makeFunctionReference<"mutation">("workers:take"), { sessionToken, ...args });
  const reports = () => app.run(({ db }) => db.query("workerModelReports").withIndex("by_creation_time").take(10));
  const groups = (person: object) => app.query(makeFunctionReference<"query">("workflows:modelGroups"), { workflow, sessionToken: sessionFor(person) });
  const state = () =>
    app.run(async ({ db }) => ({
      runs: await db.query("workerRuns").withIndex("by_creation_time").take(10),
      claims: await db.query("modelRunClaims").withIndex("by_creation_time").take(10),
      spending: await db.query("spendingLimit").withIndex("by_creation_time").take(10),
    }));
  const startRun = async (leaseMs = poll.leaseMs) => {
    await app.mutation(component.tasks.create, { workflow, fields: {} });
    const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(await take({ ...poll, leaseMs }));
    return {
      run,
      update: (observedAt: number) => ({ ...poll, steps: [], reportOnly: { workflow, run, observedAt }, modelOffers: [offer(37)] }),
      complete: () => app.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow, run, sessionToken, endState: "done" }),
    };
  };
  return { app, component, take, reports, groups, state, startRun };
};

test("a fresh worker reading outlives the initial snapshot without taking work or renewing the run's lease", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const { app, component, take, reports, groups, state, startRun } = await reportingWorker();
    expect(await take(poll)).toEqual(NULL);
    setSystemTime(new Date(1_080_000));
    const { run, update } = await startRun();
    await app.mutation(component.tasks.create, { workflow, fields: {} });
    await app.run(({ db }) => db.insert("spendingLimit", { limit: { limit: 1, setAt: Date.now() } }));
    const before = await state();
    expect(before.runs).toMatchObject([{ run }]);
    expect(before.claims).toMatchObject([{ run }]);
    const status = async () => (await found(app.query(component.worker.runOf, { run }))).status;
    setSystemTime(new Date(1_170_000));
    expect(await take({ ...update(1_160_000), worker: "another-device" })).toEqual(NULL);
    expect(await reports()).toEqual([{ ...snapshot, offers: [offer(37)], expiresAt: 1_340_000, _id: expect.any(String), _creationTime: expect.any(Number) }]);
    setSystemTime(new Date(1_180_000));
    expect(await groups(member)).toMatchObject({ writer: { active: NULL, choices: [{ windows: offer(37).windows, subscription: { plan: "Claude Max" } }] } });
    expect(await groups(owner)).toMatchObject({ writer: { active: NULL, choices: [{ windows: NULL }] } });
    expect(await state()).toEqual(before);
    expect(await status()).toBe("running");
    const accepted = await reports();
    setSystemTime(new Date(1_210_000));
    expect(await status()).toBe("expired");
    expect(await take({ ...update(1_190_000), modelOffers: [offer(92)] })).toEqual(NULL);
    expect(await reports()).toEqual(accepted);
    expect(await state()).toEqual(before);
    setSystemTime(new Date(1_340_000));
    expect(await groups(member)).toMatchObject({ writer: { active: NULL, choices: [{ windows: NULL }] } });
  } finally {
    setSystemTime();
  }
});

test("withdrawal blocks an in-flight reading before the next heartbeat while the run still holds its model", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const { app, component, take, reports, state, startRun, groups } = await reportingWorker();
    const { run, update, complete } = await startRun();
    const heartbeat = () =>
      app.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { sessionToken: sessionFor(writer), workflow, run, leaseMs: poll.leaseMs });
    expect(await heartbeat()).toEqual(NULL);
    setSystemTime(new Date(1_010_000));
    expect(await take(update(1_005_000))).toEqual(NULL);
    const accepted = await reports();
    expect(accepted).toMatchObject([{ offers: [offer(37)], expiresAt: 1_185_000 }]);
    const active = await state();
    expect(active.claims).toMatchObject([{ run }]);
    const { task } = await found(app.query(component.worker.runOf, { run }));
    const delayed = { ...update(Date.now()), modelOffers: [offer(92)] };
    setSystemTime(new Date(1_020_000));
    const result = await app.mutation(component.tasks.withdraw, { task, endState: "done", note: "sent by mistake" });
    expect(result).toEqual({ outcome: "whenStepEnds", step: "write" });
    expect(await found(app.query(component.worker.runOf, { run }))).toMatchObject({ task, status: "running", modelChoice: choice });
    expect(await take(delayed)).toEqual(NULL);
    expect(await reports()).toEqual(accepted);
    expect(await take(update(Date.now()))).toEqual(NULL);
    expect(await reports()).toEqual(accepted);
    expect(await state()).toEqual(active);
    expect(await groups(member)).toMatchObject({ writer: { active: NULL, choices: [{ windows: offer(37).windows }] } });
    const withdrawn = { withdrawn: { endState: "done" } };
    expect(await heartbeat()).toEqual(withdrawn);
    expect(await take(update(Date.now()))).toEqual(NULL);
    expect(await reports()).toEqual(accepted);
    expect(await complete()).toEqual(withdrawn);
  } finally {
    setSystemTime();
  }
});

test("only newer observations can replace a snapshot, even when a newer reading was unchanged", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const { take, reports, startRun } = await reportingWorker();
    const { update } = await startRun(360_000);
    setSystemTime(new Date(1_050_000));
    await take(update(1_010_000));
    await take(update(1_040_000));
    const newest = await reports();
    expect(newest).toMatchObject([{ offers: [offer(37)], expiresAt: 1_220_000 }]);
    // Bun's clock keeps advancing between asynchronous mutations, so leave the future observation well ahead of it.
    for (const observedAt of [1_040_000, 1_030_000, 1_110_000, 1_049_999.5, Number.NaN]) {
      await take({ ...update(observedAt), modelOffers: [offer(92)] });
      expect(await reports()).toEqual(newest);
    }
    setSystemTime(new Date(1_300_000));
    await take(update(1_120_000));
    expect(await reports()).toEqual(newest);
    await take(update(1_130_000));
    expect(await reports()).toMatchObject([{ expiresAt: 1_310_000 }]);
  } finally {
    setSystemTime();
  }
});

test("empty steps require an explicit, authorized, single-workflow reading and cannot claim a queued task", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const { app, component, take, reports, state, startRun } = await reportingWorker();
    const { update, complete } = await startRun();
    await app.mutation(component.tasks.create, { workflow, fields: {} });
    await app.run(({ db }) => db.insert("computeLaunches", launchOf({})));
    const initial = await reports();
    const before = await state();
    setSystemTime(new Date(1_020_000));
    const fresh = update(Date.now());
    for (const args of [
      { ...poll, steps: [], modelOffers: fresh.modelOffers },
      { ...fresh, reportOnly: { ...fresh.reportOnly, run: "missing" } },
      { ...fresh, steps },
      { ...fresh, modelGroups: false },
      { ...fresh, modelOffers: [] },
      { ...fresh, packageVersions: {} },
      { ...fresh, packageVersions: { [workflow]: "0.9.0" } },
      { ...fresh, packageVersions: { ...poll.packageVersions, tally: "1.0.0" } },
      { ...fresh, modelOffers: [offer(37), { ...offer(24), workflow: "tally" }] },
      { ...fresh, modelOffers: [offer(37), { ...offer(24), resource: "spare" }] },
      { ...fresh, modelOffers: [offer(37), { ...offer(24), model: "undeclared" }] },
      { ...fresh, modelOffers: [offer(37), offer(24)] },
      { ...fresh, modelOffers: [offer(101)] },
      { ...fresh, modelOffers: [{ ...offer(37), plan: "private@example.org" }] },
      { ...fresh, sessionToken: sessionFor(compute) },
      { ...fresh, sessionToken: sessionFor({ ...writer, subject: owner.subject }) },
      { ...fresh, sessionToken: sessionFor({ ...writer, device: "another-device" }) },
    ]) {
      expect(await take(args)).toEqual(NULL);
      expect(await reports()).toEqual(initial);
    }
    const refused = { data: { tag: "WorkerRefused" } };
    await expect(take({ ...fresh, reportOnly: { ...fresh.reportOnly, workflow: "tally" } })).rejects.toMatchObject(refused);
    await expect(take({ ...fresh, sessionToken: sessionFor(intake) })).rejects.toMatchObject(refused);
    expect(await reports()).toEqual(initial);
    expect(await state()).toEqual(before);
    expect(await take(fresh)).toEqual(NULL);
    expect(await reports()).toMatchObject([{ offers: fresh.modelOffers }]);
    expect(await state()).toEqual(before);
    await complete();
    expect(await take(poll)).toMatchObject({ workflow, step: "write" });
  } finally {
    setSystemTime();
  }
});

test("a previously accepted session cannot refresh a reading once its access expires", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const authorize = authorizeWorkerFor(workflow);
    const { take, reports, startRun } = await reportingWorker(async (ctx, input) => {
      if (Date.now() >= 1_030_000) return { status: "refused", reason: "Expired session" };
      return authorize(ctx, input);
    });
    const { update } = await startRun();
    const initial = await reports();
    setSystemTime(new Date(1_030_000));
    await expect(take(update(Date.now()))).rejects.toMatchObject({ data: { tag: "WorkerRefused" } });
    expect(await reports()).toEqual(initial);
  } finally {
    setSystemTime();
  }
});

test("report-only validation uses the installed graph and package, never a queue probe", async () => {
  const observedAt = Date.now();
  const report = { ...snapshot, offers: [offer(37)] };
  const run = "r1";
  const modelChoice = { ...choice, connector: "First" };
  const binding = { provider: "agentic", type: "generative-inference", connection: "worker", instance: choice.model };
  const connection = JSON.stringify(["worker", writer.subject, writer.device]);
  const claim = { ...choice, workflow, run, binding, connection, instance: choice.resource };
  const request = {
    worker: writer.device,
    steps: [],
    leaseMs: poll.leaseMs,
    modelGroups: true,
    managed: true,
    modelReports: [report],
    reportOnly: { workflow, run, observedAt },
  };
  for (const installation of [
    { ...server, registered: (usual: object) => ({ ...usual, graph: { ...graphOf(server), description: "changed" } }) },
    { ...server, registered: (usual: object) => ({ ...usual, package: { ...source, repository: "elsewhere" } }) },
    { ...server, workerModels: [] },
    { ...server, tasks: {} },
    { ...server, tasks: { t1: { id: "t1", workflow: "tally" } } },
    server,
  ]) {
    const { app, change, calls, oldestTakeableCalls } = await start({
      ...installation,
      runs: { [run]: { workflow, step: "write", task: "t1", status: "running", modelChoice } },
      claims: [claim],
    });
    const initial = { ...snapshot, expiresAt: observedAt + 100_000 };
    await app.run(({ db }) => db.insert("workerModelReports", initial));
    const rows = () => app.run(({ db }) => db.query("workerModelReports").withIndex("by_creation_time").take(10));
    for (const args of [
      { ...request, steps },
      { ...request, managed: false },
      { ...request, worker: "another-device" },
      { ...request, modelReports: [{ ...report, version: "0.9.0" }] },
      { ...request, modelReports: [report, report] },
      { ...request, reportOnly: { ...request.reportOnly, workflow: "tally" } },
      { ...request, reportOnly: { ...request.reportOnly, run: "other" } },
    ]) {
      expect(await change("take", args)).toEqual(NULL);
      expect(await rows()).toMatchObject([initial]);
    }
    expect(await change("take", request)).toEqual(NULL);
    expect(await rows()).toMatchObject([installation === server ? { ...report, expiresAt: observedAt + 180_000 } : initial]);
    expect(oldestTakeableCalls).toEqual([]);
    expect(calls).toEqual([]);
  }
});

test("a delayed reading cannot cross completion, an unchanged poll or a new turn on the same device", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const { reports, startRun, state, take } = await reportingWorker();
    expect(await take(poll)).toEqual(NULL);
    const initial = await reports();
    expect(initial).toMatchObject([{ offers: [offer(63)] }]);
    setSystemTime(new Date(1_020_000));
    const first = await startRun();
    setSystemTime(new Date(1_030_000));
    const delayed = first.update(Date.now());
    setSystemTime(new Date(1_040_000));
    await first.complete();
    setSystemTime(new Date(1_050_000));
    expect(await take(poll)).toEqual(NULL);
    expect(await reports()).toEqual(initial);
    const completed = await state();
    expect(await take(delayed)).toEqual(NULL);
    expect(await reports()).toEqual(initial);
    expect(await state()).toEqual(completed);

    setSystemTime(new Date(1_060_000));
    const next = await startRun();
    expect(next.run).not.toBe(first.run);
    const running = await state();
    expect(running.claims).toMatchObject([{ run: next.run }]);
    setSystemTime(new Date(1_070_000));
    expect(await take(delayed)).toEqual(NULL);
    expect(await take(next.update(delayed.reportOnly.observedAt))).toEqual(NULL);
    expect(await reports()).toEqual(initial);
    expect(await take(next.update(1_065_000))).toEqual(NULL);
    expect(await reports()).toMatchObject([{ offers: [offer(37)], expiresAt: 1_245_000 }]);
    expect(await state()).toEqual(running);
  } finally {
    setSystemTime();
  }
});

test.each([0, 2])("a same-device poll supersedes a delayed reading with %i earlier unrelated claims", async (unrelated) => {
  setSystemTime(new Date(1_000_000));
  try {
    const { app, reports, startRun, take, state } = await reportingWorker();
    const sibling = { ...poll, sessionToken: sessionFor(writer) };
    expect(await take(poll)).toEqual(NULL);
    const idle = await reports();
    setSystemTime(new Date(1_010_000));
    expect(await take(sibling)).toEqual(NULL);
    expect(await reports()).toEqual(idle);

    setSystemTime(new Date(1_020_000));
    const { update } = await startRun();
    // The account index orders by instance. Two old slots sort before opus and fill the one-grant prefix plus its lookahead.
    await app.run(async ({ db }) => {
      for (let i = 0; i < unrelated; i++) {
        const instance = "earlier-" + i;
        await db.insert("modelRunClaims", {
          workflow: "tally",
          run: "other-" + i,
          connection: JSON.stringify(["worker", writer.subject, writer.device]),
          instance,
          resource: instance,
          binding: { provider: "agentic", type: "generative-inference", connection: "worker", instance: choice.model },
          model: choice.model,
        });
      }
    });
    const running = await state();
    setSystemTime(new Date(1_030_000));
    const delayed = update(Date.now());
    setSystemTime(new Date(1_040_000));
    expect(await take(sibling)).toEqual(NULL);
    const confirmed = await reports();
    expect(confirmed).toMatchObject([{ offers: [offer(63)], confirmedAt: 1_040_000 }]);
    expect(confirmed.map((row) => row.expiresAt)).toEqual(idle.map((row) => row.expiresAt));
    setSystemTime(new Date(1_050_000));
    expect(await take(delayed)).toEqual(NULL);
    expect(await reports()).toEqual(confirmed);
    const waiting = { sessionToken: sibling.sessionToken, packageVersions: poll.packageVersions, modelOffers: poll.modelOffers };
    await app.mutation(makeFunctionReference<"mutation">("workers:reportModels"), waiting);
    const renewed = await reports();
    expect(renewed).toMatchObject([{ offers: [offer(63)] }]);
    expect(renewed.some((row) => Option.exists(Option.fromUndefinedOr(row.confirmedAt), (at) => at >= 1_050_000 && at < 1_055_000))).toBe(true);
    expect(renewed.map((row) => row.expiresAt)).toEqual(idle.map((row) => row.expiresAt));
    setSystemTime(new Date(1_060_000));
    expect(await take(update(1_045_000))).toEqual(NULL);
    expect(await reports()).toEqual(renewed);
    expect(await take(update(1_055_000))).toEqual(NULL);
    expect(await reports()).toMatchObject([{ offers: [offer(37)], expiresAt: 1_235_000 }]);
    expect(await state()).toEqual(running);
  } finally {
    setSystemTime();
  }
});

test("a live run cannot refresh another account's existing report on the same device", async () => {
  setSystemTime(new Date(1_000_000));
  try {
    const { reports, startRun, take } = await reportingWorker();
    const sessionToken = sessionFor({ ...writer, subject: owner.subject });
    expect(await take({ ...poll, sessionToken })).toEqual(NULL);
    const { update } = await startRun();
    const initial = await reports();
    expect(initial).toHaveLength(2);
    setSystemTime(new Date(1_010_000));
    expect(await take({ ...update(Date.now()), sessionToken })).toEqual(NULL);
    expect(await reports()).toEqual(initial);
  } finally {
    setSystemTime();
  }
});
