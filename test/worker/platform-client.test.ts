import { expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Effect, Option, Schema } from "effect";
import { PLATFORM_VERSION, STATED_PLATFORM_VERSION_KEY } from "../../src/platform-version";
import { organizationWorkerPlatform } from "../../worker/compute-worker";
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS } from "../../worker/platform-client";
import { answerFetch } from "../fetch";
import { jsonNull } from "../nulls";
import { nth } from "../present";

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

const Sent = Schema.fromJsonString(Schema.Struct({ args: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]) }));

test("a signed-in machine's take states its platform version beside its workflows' versions, and a refresh or an admin's take doesn't", async () => {
  const sent: Array<Readonly<Record<string, unknown>>> = [];
  answerFetch(async (request) => {
    sent.push(nth(Schema.decodeSync(Sent)(await request.text()).args, 0));
    return Response.json({ status: "success", value: jsonNull, logLines: [] });
  });
  const convex = new ConvexHttpClient(url, { logger: false });
  const take = { worker: "laptop", steps: [{ workflow: "review", step: "write" }], leaseMs: 60_000, packageVersions: { review: "1.0.0" } };
  const refresh = { ...take, steps: [], reportOnly: { workflow: "review", run: "r1", observedAt: 1 } };
  const machine = new ConvexWorkflowPlatformClient(convex, functions, { sessionToken: "jive_org_machine" });
  const owner = new ConvexWorkflowPlatformClient(convex, functions, { adminKey: "a-key" });
  for (const input of [take, { ...take, packageVersions: {} }, refresh]) await Effect.runPromise(Effect.gen(() => machine.takeNext(input)));
  await Effect.runPromise(Effect.gen(() => owner.takeNext(take)));
  expect(sent.map((args) => args["packageVersions"])).toEqual([
    { review: "1.0.0", [STATED_PLATFORM_VERSION_KEY]: PLATFORM_VERSION },
    { [STATED_PLATFORM_VERSION_KEY]: PLATFORM_VERSION },
    { review: "1.0.0" },
    { review: "1.0.0" },
  ]);
});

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
