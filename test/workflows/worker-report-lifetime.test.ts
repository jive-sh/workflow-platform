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

test("a lease heartbeat cannot refresh a member's writer reading during a long run, but the next poll can", async () => {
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
  const poll = (remainingPercent: number) =>
    app.mutation(makeFunctionReference<"mutation">("workers:take"), {
      sessionToken,
      leaseMs,
      steps: [{ workflow, step: "write" }],
      packageVersions: { [workflow]: source.version },
      modelGroups: true,
      modelPriority: true,
      modelOffers: [
        {
          ...choice,
          workflow,
          connector: "First",
          plan: "Claude Max",
          available: true,
          windows: [{ window: "Weekly", remainingPercent, resetsAt: 4_000_000 }],
        },
      ],
    });

  setSystemTime(new Date(1_000_000));
  try {
    await app.mutation(component.workflows.register, { graph, package: source });
    await app.finishAllScheduledFunctions(() => {});
    const hidden = { writer: { active: NULL, choices: [{ name: choice.model, icon: "", windows: NULL }] } };
    const reading = (remainingPercent: number) => ({
      connector: "First",
      subscription: { plan: "Claude Max" },
      windows: [{ window: "Weekly", remainingPercent, resetsAt: 4_000_000 }],
    });
    expect(await poll(63)).toEqual(NULL);
    expect(await groups(reporter)).toMatchObject({ writer: { active: 0, choices: [reading(63)] } });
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
    expect(await groups(reporter)).toMatchObject({ writer: { active: NULL, choices: [reading(63)] } });
    setSystemTime(new Date(1_180_000));
    expect(await groups(reporter)).toEqual(hidden);
    setSystemTime(new Date(1_209_999));
    await app.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { ...running, leaseMs });
    expect((await found(app.query(component.worker.runOf, { run }))).status).toBe("running");
    expect(await groups(reporter)).toEqual(hidden);
    await app.mutation(makeFunctionReference<"mutation">("workers:complete"), { ...running, endState: "done" });
    expect(await groups(reporter)).toEqual(hidden);
    expect(await poll(37)).toEqual(NULL);
    expect(await groups(reporter)).toMatchObject({ writer: { active: 0, choices: [reading(37)] } });
    expect(await groups(other)).toEqual(hidden);
  } finally {
    setSystemTime();
  }
});
