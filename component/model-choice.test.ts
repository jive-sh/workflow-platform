import { expect, test } from "bun:test";
import { Option } from "effect";
import { convexTest } from "convex-test";
import { lineIdOf, type WorkflowGraph } from "../src/graph";
import { api } from "./_generated/api";
import { optionalField } from "../src/optional-field";
import type { Doc } from "./_generated/dataModel";
import schema from "./schema";
import { nulls } from "../src/testing/nulls";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const workflow = "review";
const primary = { model: "writer", resource: "primary", connector: "First" };
const backup = { ...primary, resource: "backup", connector: "Second" };
const judge = { model: "jev", resource: "judge", connector: "Reviewer" };
const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
const resources = { primary: generation, backup: generation, judge: { provider: "classifier", type: "classifier", permissions: ["classify"] } };
const modelGroups: NonNullable<WorkflowGraph["modelGroups"]> = {
  writing: { kind: "agent", choices: [primary, backup].map(({ resource, model }) => ({ resource, model })) },
  checking: { kind: "decision", choices: [{ resource: judge.resource, model: judge.model }] },
};
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  resources,
  modelGroups,
  steps: [
    {
      id: "write",
      kind: "agent",
      modelGroup: "writing",
      access: { services: ["AgentRunner"], resources: ["primary", "backup"] },
      endStates: ["written"],
      retries: { limit: 3, delayMs: 0, giveUp: "written" },
    },
    {
      id: "check",
      kind: "code",
      modelGroup: "checking",
      access: { services: ["Resources"], resources: ["judge"] },
      activity: { kind: "decision", title: "Check", description: "Check the draft" },
      endStates: ["done"],
    },
  ],
  endStates: ["done"],
  lines: (
    [
      { from: { event: "arrive" }, to: { step: "write" } },
      { from: { step: "write", endState: "written" }, to: { step: "check" } },
      { from: { step: "check", endState: "done" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 1, cpu: 1 },
};

const fixture = async (definition = graph) => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph: definition });
  const task = await t.mutation(api.tasks.create, { workflow, fields: {} });
  const offer = (step: string, maybeModelChoice: Option.Option<typeof primary>) =>
    t.mutation(api.worker.take, { worker: "worker", leaseMs: 60_000, steps: [{ workflow, step, ...optionalField("modelChoice", maybeModelChoice) }] });
  const take = (step: string, modelChoice: typeof primary) => offer(step, Option.some(modelChoice));
  return { t, take, takeWithoutChoice: (step: string) => offer(step, Option.none()), task };
};

/** The choice each run was taken with. */
const choicesOf = (runs: ReadonlyArray<Pick<Doc<"stepRuns">, "modelChoice">>) => runs.map((run) => Option.fromUndefinedOr(run.modelChoice));

test("no claim or budget is consumed by a missing, mismatched or unauthorized model choice", async () => {
  const { t, take, takeWithoutChoice, task } = await fixture({ ...graph, resources: { ...resources, primary: { ...generation, permissions: [] } } });
  expect(Option.fromNullOr(await takeWithoutChoice("write"))).toEqual(Option.none());
  for (const choice of [primary, judge, { ...backup, model: "other" }, { ...backup, connector: " " }, { ...backup, connector: "/private/account" }]) {
    expect(Option.fromNullOr(await take("write", choice))).toEqual(Option.none());
  }
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(api.tasks.get, { task }))).stepRuns).toEqual([]);
  expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await take("write", backup))).modelChoice)).toEqual(Option.some(backup));
});

test("a retry can return to the first account, a decision uses its own group, and later edits preserve history", async () => {
  const { t, take, task } = await fixture();
  const attempt = Option.getOrThrow(Option.fromNullOr(await take("write", backup)));
  expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await t.query(api.worker.runOf, { run: attempt.run }))).modelChoice)).toEqual(
    Option.some(backup),
  );
  await t.mutation(api.worker.fail, { run: attempt.run, error: "retry" });
  const retry = Option.getOrThrow(Option.fromNullOr(await take("write", primary)));
  await t.mutation(api.worker.complete, { workflow, run: retry.run, endState: "written" });
  expect(Option.fromNullOr(await take("check", primary))).toEqual(Option.none());
  const check = Option.getOrThrow(Option.fromNullOr(await take("check", judge)));
  await t.mutation(api.worker.complete, { workflow, run: check.run, endState: "done" });
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      modelGroups: { ...modelGroups, writing: { kind: "agent", choices: [{ resource: "primary", model: "new" }] } },
    },
  });
  expect(choicesOf(Option.getOrThrow(Option.fromNullOr(await t.query(api.tasks.get, { task }))).stepRuns)).toEqual([backup, primary, judge].map(Option.some));
  const runs = await t.query(api.steps.stepRuns, { workflow, step: "write", paginationOpts: { numItems: 5, ...nulls("cursor") } });
  expect(choicesOf(runs.page)).toEqual([primary, backup].map(Option.some));
});

test("one query reads the latest model choices across steps without exposing task or worker details", async () => {
  const { t, take } = await fixture();
  const first = Option.getOrThrow(Option.fromNullOr(await take("write", backup)));
  await t.mutation(api.worker.fail, { run: first.run, error: "retry" });
  const retry = Option.getOrThrow(Option.fromNullOr(await take("write", primary)));
  await t.mutation(api.worker.complete, { workflow, run: retry.run, endState: "written" });
  await take("check", judge);
  const [writing, checking] = await t.query(async (ctx) => {
    const recent = (step: string) => ctx.runQuery(api.steps.recentRuns, { workflow, step, limit: 10 });
    return [await recent("write"), await recent("check")] as const;
  });
  expect(writing).toEqual([
    { status: "ended", endedAt: expect.any(Number), endState: "written", modelChoice: primary },
    { status: "failed", endedAt: expect.any(Number), error: "retry", modelChoice: backup },
  ]);
  expect(checking).toEqual([{ status: "running", modelChoice: judge }]);
  const recent = (limit: number, name = workflow) => t.query(api.steps.recentRuns, { workflow: name, step: "write", limit });
  expect(await recent(1)).toEqual(writing.slice(0, 1));
  expect(await recent(10, "other")).toEqual([]);
  for (const limit of [-1, 0, 1.5, 11]) await expect(recent(limit)).rejects.toThrow("integer from 1 to 10");
});

test("expired leases cannot authorize another inference call or be revived by a late heartbeat", async () => {
  const { t, take } = await fixture();
  const { run } = Option.getOrThrow(Option.fromNullOr(await take("write", primary)));
  await t.run(async (ctx) => {
    const lease = Option.getOrThrow(
      Option.fromNullOr(
        await ctx.db
          .query("leases")
          .withIndex("by_run", (q) => q.eq("run", run))
          .unique(),
      ),
    );
    await ctx.db.patch(lease._id, { expiresAt: 0 });
  });
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(api.worker.runOf, { run }))).status).toBe("expired");
  await expect(t.mutation(api.worker.heartbeat, { run, leaseMs: 60_000 })).rejects.toThrow("expired");
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(api.worker.runOf, { run }))).status).toBe("expired");
});

test("a legacy claim keeps its original heartbeat and run detail contract", async () => {
  const { modelGroups: _groups, ...legacy } = graph;
  const { t, takeWithoutChoice } = await fixture({ ...legacy, steps: legacy.steps.map(({ modelGroup: _group, ...step }) => step) });
  const { run } = Option.getOrThrow(Option.fromNullOr(await takeWithoutChoice("write")));
  await t.run(async (ctx) => {
    const lease = Option.getOrThrow(
      Option.fromNullOr(
        await ctx.db
          .query("leases")
          .withIndex("by_run", (q) => q.eq("run", run))
          .unique(),
      ),
    );
    await ctx.db.patch(lease._id, { expiresAt: 0 });
  });
  await t.mutation(api.worker.heartbeat, { run, leaseMs: 60_000 });
  const detail = Option.getOrThrow(Option.fromNullOr(await t.query(api.worker.runOf, { run })));
  expect(detail.status).toBe("running");
  expect(detail).not.toHaveProperty("modelChoice");
  expect(await t.query(api.steps.recentRuns, { workflow, step: "write", limit: 1 })).toEqual([{ status: "running" }]);
});

test.each([{ throughEnd: false }, { throughEnd: true }])(
  "a draining worker can resume and finish but cannot start intake (throughEnd=$throughEnd)",
  async ({ throughEnd }) => {
    const entry = { from: { event: "arrive" }, to: { end: "ready" } };
    const next = { from: { end: "ready" }, to: { step: "write" } };
    const legacy: WorkflowGraph = {
      name: workflow,
      events: graph.events,
      budgets: graph.budgets,
      steps: [
        { id: "write", kind: "code", endStates: ["written"] },
        { id: "check", kind: "code", endStates: ["done"] },
      ],
      endStates: throughEnd ? ["ready", "done"] : ["done"],
      lines: throughEnd ? [...[entry, next].map((line) => ({ ...line, id: lineIdOf(line) })), ...graph.lines.slice(1)] : graph.lines,
    };
    const { t, task } = await fixture(legacy);
    const steps = ["write", "check"].map((step) => ({ workflow, step, drainOnly: true }));
    const oldest = () => t.mutation(api.worker.oldestTakeable, { steps });
    const drain = () => t.mutation(api.worker.take, { worker: "old", steps, leaseMs: 60_000 });
    expect(Option.fromNullOr(await oldest())).toEqual(Option.none());
    expect(Option.fromNullOr(await drain())).toEqual(Option.none());
    const interrupted = await t.mutation(api.tasks.create, { workflow, fields: {} });
    await t.run(async (ctx) => {
      const flow = Option.getOrThrow(
        Option.fromNullOr(
          await ctx.db
            .query("flows")
            .withIndex("by_task_started_by", (q) => q.eq("task", interrupted))
            .unique(),
        ),
      );
      await ctx.db.patch(flow._id, { place: "step:write", resumeFrom: { step: "write", place: flow.place } });
    });
    expect(Option.fromNullOr(await oldest())).not.toEqual(Option.none());
    const resumed = Option.getOrThrow(Option.fromNullOr(await drain()));
    expect(resumed.task.id).toBe(interrupted);
    await t.mutation(api.worker.complete, { workflow, run: resumed.run, endState: "written" });
    expect(Option.fromNullOr(await oldest())).not.toEqual(Option.none());
    const downstream = Option.getOrThrow(Option.fromNullOr(await drain()));
    expect(downstream).toMatchObject({ step: "check", task: { id: interrupted } });
    await t.mutation(api.worker.complete, { workflow, run: downstream.run, endState: "done" });
    expect(Option.fromNullOr(await oldest())).toEqual(Option.none());
    expect(Option.fromNullOr(await drain())).toEqual(Option.none());
    const fresh = Option.getOrThrow(
      Option.fromNullOr(await t.mutation(api.worker.take, { worker: "new", steps: [{ workflow, step: "write" }], leaseMs: 60_000 })),
    );
    expect(fresh.task.id).toBe(task);
  },
);
