import { expect, setSystemTime, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import schema from "../../component/schema";
import {
  WORKER_ACCESS_DEFAULTS,
  WORKFLOW_VIEW_DEFAULTS,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
  workflowViewFunctions,
} from "../../src";
import { modules } from "../component/modules";
import { found } from "../present";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { workflowReferences } from "../worker-access/workflow-references";
import { functionsOf, graphOf, member, NULL, ORGANIZATION, owner, RESOURCES, review, SERVER, type Server } from "./workflow-server";

/** A member's machine that brings `review`'s writer, the member and another one reading the activity view, and an owner. */
const memberMachine = () => {
  const workflow = review.name;
  const choice = { resource: "opus", model: "big" };
  const server: Server = {
    ...SERVER,
    resources: { opus: Option.getOrThrow(Record.get(RESOURCES, choice.resource)) },
    lists: [choice.resource],
    workerModels: [choice.resource],
    groups: { writer: { kind: "agent", choices: [choice] } },
    maybeGroup: Option.some("writer"),
  };
  const graph = graphOf(server);
  const source = Option.getOrThrow(review.package);
  const reporter = sessionFor(member);
  const other = sessionFor(owner);
  const sessionToken = sessionFor({
    subject: member.subject,
    organization: ORGANIZATION,
    issuer: "https://api.jive.sh",
    device: "device-1",
    deviceName: "worker",
    purpose: "work",
    workflows: [workflow],
  });
  const workers = workerFunctions({
    ...WORKER_ACCESS_DEFAULTS,
    organization: ORGANIZATION,
    module: "workers",
    workflows: workflowReferences,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor(workflow)),
    maybeWorkerWorkflows: Option.some({ work: [workflow], intake: [] }),
    maybeWorkerScopedPool: Option.none(),
    workerModelResources: { [workflow]: server.workerModels },
    requirePackageVersionFor: [workflow],
  });
  const view = workflowViewFunctions({
    ...WORKFLOW_VIEW_DEFAULTS,
    workflows: [{ ...review, graph }],
    components: componentsGeneric(),
    authorizePerson: async (_ctx, input) => {
      if (!input.ownerOnly && (input.sessionToken === reporter || input.sessionToken === other)) return { status: "allowed" };
      return { status: "refused", reason: "No member session" };
    },
  });
  const app = convexTest(defineSchema({ ...resourceTables, ...workerTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workers,
    "./convex/workflows.ts": async () => functionsOf(server),
    "./convex/workflowView.ts": async () => view,
  });
  const component = app.registerComponent<ComponentApi>(workflow, schema, modules);
  const runtime = makeFunctionReference<"query">("workflowView:activityRuntime");
  const activity = (token: string) => app.query(runtime, { workflow, asOf: Date.now(), sessionToken: token });
  const decodeActivity = Schema.decodeUnknownSync(Schema.Struct({ modelGroups: Schema.Unknown }));
  const groups = async (token: string) => decodeActivity(await activity(token)).modelGroups;
  const leaseMs = 120_000;
  const offersAt = (remainingPercent: number) => [
    {
      ...choice,
      workflow,
      connector: "First",
      plan: "Claude Max",
      available: true,
      windows: [{ window: "Weekly", remainingPercent, resetsAt: 4_000_000 }],
    },
  ];
  const poll = (remainingPercent: number) =>
    app.mutation(makeFunctionReference<"mutation">("workers:take"), {
      sessionToken,
      leaseMs,
      steps: [{ workflow, step: "write" }],
      packageVersions: { [workflow]: source.version },
      modelGroups: true,
      modelPriority: true,
      modelOffers: offersAt(remainingPercent),
    });
  /** What a waiting machine sends between takes (`reportModels`). */
  const renew = (remainingPercent: number) =>
    app.mutation(makeFunctionReference<"mutation">("workers:reportModels"), {
      sessionToken,
      packageVersions: { [workflow]: source.version },
      modelOffers: offersAt(remainingPercent),
    });
  const hidden = { writer: { active: NULL, choices: [{ name: choice.model, icon: "", windows: NULL }] } };
  const reading = (remainingPercent: number, reportExpiresAt: number) => ({
    reportExpiresAt,
    connector: "First",
    subscription: { plan: "Claude Max" },
    windows: [{ window: "Weekly", remainingPercent, resetsAt: 4_000_000 }],
  });
  return { app, component, workflow, graph, source, reporter, other, sessionToken, activity, groups, leaseMs, poll, renew, hidden, reading };
};

test("a lease heartbeat cannot refresh a member's writer reading during a long run, but the next poll can", async () => {
  const { app, component, workflow, graph, source, reporter, other, sessionToken, activity, groups, leaseMs, poll, hidden, reading } = memberMachine();

  setSystemTime(new Date(1_000_000));
  try {
    await app.mutation(component.workflows.register, { graph, package: source });
    await app.finishAllScheduledFunctions(() => {});
    expect(await poll(63)).toEqual(NULL);
    expect(await groups(reporter)).toMatchObject({ writer: { active: 0, choices: [reading(63, 1_180_000)] } });
    expect(await groups(other)).toEqual(hidden);
    await expect(activity(sessionToken)).rejects.toThrow("No member session");

    // An unchanged take just before half the report lifetime reuses the idle snapshot.
    setSystemTime(new Date(1_089_999));
    await app.mutation(component.tasks.create, { workflow, fields: {} });
    const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(await poll(63));
    const running = { workflow, run, sessionToken };
    for (const elapsed of [40_000, 80_000]) {
      setSystemTime(new Date(1_089_999 + elapsed));
      await app.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { ...running, leaseMs });
    }
    // A busy writer still has a reading, even though it cannot take another run.
    setSystemTime(new Date(1_179_999));
    expect(await groups(reporter)).toMatchObject({ writer: { active: NULL, choices: [reading(63, 1_180_000)] } });
    setSystemTime(new Date(1_180_000));
    expect(await groups(reporter)).toEqual(hidden);
    setSystemTime(new Date(1_209_999));
    await app.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { ...running, leaseMs });
    expect((await found(app.query(component.worker.runOf, { run }))).status).toBe("running");
    expect(await groups(reporter)).toEqual(hidden);
    await app.mutation(makeFunctionReference<"mutation">("workers:complete"), { ...running, endState: "done" });
    expect(await groups(reporter)).toEqual(hidden);
    expect(await poll(37)).toEqual(NULL);
    const saved = await found(app.run(({ db }) => db.query("workerModelReports").unique()));
    expect(await groups(reporter)).toMatchObject({ writer: { active: 0, choices: [reading(37, saved.expiresAt)] } });
    expect(await groups(other)).toEqual(hidden);
  } finally {
    setSystemTime();
  }
});

test("a waiting machine stays in its member's activity view while it renews its report every two minutes, with its newest usage", async () => {
  const { app, component, graph, source, reporter, other, groups, poll, renew, hidden, reading } = memberMachine();
  setSystemTime(new Date(1_000_000));
  try {
    await app.mutation(component.workflows.register, { graph, package: source });
    await app.finishAllScheduledFunctions(() => {});
    expect(await poll(63)).toEqual(NULL);
    // Two minutes on, nothing changed: the renewal finds less than half the report's lifetime left and writes it.
    setSystemTime(new Date(1_120_000));
    expect(await renew(63)).toEqual({ renewInMs: 120_000 });
    setSystemTime(new Date(1_180_000));
    expect(await groups(reporter)).toMatchObject({ writer: { choices: [reading(63, 1_300_000)] } });
    // The machine's subscription was used meanwhile, by its own runs: the next renewal shows what is left.
    setSystemTime(new Date(1_240_000));
    expect(await renew(50)).toEqual({ renewInMs: 120_000 });
    expect(await groups(reporter)).toMatchObject({ writer: { choices: [reading(50, 1_420_000)] } });
    expect(await groups(other)).toEqual(hidden);
    // A machine that stops renewing (asleep, gone) drops out once its last report runs out.
    setSystemTime(new Date(1_419_999));
    expect(await groups(reporter)).toMatchObject({ writer: { choices: [reading(50, 1_420_000)] } });
    setSystemTime(new Date(1_420_000));
    expect(await groups(reporter)).toEqual(hidden);
  } finally {
    setSystemTime();
  }
});
