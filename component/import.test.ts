import { expect, setSystemTime, test } from "bun:test";
import { Option } from "effect";
import { defineSchema } from "convex/server";
import { convexTest, defineTestApp, type ComponentRegistration } from "convex-test";
import { lineIdOf, noSpend, nothingUsed, type WorkflowGraph } from "../src/graph";
import { taskMigration } from "../src/migration";
import type { ComponentApi } from "./_generated/component";
import schema from "./schema";
import { nulls } from "../src/testing/nulls";
import { api } from "./_generated/api";
import { itemOf, nth } from "../src/testing/present";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const register: ComponentRegistration<ComponentApi> = (t, name) => t.registerComponent(name, schema, modules);
const app = defineTestApp({ schema: defineSchema({}), components: { review: { register } } });
const component = app.components.review;
const workflow = "review";
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: (
    [
      { from: { event: "arrive" }, to: { step: "check" } },
      { from: { step: "check", endState: "ok" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
  inProgress: { limit: 1 },
};
const snapshot = {
  workflow,
  sourceId: "archive/01",
  fields: { key: "01", value: false },
  startedBy: "arrive",
  at: { end: "done" },
  enteredAt: 30,
  createdAt: 5,
  notes: [
    { at: 20, note: "second", step: "check" },
    { at: 10, note: "first" },
    { at: 20, note: "third" },
  ],
};

async function fixture(definition = graph) {
  const binding = { workflow, id: "", version: "", generation: 0 };
  const migrate = taskMigration(component, binding);
  const deployment = app.defineModules({ migration: { migrate } });
  const t = deployment.createTest();
  await t.mutation(component.workflows.register, { graph: definition, paused: true });
  Object.assign(binding, await t.query(component.tasks.migrationOwner, { workflow }));
  const load = deployment.internal.migration.migrate;
  return { t, load, migrate, binding };
}

test("legacy activity counts 3,162 attempts by task without rescanning every admission", async () => {
  const t = convexTest(schema, modules);
  const tick = { from: { event: "tick" }, to: { step: "requeueDue" } };
  const checked = { from: { step: "check", endState: "ok" }, to: { end: "checked" } };
  const done = { from: { step: "requeueDue", endState: "ok" }, to: { end: "done" } };
  const timer = lineIdOf(tick);
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      events: [...graph.events, { id: "tick", kind: "timer", everyMs: 900_000, fields: {} }],
      steps: [...graph.steps, { id: "requeueDue", kind: "code", endStates: ["ok"] }],
      endStates: ["done", "checked"],
      lines: [nth(graph.lines, 0), { ...tick, id: timer }, { ...checked, id: lineIdOf(checked) }, { ...done, id: lineIdOf(done) }],
    },
    paused: true,
  });
  const edge = nth(graph.lines, 0).id;
  const now = Date.now();
  const endedAt = now + 30_000;
  // 1,045 timer calls across 950 tasks, 2,117 other calls across 1,230 tasks.
  const total = 950 + 1230;
  for (let batch = 0; batch < total; batch += 250) {
    await t.run(async (ctx) => {
      for (let i = batch; i < Math.min(batch + 250, total); i++) {
        const timerTask = i < 950;
        const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
        const flow = await ctx.db.insert("flows", {
          workflow,
          task,
          startedBy: timerTask ? "tick" : "arrive",
          place: timerTask ? "end:done" : "end:checked",
          enteredAt: endedAt,
        });
        const calls = (timerTask ? i < 95 : i - 950 < 887) ? 2 : 1;
        for (let call = 1; call <= calls; call++) {
          await ctx.db.insert("stepRuns", {
            workflow,
            task,
            flow,
            step: timerTask ? "requeueDue" : "check",
            budget: "cpu",
            status: call === calls ? "ended" : "failed",
            call,
            version: "legacy",
            startedAt: now + call * 1000,
            endedAt: call === calls ? endedAt : now + 1500,
            takenFrom: { place: "line:" + (timerTask ? timer : edge), enteredAt: now },
            spend: noSpend,
            used: nothingUsed,
            files: [],
            transcripts: [],
          });
        }
      }
    });
  }
  for (let i = 0; i < 3; i++) await t.mutation(api.tasks.create, { workflow, fields: {} });
  await t.run(async (ctx) => {
    const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
    await ctx.db.insert("flows", { workflow, task, startedBy: "tick", place: "line:" + timer, enteredAt: now });
  });
  const result = await t.query(api.steps.activityRuntime, { workflow, asOf: endedAt });
  expect(Option.getOrThrow(Option.fromNullOr(itemOf(result.edges, edge).queued))).toHaveLength(3);
  expect(Option.getOrThrow(Option.fromNullOr(itemOf(result.edges, timer).queued))).toHaveLength(1);
  expect(Option.fromNullOr(itemOf(result.steps, "check").running)).toEqual(Option.some([]));
  for (const hours of [1, 24, 168] as const) {
    expect(result.workflow.windows[hours]).toMatchObject({ count: total + 4, completed: total });
    expect(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(result.ends)), "checked").windows[hours].completed)).toEqual(Option.some(1230));
    expect(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(result.ends)), "done").windows[hours].completed)).toEqual(Option.some(950));
    expect(
      Option.getOrThrow(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(result.ends)), "done").windows[hours].time)).total,
    ).toBeGreaterThan(0);
    expect(Option.fromNullOr(itemOf(result.steps, "check").windows[hours].completed)).toEqual(Option.some(1230));
    expect(Option.fromNullOr(itemOf(result.steps, "requeueDue").windows[hours].completed)).toEqual(Option.some(950));
    expect(Option.fromNullOr(itemOf(result.edges, edge).windows[hours].count)).toEqual(Option.some(1233));
    expect(Option.fromNullOr(itemOf(result.edges, timer).windows[hours].count)).toEqual(Option.some(951));
    expect(Option.fromNullishOr(itemOf(result.steps, "check").windows[hours].finishedThrough)).toEqual(Option.some(1230));
    expect(Option.fromNullishOr(itemOf(result.edges, timer).windows[hours].finishedThrough)).toEqual(Option.some(950));
  }
  // The attempt payload budget cannot invalidate complete flow measurements.
  await t.run(async (ctx) => {
    for (const run of await ctx.db.query("stepRuns").take(10)) {
      await ctx.db.patch(run._id, { note: "x".repeat(850_000) });
    }
  });
  const limited = await t.query(api.steps.activityRuntime, { workflow, asOf: endedAt });
  expect(Option.getOrThrow(Option.fromNullOr(itemOf(limited.edges, edge).queued))).toHaveLength(3);
  expect(Option.getOrThrow(Option.fromNullOr(itemOf(limited.edges, timer).queued))).toHaveLength(1);
  expect(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(limited.ends)), "checked").windows[168].completed)).toEqual(Option.some(1230));
  expect(Option.getOrThrow(Option.fromNullOr(limited.workflow.windows[168].completed))).toBe(total);
  expect(Option.fromNullOr(itemOf(limited.steps, "check").windows[168].completed)).toEqual(Option.none());
  expect(Option.fromNullishOr(itemOf(limited.steps, "check").windows[168].finishedThrough)).toEqual(Option.none());
  expect(Option.fromNullishOr(itemOf(limited.edges, edge).windows[168].finishedThrough)).toEqual(Option.none());
  expect(Option.fromNullOr(limited.workflow.windows[168].wait)).toEqual(Option.none());
});

test("Finished keeps 836 finished histories when 7,260 attempts exceed the shared byte budget", async () => {
  const t = convexTest(schema, modules);
  const next = { from: { step: "check", endState: "draft" }, to: { step: "draft" } };
  const terminal = { from: { step: "draft", endState: "ok" }, to: { end: "done" } };
  const input = nth(graph.lines, 0).id;
  const downstream = lineIdOf(next);
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      steps: [
        { id: "check", kind: "code", endStates: ["ok", "draft"] },
        { id: "draft", kind: "code", endStates: ["ok"] },
      ],
      lines: [...graph.lines, { ...next, id: downstream }, { ...terminal, id: lineIdOf(terminal) }],
    },
    paused: true,
  });
  const hour = 3_600_000;
  const asOf = Date.now();
  // 89 waiting tasks with 72 calls each. Only the first two are still at intake.
  // 836 finished tasks have 16 retries, all in the last week. No finishes in the last hour.
  const waiting = 89,
    finished = 836;
  const note = "x".repeat(1536);
  for (let batch = 0; batch < waiting + finished; batch += 20) {
    await t.run(async (ctx) => {
      for (let i = batch; i < Math.min(batch + 20, waiting + finished); i++) {
        const live = i < waiting;
        const drafting = live && i >= 2;
        const end = asOf - (live ? 48 : i - waiting < 9 ? 2 : 25) * hour;
        const calls = live ? 72 : i - waiting < 16 ? 2 : 1;
        const admittedAt = end - calls * 100;
        const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
        const flow = await ctx.db.insert("flows", {
          workflow,
          task,
          startedBy: "arrive",
          admittedAt,
          place: live ? "line:" + (drafting ? downstream : input) : "end:done",
          enteredAt: live ? admittedAt + (drafting ? 100 : 0) : end,
        });
        for (let call = 1; call <= calls; call++) {
          const draft = drafting && call > 1;
          const complete = (drafting && call === 1) || (!live && call === calls);
          const endedAt = admittedAt + call * 100;
          await ctx.db.insert("stepRuns", {
            workflow,
            task,
            flow,
            step: draft ? "draft" : "check",
            budget: "cpu",
            call: draft ? call - 1 : call,
            version: "legacy",
            startedAt: endedAt - 90,
            endedAt,
            takenFrom: { place: "line:" + (draft ? downstream : input), enteredAt: admittedAt + (draft ? 100 : 0) },
            ...(complete ? { status: "ended" as const, endState: live ? "draft" : "ok" } : { status: "failed" as const, note }),
            spend: noSpend,
            used: { ...nothingUsed, ownCpuSeconds: 1 },
            files: [],
            transcripts: [],
          });
        }
      }
    });
  }
  const result = await t.query(api.steps.activityRuntime, { workflow, asOf });
  expect(Option.fromUndefinedOr(result.workflow.queuedCount)).toEqual(Option.some(89));
  expect(Option.fromNullOr(result.workflow.running)).toEqual(Option.some([]));
  expect(Option.getOrThrow(Option.fromNullOr(itemOf(result.edges, input).queued))).toHaveLength(2);
  expect(Option.fromUndefinedOr(itemOf(result.edges, downstream).queuedCount)).toEqual(Option.some(87));
  for (const [hours, count, retries] of [
    [1, 0, 0],
    [24, 9, 9],
    [168, 836, 16],
  ] as const) {
    expect(Option.getOrThrow(Option.fromNullOr(result.workflow.windows[hours].completed))).toBe(count);
    expect(Option.getOrThrow(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(result.ends)), "done").windows[hours].completed))).toBe(count);
    for (const place of [itemOf(result.steps, "check"), itemOf(result.edges, input)]) {
      expect(place.windows[hours]).toMatchObject({
        ...nulls("count", "completed"),
        finishedThrough: count,
        ...(count ? { cpu: { average: (1000 * (count + retries)) / count }, time: { average: (90 * count + 100 * retries) / count } } : nulls("cpu", "time")),
      });
    }
    for (const place of [itemOf(result.steps, "draft"), itemOf(result.edges, downstream)]) {
      expect(place.windows[hours]).toMatchObject({ finishedThrough: 0, ...nulls("time", "cpu") });
    }
  }
}, 30_000);

test("a partial retry history invalidates only windows containing that finish", async () => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph, paused: true });
  const asOf = Date.now(),
    edge = nth(graph.lines, 0).id;
  await t.run(async (ctx) => {
    for (const age of [25, 2]) {
      const end = asOf - age * 3_600_000;
      const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
      const flow = await ctx.db.insert("flows", {
        workflow,
        task,
        startedBy: "arrive",
        admittedAt: end - 100,
        place: "end:done",
        enteredAt: end,
      });
      const calls = age === 25 ? 10 : 1;
      for (let call = 1; call <= calls; call++) {
        const endedAt = end - (calls - call) * 10;
        await ctx.db.insert("stepRuns", {
          workflow,
          task,
          flow,
          step: "check",
          budget: "cpu",
          call,
          version: "legacy",
          startedAt: endedAt - 5,
          endedAt,
          status: call === calls ? "ended" : "failed",
          takenFrom: { place: "line:" + edge, enteredAt: end - 100 },
          note: age === 25 ? "x".repeat(850_000) : "",
          spend: noSpend,
          used: nothingUsed,
          files: [],
          transcripts: [],
        });
      }
    }
  });
  const result = await t.query(api.steps.activityRuntime, { workflow, asOf });
  for (const place of [itemOf(result.steps, "check"), itemOf(result.edges, edge)]) {
    expect(place.windows[1]).toMatchObject({ finishedThrough: 0, ...nulls("time") });
    expect(place.windows[24]).toMatchObject({ finishedThrough: 1, time: { average: 5 } });
    expect(place.windows[168]).toMatchObject(nulls("finishedThrough", "time", "wait"));
  }
  expect(result.workflow.windows[168]).toMatchObject({ completed: 2, ...nulls("wait"), time: { average: 100 } });
});

test("Finished averages metered runs in each Convex window in milliseconds, dollars and subscription points", async () => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph, paused: true });
  const edge = nth(graph.lines, 0).id;
  const hour = 3_600_000;
  const asOf = Date.now();
  await t.run(async (ctx) => {
    for (const { age, wait, duration, ownCpuSeconds, childCpuSeconds, usd, points } of [
      { age: 0, wait: 0, duration: 0, ownCpuSeconds: 0, childCpuSeconds: 0, usd: 0, points: 0 },
      { age: 2, wait: 3, duration: 8, ownCpuSeconds: 0.125, childCpuSeconds: 0.25, usd: 0.25, points: 0.5 },
      { age: 25, wait: 12, duration: 100, ownCpuSeconds: 0.5, childCpuSeconds: 1, usd: 2, points: 4 },
    ]) {
      const endedAt = asOf - age * hour;
      const startedAt = endedAt - duration;
      const admittedAt = startedAt - wait;
      const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
      const flow = await ctx.db.insert("flows", {
        workflow,
        task,
        startedBy: "arrive",
        place: "end:done",
        enteredAt: endedAt,
        admittedAt,
      });
      await ctx.db.insert("stepRuns", {
        workflow,
        task,
        flow,
        step: "check",
        budget: "cpu",
        status: "ended",
        call: 1,
        version: "legacy",
        startedAt,
        endedAt,
        takenFrom: { place: "line:" + edge, enteredAt: admittedAt },
        metered: true,
        used: { ...nothingUsed, ownCpuSeconds, childCpuSeconds },
        usage: [
          { provider: "p", model: "m", unit: "usd", value: usd },
          { provider: "p", model: "m", unit: "percent", subscription: "plan", window: "week", value: points },
        ],
        spend: noSpend,
        files: [],
        transcripts: [],
      });
    }
  });
  const runtime = await t.query(api.steps.activityRuntime, { workflow, asOf });
  for (const { hours, count, time, wait, cpu, usd, points } of [
    { hours: 1, count: 1, time: 0, wait: 0, cpu: 0, usd: 0, points: 0 },
    { hours: 24, count: 2, time: 4, wait: 1.5, cpu: 187.5, usd: 0.125, points: 0.25 },
    { hours: 168, count: 3, time: 36, wait: 5, cpu: 625, usd: 0.75, points: 1.5 },
  ] as const) {
    for (const place of [runtime.workflow, itemOf(Option.getOrThrow(Option.fromUndefinedOr(runtime.ends)), "done")]) {
      expect(place.windows[hours]).toMatchObject({ completed: count, time: { average: time + wait } });
    }
    expect(itemOf(runtime.steps, "check").windows[hours]).toMatchObject({ finishedThrough: count, time: { average: time } });
    expect(itemOf(runtime.edges, edge).windows[hours]).toMatchObject({ finishedThrough: count, wait: { average: wait } });
    for (const place of [runtime.workflow, itemOf(Option.getOrThrow(Option.fromUndefinedOr(runtime.ends)), "done"), itemOf(runtime.steps, "check")]) {
      expect(place.windows[hours]).toMatchObject({
        cpu: { average: cpu },
        usage: [
          { unit: "usd", stats: { average: usd } },
          { unit: "percent", stats: { average: points } },
        ],
      });
    }
  }
});

test("a task spanning the oldest window includes earlier attempts once in its final measurements", async () => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph, paused: true });
  const now = Date.now();
  const asOf = now + 8 * 86_400_000;
  await t.run(async (ctx) => {
    const task = await ctx.db.insert("tasks", { workflow, fields: {}, files: [] });
    const flow = await ctx.db.insert("flows", {
      workflow,
      task,
      startedBy: "arrive",
      place: "end:done",
      enteredAt: asOf,
      admittedAt: now,
    });
    for (const { call, endedAt } of [
      { call: 1, endedAt: now + 500 },
      { call: 2, endedAt: asOf },
    ]) {
      await ctx.db.insert("stepRuns", {
        workflow,
        task,
        flow,
        step: "check",
        budget: "cpu",
        status: call === 1 ? "failed" : "ended",
        call,
        version: "legacy",
        startedAt: endedAt - 100,
        endedAt,
        takenFrom: { place: "line:" + nth(graph.lines, 0).id, enteredAt: now },
        spend: noSpend,
        used: { ...nothingUsed, ownCpuSeconds: call },
        files: [],
        transcripts: [],
      });
    }
  });
  const result = await t.query(api.steps.activityRuntime, { workflow, asOf });
  expect(result.workflow.windows[168]).toMatchObject({ count: 0, completed: 1, cpu: { total: 3000 } });
  expect(itemOf(result.steps, "check").windows[1]).toMatchObject({ count: 0, completed: 1, finishedThrough: 1, cpu: { total: 3000 } });
  expect(Option.fromNullishOr(itemOf(result.edges, nth(graph.lines, 0).id).windows[1].finishedThrough)).toEqual(Option.some(1));
});

test("Finished keeps a retried visit on its retired route after the same outcome changes destination", async () => {
  const t = convexTest(schema, modules);
  const take = async (step: string) =>
    Option.getOrThrow(Option.fromNullOr(await t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step }], leaseMs: 60_000 }))).run;
  const choose = { id: "choose", kind: "code" as const, endStates: ["chosen"] };
  const start = { from: { event: "arrive" }, to: { step: "choose" } };
  const oldStart = { from: { event: "submit" }, to: { step: "choose" } };
  const chosen = { step: "choose", endState: "chosen" };
  const retired = { from: chosen, to: { step: "check" } };
  const check = { ...nth(graph.steps, 0), retries: { limit: 2, delayMs: 0, giveUp: "ok" } };
  const finish = nth(graph.lines, 1);
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      events: [{ id: "submit", kind: "task" }],
      steps: [choose, check],
      lines: [oldStart, retired, finish].map((line) => ({ ...line, id: lineIdOf(line) })),
    },
  });
  await t.mutation(api.tasks.create, { workflow, fields: { secret: "private payload" } });
  const predecessor = await take("choose");
  await t.mutation(api.worker.complete, { workflow, run: predecessor, endState: "chosen" });
  const first = await take("check");
  const measurements = { spend: noSpend, used: { ...nothingUsed, ownCpuSeconds: 1 }, files: [], transcripts: [] };
  await t.mutation(api.worker.fail, { run: first, error: "retry", measurements });
  const retry = await take("check");
  await t.mutation(api.worker.complete, { workflow, run: retry, endState: "ok", measurements });
  const { takenFrom } = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.get(first))));
  const origin = Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.get(predecessor))));
  expect(takenFrom.enteredAt).toBe(Option.getOrThrow(Option.fromUndefinedOr(origin.endedAt)));
  expect(Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.get(retry)))).takenFrom).toEqual(takenFrom);

  const redirected = { from: chosen, to: { step: "draft" } };
  const inputs = ["covered", "ready"].map((endState) => ({ from: { step: "draft", endState }, to: { step: "check" } }));
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      steps: [choose, { id: "draft", kind: "code", endStates: ["covered", "ready"] }, check],
      lines: [start, redirected, ...inputs, finish].map((line) => ({ ...line, id: lineIdOf(line) })),
    },
  });
  const read = () => t.query(api.steps.activityRuntime, { workflow, asOf: Date.now() + 1000 });
  const result = await read();
  expect(JSON.stringify(result)).not.toContain("private payload");
  expect(Object.keys(result.edges)).not.toContain(lineIdOf(retired));
  for (const hours of [24, 168] as const) {
    expect(Option.fromNullOr(result.workflow.windows[hours].completed)).toEqual(Option.some(1));
    expect(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(result.ends)), "done").windows[hours].completed)).toEqual(Option.some(1));
    expect(itemOf(result.steps, "check").windows[hours]).toMatchObject({
      finishedThrough: 1,
      cpu: { total: 2000 },
      time: { total: expect.any(Number) },
      wait: { total: expect.any(Number) },
    });
    for (const line of [start, redirected, ...inputs]) {
      expect(itemOf(result.edges, lineIdOf(line)).windows[hours]).toMatchObject({
        count: 0,
        completed: 0,
        finishedThrough: 0,
        ...nulls("time", "wait", "cpu", "usage"),
      });
    }
  }

  await t.mutation(api.tasks.create, { workflow, fields: {} });
  await t.mutation(api.worker.complete, { workflow, run: await take("choose"), endState: "chosen" });
  await t.mutation(api.worker.complete, { workflow, run: await take("draft"), endState: "covered" });
  await t.mutation(api.worker.complete, { workflow, run: await take("check"), endState: "ok", measurements });
  const mixed = await read();
  expect(inputs.map((line) => Option.fromNullishOr(itemOf(mixed.edges, lineIdOf(line)).windows[24].finishedThrough))).toEqual([Option.some(1), Option.some(0)]);
  expect(Option.fromNullishOr(itemOf(mixed.steps, "check").windows[24].finishedThrough)).toEqual(Option.some(2));

  // A single unproven attempt makes both inputs unavailable, even alongside a proven retry.
  for (const invalidInput of [
    { ...takenFrom, enteredAt: takenFrom.enteredAt - 1 },
    { ...takenFrom, place: "unknown" },
    { ...takenFrom, place: "line:step.unknown.chosen>step.check" },
    { ...takenFrom, place: "line:step.choose.chosen>step.other" },
  ]) {
    await t.run((ctx) => ctx.db.patch(first, { takenFrom: invalidInput }));
    const invalid = await read();
    for (const line of inputs) expect(Option.fromNullishOr(itemOf(invalid.edges, lineIdOf(line)).windows[24].finishedThrough)).toEqual(Option.none());
    expect(itemOf(invalid.steps, "check").windows[24]).toMatchObject({ finishedThrough: 2, cpu: { total: 3000 } });
    expect(Option.fromNullOr(itemOf(Option.getOrThrow(Option.fromUndefinedOr(invalid.ends)), "done").windows[24].completed)).toEqual(Option.some(2));
  }
  await t.run(async (ctx) => {
    await ctx.db.patch(first, { takenFrom });
    await ctx.db.delete(predecessor);
  });
  const pruned = await read();
  for (const line of inputs) expect(Option.fromNullishOr(itemOf(pruned.edges, lineIdOf(line)).windows[168].finishedThrough)).toEqual(Option.none());
});

test("an end-state queue reused for a different step cannot identify the old input", async () => {
  const t = convexTest(schema, modules);
  const pending = { end: "pending" };
  const start = { from: { event: "arrive" }, to: pending };
  const finish = nth(graph.lines, 1);
  const endStates = ["pending", "done"];
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      endStates,
      lines: [start, { from: pending, to: { step: "check" } }, finish].map((line) => ({ ...line, id: lineIdOf(line) })),
    },
  });
  await t.mutation(api.tasks.create, { workflow, fields: {} });
  const taken = Option.getOrThrow(
    Option.fromNullOr(await t.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step: "check" }], leaseMs: 60_000 })),
  );
  await t.mutation(api.worker.complete, { workflow, run: taken.run, endState: "ok" });
  const reused = { from: pending, to: { step: "prepare" } };
  const next = { from: { step: "prepare", endState: "ready" }, to: { step: "check" } };
  await t.mutation(api.workflows.register, {
    graph: {
      ...graph,
      endStates,
      steps: [...graph.steps, { id: "prepare", kind: "code", endStates: ["ready"] }],
      lines: [start, reused, next, finish].map((line) => ({ ...line, id: lineIdOf(line) })),
    },
  });
  const result = await t.query(api.steps.activityRuntime, { workflow, asOf: Date.now() + 1000 });
  expect(itemOf(result.edges, lineIdOf(reused)).windows[24]).toMatchObject({ count: 0, completed: 0, finishedThrough: 0 });
  expect(Option.fromNullishOr(itemOf(result.edges, lineIdOf(next)).windows[24].finishedThrough)).toEqual(Option.none());
  expect(Option.fromNullishOr(itemOf(result.steps, "check").windows[24].finishedThrough)).toEqual(Option.some(1));
});

test("imported elapsed time comes from the original admission and is unavailable if its time is missing", async () => {
  const { t, load } = await fixture();
  await t.mutation(load, snapshot);
  const read = () => t.query(component.steps.activityRuntime, { workflow, asOf: 100 });
  const imported = await read();
  expect(imported.workflow.windows[1]).toMatchObject({ time: { total: 25 }, completed: 1 });
  expect(Option.fromNullishOr(itemOf(imported.steps, "check").windows[1].finishedThrough)).toEqual(Option.none());
  expect(Option.fromNullishOr(itemOf(imported.edges, nth(graph.lines, 0).id).windows[1].finishedThrough)).toEqual(Option.none());
  // A subscription can observe a later completion before its next clock refresh.
  const before = await t.query(component.steps.activityRuntime, { workflow, asOf: 20 });
  expect(before.workflow.windows[1]).toMatchObject({ count: 1, completed: 0 });
  const { createdAt: _, ...unknown } = snapshot;
  await t.mutation(load, { ...unknown, sourceId: "unknown" });
  expect(Option.fromNullOr((await read()).workflow.windows[1].time)).toEqual(Option.none());
});

test("taking a queued task preserves its edge and arrival window until it finishes", async () => {
  try {
    setSystemTime(new Date(100));
    const { t, load } = await fixture();
    const edge = nth(graph.lines, 0).id;
    const read = (asOf: number) => t.query(component.steps.activityRuntime, { workflow, asOf });
    const task = await t.mutation(load, { ...snapshot, at: { line: edge } });
    expect(Option.fromNullOr(itemOf((await read(100)).edges, edge).windows[1].count)).toEqual(Option.some(1));
    await t.mutation(component.workflows.setPaused, { workflow, paused: false });
    const run = Option.getOrThrow(
      Option.fromNullOr(await t.mutation(component.worker.take, { worker: "runner", steps: [{ workflow, step: "check" }], leaseMs: 60_000 })),
    );
    const active = await read(100);
    expect(Option.fromNullOr(itemOf(active.edges, edge).windows[1].count)).toEqual(Option.some(1));
    expect(Option.fromNullOr(itemOf(active.edges, edge).queued)).toEqual(Option.some([]));
    expect(Option.getOrThrow(Option.fromNullOr(itemOf(active.steps, "check").running))).toHaveLength(1);
    expect(Option.fromNullOr(itemOf((await read(3_600_080)).steps, "check").windows[1].count)).toEqual(Option.some(0));
    setSystemTime(new Date(125));
    await t.mutation(component.worker.complete, { workflow, run: run.run, endState: "ok" });
    const done = await read(Date.now());
    const actual = nth(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task }))).stepRuns, 0);
    expect(Option.fromNullOr(itemOf(done.edges, edge).windows[1].count)).toEqual(Option.some(1));
    expect(Option.getOrThrow(Option.fromNullOr(itemOf(done.edges, edge).windows[1].wait)).total).toBe(actual.startedAt - snapshot.enteredAt);
    expect(Option.getOrThrow(Option.fromNullOr(done.workflow.windows[1].time)).total).toBe(
      Option.getOrThrow(Option.fromUndefinedOr(actual.endedAt)) - snapshot.createdAt,
    );
  } finally {
    setSystemTime();
  }
});

test("the deployment alone can import, and only for its bound registration", async () => {
  const { t, load, migrate, binding } = await fixture();
  expect(migrate.isInternal).toBe(true);
  await t.mutation(component.workflows.register, { graph: { ...graph, name: "other" } });
  const existing = await t.mutation(component.tasks.create, { workflow: "other", fields: snapshot.fields });
  const maybeBefore = Option.fromNullOr(await t.query(component.tasks.get, { task: existing }));
  await expect(t.mutation(load, { ...snapshot, workflow: "other" })).rejects.toThrow("owner");
  await expect(t.mutation(component.tasks.importTask, { ...snapshot, owner: { ...binding, workflow: "other" } })).rejects.toThrow("owner");
  expect(Option.fromNullOr(await t.query(component.tasks.get, { task: existing }))).toEqual(maybeBefore);
  expect(await t.query(component.tasks.find, { workflow, limit: 10 })).toEqual([]);
  await t.mutation(component.workflows.remove, { workflow });
  await t.mutation(component.workflows.register, { graph });
  await expect(t.mutation(load, snapshot)).rejects.toThrow("owner");
});

test("exact source identity survives replay and later edits, with normal reads and original note order", async () => {
  const { t, load } = await fixture();
  const task = await t.mutation(load, snapshot);
  const notes = [1, 0, 2].map((i) => ({ ...nth(snapshot.notes, i), workflow }));
  expect(await t.query(component.tasks.notes, { task })).toEqual(notes);
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task })))).toMatchObject({
    createdAt: 5,
    fields: snapshot.fields,
    endedAs: "done",
    places: [{ startedBy: "arrive", place: "end:done" }],
    stepRuns: [],
  });
  expect(await t.query(component.tasks.find, { workflow, limit: 5 })).toEqual([{ taskId: task, fields: snapshot.fields, files: [], notes, at: snapshot.at }]);
  const page = await t.query(component.places.tasksAt, { workflow, place: snapshot.at, paginationOpts: { ...nulls("cursor"), numItems: 5 } });
  expect(nth(page.page, 0).enteredAt).toBe(30);
  await t.mutation(component.tasks.setFields, { task, fields: { changed: true } });
  expect(await t.mutation(load, snapshot)).toBe(task);
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task }))).fields).toEqual({ changed: true });
  expect(await t.query(component.tasks.notes, { task })).toEqual(notes);
  expect(await t.mutation(load, { ...snapshot, sourceId: "archive/1" })).not.toBe(task);
  await t.mutation(component.workflows.register, { graph: { ...graph, endStates: ["done", "cancelled"] } });
  await expect(t.mutation(load, snapshot)).rejects.toThrow("owner");
});

test("an interrupted step occupies one admission slot but has no runner until taken once", async () => {
  const { t, load } = await fixture();
  const line = nth(graph.lines, 0).id;
  const at = { step: "check", from: line };
  const task = await t.mutation(load, { ...snapshot, at });
  const counts = () => t.query(component.workflows.counts, { workflow });
  expect(await counts()).toMatchObject({ runLimit: { inProgress: 1 }, budgets: { cpu: { inUse: 0 } } });
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task })))).toMatchObject({
    places: [{ startedBy: "arrive", place: "step:check" }],
    stepRuns: [],
  });
  const take = () => t.mutation(component.worker.take, { worker: "fixture", steps: [{ workflow, step: "check" }], leaseMs: 60000 });
  expect(Option.fromNullOr(await take())).toEqual(Option.none());
  await t.mutation(component.workflows.setPaused, { workflow, paused: false });
  await expect(t.mutation(load, { ...snapshot, at })).rejects.toThrow("paused");
  const taken = Option.getOrThrow(Option.fromNullOr(await take()));
  expect(taken.task.id).toBe(task);
  expect(Option.fromNullOr(await take())).toEqual(Option.none());
  await t.mutation(component.workflows.setPaused, { workflow, paused: true });
  await expect(t.mutation(load, { ...snapshot, at })).rejects.toThrow("quiescent");
  await t.mutation(component.worker.complete, { workflow, run: taken.run, endState: "ok" });
  expect(await t.mutation(load, { ...snapshot, at })).toBe(task);
  expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task }))).endedAs)).toEqual(Option.some("done"));
  expect(await counts()).toMatchObject({ runLimit: { inProgress: 0 }, budgets: { cpu: { inUse: 0 } } });
  await expect(t.mutation(load, { ...snapshot, sourceId: "invalid", at: { ...at, from: "missing" } })).rejects.toThrow("place");
  expect(Option.fromNullOr(await take())).toEqual(Option.none());
});

test("grouped int64 source keys cannot be reassigned and conflicting retries leave all rows intact", async () => {
  const { t, load } = await fixture();
  const at = 1764547200125.5;
  const input = {
    ...snapshot,
    key: "waiting-fixture",
    sourceId: "tasks:9007199254740993",
    sourceKeys: ["tasks:9007199254740994"],
    fields: { key: "waiting-fixture", address: 9007199254740993n },
    enteredAt: at,
    at: { line: nth(graph.lines, 0).id },
    notes: [
      { ordinal: 1, at, note: "second" },
      { ordinal: 0, at, note: "first" },
    ],
  };
  const task = await t.mutation(load, input);
  expect(await t.mutation(load, input)).toBe(task);
  const read = () => t.query(component.tasks.find, { workflow, limit: 10 });
  const before = await read();
  expect(before).toEqual([
    {
      taskId: task,
      fields: input.fields,
      files: [],
      at: input.at,
      notes: [
        { workflow, at, note: "first" },
        { workflow, at, note: "second" },
      ],
    },
  ]);
  await expect(t.mutation(load, { ...input, fields: { ...input.fields, address: 9007199254740992n } })).rejects.toThrow("Conflicting");
  await expect(t.mutation(load, { ...input, notes: [] })).rejects.toThrow("Conflicting");
  await expect(t.mutation(load, { ...snapshot, sourceId: nth(input.sourceKeys, 0) })).rejects.toThrow("Conflicting");
  await expect(t.mutation(load, { ...snapshot, sourceId: "new", key: input.key })).rejects.toThrow("Conflicting");
  expect(await read()).toEqual(before);
});

test("declared list identity is checked and cannot replace a task", async () => {
  const list = { from: { event: "items" }, to: { step: "check" } };
  const { t, load } = await fixture({
    ...graph,
    events: [...graph.events, { id: "items", kind: "list", key: "address", leftAs: "done" }],
    steps: [{ ...nth(graph.steps, 0), syncs: "items" }],
    lines: [...graph.lines, { ...list, id: lineIdOf(list) }],
  });
  const input = { ...snapshot, key: "a", startedBy: "items", fields: { address: "a" }, at: { line: lineIdOf(list) } };
  await expect(t.mutation(load, { ...input, key: "b" })).rejects.toThrow("list key");
  const task = await t.mutation(load, input);
  expect(await t.mutation(load, input)).toBe(task);
  await expect(t.mutation(load, { ...input, sourceId: "other" })).rejects.toThrow("Conflicting");
  expect(await t.query(component.tasks.find, { workflow, limit: 5 })).toHaveLength(1);
});

test("interrupted work resumes by time across different input lines and fails back to the original queue", async () => {
  const request = { from: { event: "z" }, to: { step: "check" } };
  const { t, load } = await fixture({
    ...graph,
    events: [...graph.events, { id: "z", kind: "request" }],
    lines: [...graph.lines, { ...request, id: lineIdOf(request) }],
  });
  const earlier = await t.mutation(load, { ...snapshot, startedBy: "z", at: { step: "check", from: lineIdOf(request) }, enteredAt: 1 });
  const later = await t.mutation(load, { ...snapshot, sourceId: "later", at: { step: "check", from: nth(graph.lines, 0).id }, enteredAt: 2 });
  await t.mutation(component.workflows.setPaused, { workflow, paused: false });
  const take = () => t.mutation(component.worker.take, { worker: "test", steps: [{ workflow, step: "check" }], leaseMs: 60000 });
  const taken = Option.getOrThrow(Option.fromNullOr(await take()));
  expect(taken.task.id).toBe(earlier);
  await t.mutation(component.worker.fail, { run: taken.run, error: "retry" });
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task: earlier }))).places).toEqual([
    { startedBy: "z", place: `line:${lineIdOf(request)}` },
  ]);
  expect(Option.getOrThrow(Option.fromNullOr(await take())).task.id).toBe(later);
});

test("same-clock registration invalidates even an exact replay", async () => {
  setSystemTime(new Date(1764547200123));
  try {
    const { t, load, binding } = await fixture();
    const task = await t.mutation(load, snapshot);
    await t.mutation(component.workflows.register, { graph, paused: true, package: { name: "replacement", version: "2" } });
    const current = await t.query(component.tasks.migrationOwner, { workflow });
    expect(current.id).toBe(binding.id);
    expect(current.version).toBe(binding.version);
    expect(current.generation).toBe(binding.generation + 1);
    await expect(t.mutation(load, snapshot)).rejects.toThrow("owner");
    expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task }))).endedAs)).toEqual(Option.some("done"));
  } finally {
    setSystemTime();
  }
});

test("resuming preserves consumed traversals, prior failures and pending retry delays", async () => {
  const loop = { from: { step: "check", endState: "again" }, to: { step: "check" } };
  const line = lineIdOf(loop);
  const { t, load } = await fixture({
    ...graph,
    steps: [{ id: "check", kind: "code", endStates: ["again", "ok"], retries: { limit: 2, delayMs: 1, giveUp: "ok" } }],
    lines: [...graph.lines, { ...loop, id: line, limit: { times: 2, giveUp: "ok" } }],
  });
  const at = { step: "check", from: line };
  const checkpoint = { ...snapshot, at, travelled: [{ line, times: 1 }] };
  const delayed = await t.mutation(load, { ...checkpoint, sourceId: "delayed", enteredAt: 1, notBefore: Date.now() + 86400000 });
  const retry = await t.mutation(load, { ...checkpoint, sourceId: "retry", enteredAt: 2, priorFailures: 1 });
  const looping = await t.mutation(load, { ...checkpoint, sourceId: "looping", enteredAt: 3 });
  await expect(t.mutation(load, { ...checkpoint, priorFailures: 2 })).rejects.toThrow("retry checkpoint");
  await t.mutation(component.workflows.setPaused, { workflow, paused: false });
  const take = () => t.mutation(component.worker.take, { worker: "fixture", steps: [{ workflow, step: "check" }], leaseMs: 60000 });
  const first = Option.getOrThrow(Option.fromNullOr(await take()));
  expect(first.task.id).toBe(retry);
  await t.mutation(component.worker.fail, { run: first.run, error: "second failure" });
  expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task: retry }))).endedAs)).toEqual(
    Option.some("done"),
  );
  for (const maybeEndedAs of [Option.none(), Option.some("done")]) {
    const taken = Option.getOrThrow(Option.fromNullOr(await take()));
    expect(taken.task.id).toBe(looping);
    await t.mutation(component.worker.complete, { workflow, run: taken.run, endState: "again" });
    expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task: looping }))).endedAs)).toEqual(maybeEndedAs);
  }
  expect(Option.fromNullOr(await take())).toEqual(Option.none());
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task: delayed }))).stepRuns).toEqual([]);
});

test("a paused import schedules nothing and leaves no lease, child or run, even on rejected input", async () => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph, paused: true });
  const owner = await t.query(api.tasks.migrationOwner, { workflow });
  const input = { ...snapshot, owner, at: { step: "check", from: nth(graph.lines, 0).id } };
  const state = () =>
    t.run(async (ctx) => ({
      scheduled: await ctx.db.system.query("_scheduled_functions").collect(),
      runs: await ctx.db.query("stepRuns").collect(),
      leases: await ctx.db.query("leases").collect(),
      children: await ctx.db.query("subWorkflowTasks").collect(),
    }));
  const before = await state();
  expect(before).toMatchObject({ runs: [], leases: [], children: [] });
  await t.mutation(api.tasks.importTask, input);
  expect(await state()).toEqual(before);
  for (const invalid of [{ lease: "active" }, { worker: "legacy" }, { run: "running" }]) {
    await expect(t.mutation(api.tasks.importTask, { ...input, ...invalid, sourceId: "bad" })).rejects.toThrow();
  }
  expect(await state()).toEqual(before);
  expect(await t.query(api.tasks.find, { workflow, limit: 5 })).toHaveLength(1);
});

test("a resumed task keeps int64 fields through files-only completion and exact field queries", async () => {
  const { t, load } = await fixture();
  const address = 9007199254740993n;
  const fields = { address, inputs: [{ address }], ready: false };
  const task = await t.mutation(load, { ...snapshot, fields, at: { step: "check", from: nth(graph.lines, 0).id } });
  await t.mutation(component.workflows.setPaused, { workflow, paused: false });
  const taken = Option.getOrThrow(
    Option.fromNullOr(await t.mutation(component.worker.take, { worker: "fixture", steps: [{ workflow, step: "check" }], leaseMs: 60000 })),
  );
  expect(taken.task.id).toBe(task);
  const files = [{ name: "result", ref: "fixture/result" }];
  await t.mutation(component.worker.complete, { workflow, run: taken.run, endState: "ok", files });
  expect(Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task })))).toMatchObject({
    fields,
    files,
    endedAs: "done",
    places: [{ startedBy: "arrive", place: "end:done" }],
  });
  const find = (where: Readonly<Record<string, unknown>>) => t.query(component.tasks.find, { workflow, where, limit: 2 });
  expect(await find(fields)).toMatchObject([{ taskId: task, fields, files, at: { end: "done" } }]);
  expect(await find({ address: address - 1n })).toEqual([]);
  expect(await find({ inputs: [{ address: address - 1n }] })).toEqual([]);
  expect(await find({ ready: true })).toEqual([]);
});
