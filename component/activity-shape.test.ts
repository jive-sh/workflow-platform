import { expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import type { GenericValidator } from "convex/values";
import { convexTest } from "convex-test";
import { activityOfGraph } from "../src/activity-graph";
import { activityRuntime } from "../src/activity-runtime";
import { runtime, workflow as workflowValidator } from "../src/activity-validators";
import { lineIdOf, type WorkflowGraph } from "../src/graph";
import { api } from "./_generated/api";
import { query, type QueryCtx } from "./_generated/server";
import schema from "./schema";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const workflow = "drawn";
const graph: WorkflowGraph = {
  name: workflow,
  title: "Drawn",
  events: [
    { id: "arrive", kind: "task", source: { resource: "desk", eventTypes: ["sent"] } },
    { id: "tick", kind: "timer", everyMs: 60_000, fields: {} },
  ],
  steps: [
    { id: "check", kind: "code", endStates: ["ok"], activity: { title: "Check", description: "Checks", question: "Is it right?", kind: "human" } },
    { id: "write", kind: "agent", endStates: ["ok"], modelGroup: "writing", access: { services: [], resources: ["writer"] } },
  ],
  endStates: ["done", "check"],
  lines: [
    { from: { event: "arrive" }, to: { step: "check" } },
    { from: { event: "tick" }, to: { step: "write" } },
    { from: { step: "check", endState: "ok" }, to: { end: "check" } },
    { from: { step: "write", endState: "ok" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 1, cpu: 1 },
  resources: { writer: { provider: "agentic", type: "generative-inference", permissions: ["generate"] } },
  modelGroups: { writing: { kind: "agent", title: "Drafting", choices: [{ resource: "writer", model: "writer" }] } },
};

// Convex checks what a function answers against its validator, and refuses a field the validator doesn't name.
test("what the page of a workflow gets is what the activity validators state", async () => {
  const definition = activityOfGraph(graph, { writer: { name: "writer", icon: "typesafe", connector: "Primary" } });
  const choice = {
    name: "writer",
    icon: "typesafe",
    connector: "Primary",
    subscription: { id: 0, plan: "Max" },
    windows: [{ window: "5h", remainingPercent: 40, resetsAt: 5 }],
  };
  const history = { workflow: definition, asOf: 0, running: [], queued: [], attempts: [], completions: [], arrivals: [] };
  const answering = (returns: GenericValidator, answer: (ctx: QueryCtx) => unknown) => query({ args: {}, returns, handler: answer });
  const backend = convexTest(schema, {
    ...modules,
    "./shape.ts": async () => ({
      drawn: answering(workflowValidator, () => definition),
      measured: answering(runtime, (ctx) => ctx.runQuery(api.steps.activityRuntime, { workflow, asOf: Date.now() })),
      reported: answering(runtime, () => activityRuntime({ ...history, modelGroups: { writing: { active: 0, choices: [choice] } } })),
    }),
  });
  const read = (name: string) => backend.query(makeFunctionReference<"query", Record<string, never>, unknown>(`shape:${name}`), {});
  await backend.mutation(api.workflows.register, { graph });
  await backend.mutation(api.tasks.create, { workflow, fields: {} });
  expect(await read("drawn")).toMatchObject({ id: workflow, ends: [{ id: "done" }, { id: "end:check", originalId: "check" }] });
  expect(await read("measured")).toMatchObject({
    edges: { [lineIdOf({ from: { event: "arrive" }, to: { step: "check" } })]: { queued: [{ details: "arrive" }] } },
  });
  expect(await read("reported")).toMatchObject({ modelGroups: { writing: { active: 0 } } });
});
