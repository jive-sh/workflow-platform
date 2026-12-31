import { expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Option } from "effect";
import { organizationWorkerPlatform } from "../../worker/compute-worker";
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS } from "../../worker/platform-client";

const url = "https://organization.example";
const heartbeat = "workers:heartbeat";
const mutation = (name: string) => makeFunctionReference<"mutation">(`workers:${name}`);
const functions = {
  ...WORKER_FUNCTION_DEFAULTS,
  take: mutation("take"),
  complete: mutation("complete"),
  fail: mutation("fail"),
  heartbeat: mutation("heartbeat"),
  findTasks: makeFunctionReference<"query">("workers:findTasks"),
};

// Without the worker's own credential the thread's heartbeats are refused, and a working run loses its lease.
test("a machine's worker gives the heartbeat thread its token, and an owner's client its admin key", () => {
  const machine = organizationWorkerPlatform({
    JIVE_ORGANIZATION_URL: url,
    JIVE_ORGANIZATION_SITE_URL: "https://organization-site.example",
    JIVE_WORKER_MODULE: "workers",
    JIVE_ORG_SESSION_TOKEN: "jive_org_machine",
    JIVE_WORKER_ID: "one",
    JIVE_WORKFLOW: "w",
    JIVE_WORKFLOW_MODULE: "a-package",
    JIVE_COMPUTE_RESOURCE: "machines",
    JIVE_COMPUTE_STEP: Option.none(),
    JIVE_PLATFORM_VERSION: Option.none(),
  });
  const convex = new ConvexHttpClient(url, { logger: false });
  expect(machine.heartbeatTarget()).toEqual(Option.some({ url, heartbeat, sessionToken: "jive_org_machine" }));
  expect(new ConvexWorkflowPlatformClient(convex, functions, { adminKey: "a-key" }).heartbeatTarget()).toEqual(
    Option.some({ url, heartbeat, adminKey: "a-key" }),
  );
  expect(new ConvexWorkflowPlatformClient(convex, functions).heartbeatTarget()).toEqual(Option.some({ url, heartbeat }));
});
