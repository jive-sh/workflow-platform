import { authorizeWorkerFor, sessionFor } from "../sessions";
import { expect, test } from "bun:test";
import { componentsGeneric, defineSchema, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import type { ComponentApi } from "../../component/_generated/component";
import platformSchema from "../../component/schema";
import {
  TaskSchema,
  WORKER_ACCESS_DEFAULTS,
  Workflow,
  WorkflowComments,
  computeLauncherTables,
  workerFunctions,
  workerTables,
  type WorkerAccessInput,
} from "../../src";
import { modules } from "../component/modules";
import { workflowOf } from "../components";
import { jsonNull } from "../nulls";
import { workflowReferences } from "./workflow-references";

const done = function* () {
  return Workflow.outcome("done");
};

const commentAnswering = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "commentAnswering",
  task: TaskSchema.make({
    fields: Schema.Struct({ source: Schema.Literal("workflow-diagram"), comment: Schema.String, event: Schema.Literals(["comment", "reaction"]) }),
  }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 10 },
  events: {
    counted: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    task: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
  },
  steps: (step) => ({
    answer: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, services: [WorkflowComments.WorkflowComments] },
      run: done,
    }),
    tally: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], run: done }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "task" }, to: { step: "answer" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "answer", endState: "done" }, to: { end: "done" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "counted" }, to: { step: "tally" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "tally", endState: "done" }, to: { end: "done" } },
  ],
});

const reviewing = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "reviewing",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 10 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    review: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, services: [WorkflowComments.WorkflowComments] },
      run: done,
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "review" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "review", endState: "done" }, to: { end: "done" } },
  ],
});

const source = { name: "review-package", version: "1.0.0" };
const review = { workflow: reviewing.name, step: "review" };
const tally = { workflow: commentAnswering.name, step: "tally" };
const exact = { reviewing: source.version };
const take = makeFunctionReference<"mutation">("workers:take");
const create = makeFunctionReference<"mutation">("workflows:createTask");
const identity = {
  issuer: "https://api.jive.sh",
  subject: "device",
  organization: "acme",
  purpose: "work",
  device: "device",
  deviceName: "machine",
  workflows: [review.workflow, tally.workflow],
};

const offer = { steps: [review], leaseMs: 60_000, sessionToken: sessionFor(identity) };

async function fixture(requirePackageVersionFor: ReadonlyArray<string> = [review.workflow]) {
  const reads: Array<string> = [];
  const components: Record<string, object> = componentsGeneric();
  const access: WorkerAccessInput = {
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeWorkerFor("reviewing")),
    maybeWorkerWorkflows: Option.some({ work: identity.workflows, intake: [] }),
    organization: identity.organization,
    module: "workers",
    requirePackageVersionFor,
    maybeWorkerScopedPool: Option.none(),
    workflows: workflowReferences,
  };
  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workerFunctions(access),
    "./convex/workflows.ts": async () => ({
      register: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          await ctx.runMutation(workflowOf(components, reviewing.name).workflows.register, { graph: reviewing.graph, package: source });
          await ctx.runMutation(workflowOf(components, commentAnswering.name).workflows.register, { graph: commentAnswering.graph });
        },
      }),
      createTask: internalMutationGeneric({
        args: { workflow: v.string(), fields: v.any(), event: v.optional(v.string()) },
        handler: async (ctx, args) => ctx.runMutation(workflowOf(components, args.workflow).tasks.create, args),
      }),
      workflow: internalQueryGeneric({
        args: { workflow: v.string() },
        handler: async (ctx, args) => {
          reads.push(args.workflow);
          return ctx.runQuery(workflowOf(components, args.workflow).workflows.get, { workflow: args.workflow });
        },
      }),
      task: internalQueryGeneric({
        args: { workflow: v.string(), task: v.string() },
        handler: async (ctx, args) => ctx.runQuery(workflowOf(components, args.workflow).tasks.get, { task: args.task }),
      }),
      take: internalMutationGeneric({
        args: {
          worker: v.string(),
          steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
          leaseMs: v.number(),
        },
        handler: async (ctx, args) => {
          for (const workflow of new Set(args.steps.map((step) => step.workflow))) {
            const matching = args.steps.filter((step) => step.workflow === workflow);
            const maybeTaken = Option.fromNullOr(
              await ctx.runMutation(workflowOf(components, workflow).worker.take, { worker: args.worker, steps: matching, leaseMs: args.leaseMs }),
            );
            if (Option.isSome(maybeTaken)) return maybeTaken.value;
          }
          return;
        },
      }),
    }),
  });
  const component = app.registerComponent<ComponentApi>(review.workflow, platformSchema, modules);
  const comments = app.registerComponent<ComponentApi>(tally.workflow, platformSchema, modules);
  await app.mutation(makeFunctionReference<"mutation">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});
  const task = await app.mutation(create, { workflow: review.workflow, fields: { name: "queued" } });
  const worker = app;
  const runs = () => app.run((ctx) => ctx.db.query("workerRuns").withIndex("by_creation_time").take(256));
  return { app, component, comments, worker, task, reads, runs };
}

test("only the exact registered package version can start a run, and a refusal leaves the task queued", async () => {
  const { app, worker, task, runs } = await fixture();
  const registered = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String, package: Schema.Unknown }))(
    await app.query(makeFunctionReference<"query">("workflows:workflow"), { workflow: review.workflow }),
  );
  expect(registered.package).toEqual(source);
  expect(await worker.mutation(take, offer)).toEqual(jsonNull);
  for (const packageVersions of [{}, { [source.name]: source.version }, { reviewing: registered.version }, { reviewing: "0.9.0" }, { reviewing: "1.0.1" }]) {
    expect(await worker.mutation(take, { ...offer, packageVersions })).toEqual(jsonNull);
  }
  expect(await runs()).toEqual([]);
  expect(await app.query(makeFunctionReference<"query">("workflows:task"), { workflow: review.workflow, task })).toMatchObject({ stepRuns: [] });
  const taken: unknown = await worker.mutation(take, { ...offer, packageVersions: exact, worker: "someone-else" });
  const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(taken);
  expect(taken).toMatchObject({ ...review, task: { id: task } });
  expect(await runs()).toMatchObject([{ device: identity.device, run, task }]);
});

test("a take sees a changed registration in the same transaction, including removal of provenance", async () => {
  const { worker, component, task } = await fixture();
  const next = { ...source, version: "2.0.0" };
  const taken = await worker.run(async (ctx) => {
    await ctx.runMutation(component.workflows.register, { graph: reviewing.graph });
    expect(await ctx.runMutation(take, { ...offer, packageVersions: exact })).toEqual(jsonNull);
    await ctx.runMutation(component.workflows.register, { graph: reviewing.graph, package: next });
    expect(await ctx.runMutation(take, { ...offer, packageVersions: exact })).toEqual(jsonNull);
    return ctx.runMutation(take, { ...offer, packageVersions: { reviewing: next.version } });
  });
  expect(taken).toMatchObject({ ...review, task: { id: task } });
});

test("mixed offers keep unrestricted work for old and new workers and read each requested gated workflow once", async () => {
  const { app, worker, task, reads } = await fixture([review.workflow, "unrequested"]);
  const mixed = { ...offer, steps: [review, review, tally] };
  for (const request of [mixed, { ...mixed, packageVersions: { reviewing: "old", commentAnswering: "unrelated", unrequested: "extra" } }]) {
    const id = await app.mutation(create, { workflow: tally.workflow, fields: { source: "workflow-diagram", comment: "one", event: "comment" } });
    expect(await worker.mutation(take, request)).toMatchObject({ ...tally, task: { id } });
  }
  expect(reads).toEqual([review.workflow]);
  expect(await worker.mutation(take, { ...offer, packageVersions: exact })).toMatchObject({ task: { id: task } });
});

test("two version checks in one request admit only the workflow with a matching package", async () => {
  const { app, comments, worker, task, reads } = await fixture(identity.workflows);
  await app.mutation(comments.workflows.register, { graph: commentAnswering.graph, package: { name: "comment-package", version: "2.0.0" } });
  const request = { ...offer, steps: [review, tally], packageVersions: { reviewing: "2.0.0", commentAnswering: "2.0.0" } };
  const id = await app.mutation(create, { workflow: tally.workflow, fields: { source: "workflow-diagram", comment: "two", event: "comment" } });
  expect(await worker.mutation(take, request)).toMatchObject({ ...tally, task: { id } });
  expect(reads).toEqual([review.workflow, tally.workflow]);
  expect(await worker.mutation(take, { ...request, packageVersions: exact })).toMatchObject({ ...review, task: { id: task } });
});

test("a request checks every authorization and lease before looking up even an allowed workflow", async () => {
  const { app, reads, runs } = await fixture([review.workflow, tally.workflow]);
  const request = { ...offer, steps: [review, tally], packageVersions: exact };
  await expect(app.mutation(take, { ...request, steps: [review, { workflow: "outside", step: "write" }] })).rejects.toThrow("token");
  for (const change of [{ purpose: "intake" }, { organization: "other" }]) {
    await expect(app.mutation(take, { ...request, sessionToken: sessionFor({ ...identity, ...change }) })).rejects.toThrow(
      "This worker's token doesn't allow this.",
    );
  }
  await expect(app.mutation(take, { ...request, leaseMs: 1 })).rejects.toThrow("a lease");
  await expect(app.mutation(take, { ...request, sessionToken: sessionFor({ ...identity, device: "compute:forged" }) })).rejects.toThrow("token");
  expect(reads).toEqual([]);
  expect(await runs()).toEqual([]);
});

test("an empty opt-in list leaves legacy claims unchanged without reading registration", async () => {
  const { worker, task, reads } = await fixture([]);
  expect(await worker.mutation(take, offer)).toMatchObject({ task: { id: task } });
  expect(reads).toEqual([]);
});
