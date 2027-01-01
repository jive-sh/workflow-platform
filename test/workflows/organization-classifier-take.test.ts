import { describe, expect, test } from "bun:test";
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
} from "../../src";
import { STATED_PLATFORM_VERSION_KEY } from "../../src/platform-version";
import { modules } from "../component/modules";
import { nulls } from "../nulls";
import { authorizeWorkerFor, sessionFor } from "../sessions";
import { machine } from "../worker-access/worker-server";
import { workflowReferences } from "../worker-access/workflow-references";
import { BOUND, functionsOf, graphOf, member, NULL, ORGANIZATION, RESOURCES, review, SERVER, type Server } from "./workflow-server";

/**
 * A step whose writer is a member's machine's own and whose classifier the organization binds to its connection, taken
 * through `workers:take` as a signed-in machine takes it: which workers are given it, what its run is bound to, and what
 * the run may reach of the classifier.
 */
const workflow = review.name;
const source = Option.getOrThrow(review.package);
const declared = (name: string) => Option.getOrThrow(Record.get(RESOURCES, name));
const WRITER = { resource: "opus", model: "big" };
const JUDGE = { resource: "judge", model: "jev" };
/** The organization declares the writer the worker's and the classifier its own, which it binds to `models:a1`. */
const MIXED: Server = {
  ...SERVER,
  resources: { opus: declared("opus"), judge: declared("judge") },
  lists: ["opus", "judge"],
  workerModels: ["opus"],
  groups: { writer: { kind: "agent", choices: [WRITER] }, judging: { kind: "decision", choices: [JUDGE] } },
  maybeGroup: Option.some("writer"),
};
const writer = { ...machine, subject: member.subject };
const offerOf = (choice: { readonly resource: string; readonly model: string }, connector: string) => ({ ...choice, workflow, connector, available: true });
const WRITER_OFFER = offerOf(WRITER, "First");
const steps = [{ workflow, step: "write" }];
const pollOf = (packageVersions: Readonly<Record<string, string>>, modelOffers: ReadonlyArray<object> = [WRITER_OFFER]) => ({
  leaseMs: 120_000,
  steps,
  modelGroups: true,
  packageVersions: { [workflow]: source.version, ...packageVersions },
  modelOffers,
});
const stating = (version: string) => ({ [STATED_PLATFORM_VERSION_KEY]: version });
const Taken = Schema.Struct({ run: Schema.String, resources: Schema.Record(Schema.String, Schema.Unknown) });

/** The organization's server, with the bindings the organization made: the classifier's to `models:a1`, unless a test says otherwise. */
const organization = async (server: Server, bindings: ReadonlyArray<typeof BOUND.judge> = [BOUND.judge]) => {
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
  const app = convexTest(defineSchema({ ...resourceTables, ...workerTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workers,
    "./convex/workflows.ts": async () => functionsOf(server),
  });
  const component = app.registerComponent<ComponentApi>(workflow, schema, modules);
  await app.mutation(component.workflows.register, { graph: graphOf(server), package: source });
  await app.finishAllScheduledFunctions(() => {});
  await app.run(async ({ db }) => {
    for (const row of bindings) await db.insert("resourceBindings", row);
  });
  await app.mutation(component.tasks.create, { workflow, fields: {} });
  const sessionToken = sessionFor(writer);
  const take = (args: object) => app.mutation(makeFunctionReference<"mutation">("workers:take"), { sessionToken, ...args });
  const reach = (run: string, args: object) =>
    app.query(makeFunctionReference<"query">("workflows:resourceOfRun"), { workflow, step: "write", resource: "judge", run, ...args });
  const groups = () => app.query(makeFunctionReference<"query">("workflows:modelGroups"), { workflow, sessionToken: sessionFor(member) });
  const runs = () => app.query(component.steps.stepRuns, { workflow, step: "write", paginationOpts: { numItems: 10, ...nulls("cursor") } });
  return { take, reach, groups, runs };
};

describe("a local writer beside the organization's classifier", () => {
  test("is given to a worker that states a platform version that runs it, bound to the organization's classifier", async () => {
    const { take, reach } = await organization(MIXED);
    const taken = Schema.decodeUnknownSync(Taken)(await take(pollOf(stating("8.4.0"))));
    expect(taken.resources).toEqual({
      opus: { provider: "agentic", type: "generative-inference", connection: "worker", instance: "big" },
      judge: { provider: "classifier", type: "classifier", connection: "models:a1", instance: "jev" },
    });
    const { workflow: _workflow, resource: _resource, ...jev } = BOUND.judge;
    expect(await reach(taken.run, {})).toEqual({ status: "bound", bound: jev, model: "jev" });
    expect(await reach(taken.run, { generation: true })).toMatchObject({ status: "refused" });
  });

  // An 8.1.1 worker states no version; one of 8.2 states one before the release. Either would refuse the run, and its refusal would be a try.
  test.each([
    { name: "states no platform version", packageVersions: {} },
    { name: "states one before the release that runs it", packageVersions: stating("8.3.0") },
    { name: "states one it can't read", packageVersions: stating("next") },
  ])("is given to no worker that $name, and its task waits with no run", async ({ packageVersions }) => {
    const { take, runs } = await organization(MIXED);
    expect(await take(pollOf(packageVersions))).toEqual(NULL);
    expect(await runs()).toMatchObject({ page: [] });
    expect(await take(pollOf(stating("8.4.0")))).toMatchObject({ step: "write" });
  });

  test.each([
    { name: "the organization bound the classifier to nothing", server: MIXED, bindings: [] },
    { name: "the classifier's model has no room", server: { ...MIXED, capacity: () => ({ available: false }) }, bindings: [BOUND.judge] },
    { name: "the classifier is bound to a model the workflow doesn't choose", server: MIXED, bindings: [{ ...BOUND.judge, instance: "other" }] },
  ])("is given to no worker when $name", async ({ server, bindings }) => {
    const { take } = await organization(server, bindings);
    expect(await take(pollOf(stating("8.4.0")))).toEqual(NULL);
  });

  test("is never the worker's classifier, even one it offers, and the page shows the organization's", async () => {
    const { take, groups } = await organization(MIXED);
    const taken = Schema.decodeUnknownSync(Taken)(await take(pollOf(stating("8.4.0"), [WRITER_OFFER, offerOf(JUDGE, "Laptop Jev")])));
    expect(Record.get(taken.resources, "judge")).toEqual(Option.some({ provider: "classifier", type: "classifier", connection: "models:a1", instance: "jev" }));
    const shown = JSON.stringify(await groups());
    expect(shown).not.toContain("Laptop Jev");
    expect(await groups()).toMatchObject({ judging: { active: 0, choices: [{ connector: "The claude", icon: "claude" }] } });
  });
});

describe("a classifier the organization declares the worker's", () => {
  const LOCAL: Server = { ...MIXED, workerModels: ["opus", "judge"] };
  /** The same, with a second model the workflow chooses for the classifier, so the worker can offer two. */
  const TWO_JUDGES: Server = { ...LOCAL, groups: { ...LOCAL.groups, judging: { kind: "decision", choices: [JUDGE, { ...JUDGE, model: "jev-2" }] } } };

  test("is still taken from the worker that offers it once, whatever version it states", async () => {
    for (const packageVersions of [{}, stating("8.4.0")]) {
      const { take } = await organization(LOCAL);
      const taken = Schema.decodeUnknownSync(Taken)(await take(pollOf(packageVersions, [WRITER_OFFER, offerOf(JUDGE, "Laptop Jev")])));
      expect(Record.get(taken.resources, "judge")).toEqual(Option.some({ provider: "classifier", type: "classifier", connection: "worker", instance: "jev" }));
    }
  });

  test.each([
    { name: "doesn't offer it", offers: [WRITER_OFFER] },
    { name: "offers it twice", offers: [WRITER_OFFER, offerOf(JUDGE, "Laptop Jev"), offerOf({ ...JUDGE, model: "jev-2" }, "Laptop Jev")] },
    { name: "says it is unavailable", offers: [WRITER_OFFER, { ...offerOf(JUDGE, "Laptop Jev"), available: false }] },
  ])("never falls back to the organization's binding of it when the worker $name", async ({ offers }) => {
    const { take } = await organization(TWO_JUDGES);
    expect(await take(pollOf(stating("8.4.0"), offers))).toEqual(NULL);
  });
});
