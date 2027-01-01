import { expect, test } from "bun:test";
import { defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option } from "effect";
import {
  WORKER_ACCESS_DEFAULTS,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
} from "workflow-platform-8.1.1";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { statingPlatformVersion } from "../../worker/platform-client";
import { jsonNull } from "../nulls";
import { nth } from "../present";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { machine } from "./worker-server";
import { workflowReferences } from "./workflow-references";

/**
 * An organization's server of @jive-sh/workflow-platform 8.1.1 as it is published, taking from a worker of this version,
 * which states the platform version it runs among `packageVersions`. The organization's own workflow functions stand in
 * for the rest: they say `review` is registered at 1.0.0, and record what the worker functions hand them.
 */
const workflow = "review";
const version = "1.0.0";
const offer = { workflow, resource: "opus", model: "big", connector: "First", available: true };
const poll = {
  worker: machine.device,
  leaseMs: 120_000,
  steps: [{ workflow, step: "write" }],
  modelGroups: true as const,
  packageVersions: { [workflow]: version },
  modelOffers: [offer],
};

/** What the organization says `review` is registered as. */
const registered = { graph: { steps: [] }, package: { name: "review-workflow", version } };

const serverOf811 = () => {
  const forwarded: Array<unknown> = [];
  const workers = workerFunctions({
    ...WORKER_ACCESS_DEFAULTS,
    organization: machine.organization,
    module: "workers",
    workflows: workflowReferences,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor(workflow)),
    maybeWorkerWorkflows: Option.some({ work: [workflow], intake: [] }),
    maybeWorkerScopedPool: Option.none(),
    workerModelResources: { [workflow]: [offer.resource] },
    requirePackageVersionFor: [workflow],
  });
  const app = convexTest(defineSchema({ ...resourceTables, ...workerTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workers,
    "./convex/workflows.ts": async () => ({
      take: mutationGeneric({
        handler: async (_ctx, args) => {
          forwarded.push(args);
          return jsonNull;
        },
      }),
      workflow: queryGeneric({ args: { workflow: v.string() }, handler: async () => registered }),
    }),
  });
  const sessionToken = sessionFor(machine);
  const take = (args: object) => app.mutation(makeFunctionReference<"mutation">("workers:take"), { sessionToken, ...args });
  return { app, take, forwarded };
};

test("an 8.1.1 server takes a worker's take that states its platform version as it takes one that doesn't", async () => {
  const server = serverOf811();
  expect(await server.take(poll)).toEqual(jsonNull);
  expect(await server.take(statingPlatformVersion(poll, PLATFORM_VERSION))).toEqual(jsonNull);
  expect(server.forwarded).toHaveLength(2);
  const handed = { steps: poll.steps, modelGroups: true, managed: true, modelReports: [{ workflow, version, offers: [offer] }] };
  expect(nth(server.forwarded, 0)).toMatchObject(handed);
  expect(nth(server.forwarded, 1)).toEqual(nth(server.forwarded, 0));
});

// 8.1.1 keeps a refresh's report only when `packageVersions` names its one workflow and nothing else.
test("a run's refresh states no platform version, which an 8.1.1 server would keep no report of", async () => {
  const server = serverOf811();
  const run = "r1";
  await server.app.run(({ db }) => db.insert("workerRuns", { run, device: machine.device, workflow, step: "write", task: "t1", takenAt: 1 }));
  const refresh = { ...poll, steps: [], reportOnly: { workflow, run, observedAt: Date.now() } };
  expect(statingPlatformVersion(refresh, PLATFORM_VERSION)).toEqual(refresh);
  await server.take(statingPlatformVersion(refresh, PLATFORM_VERSION));
  expect(server.forwarded).toMatchObject([{ reportOnly: refresh.reportOnly }]);
  await server.take({ ...refresh, packageVersions: { ...refresh.packageVersions, "@jive-sh/workflow-platform": PLATFORM_VERSION } });
  expect(server.forwarded).toHaveLength(1);
});
