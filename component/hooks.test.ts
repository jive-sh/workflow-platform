import { expect, test } from "bun:test";
import { mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { lineIdOf, type WorkflowGraph } from "../src/graph";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const workflow = "parent";
const enter = { from: { event: "arrive" }, to: { step: "delegate" } };
const leave = { from: { step: "delegate", endState: "done" }, to: { end: "done" } };
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "delegate", kind: "workflow", endStates: ["done"], workflow: { name: "child" } }],
  endStates: ["done"],
  lines: [enter, leave].map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};

test.each([
  { form: "a function handle", hook: "function://;workforce:start" },
  { form: "a function's name", hook: "workforce:start" },
])("a workforce hook registered as $form is called with the entries of the step", async ({ hook }) => {
  const called: Array<unknown> = [];
  const start = mutationGeneric({
    args: v.any(),
    handler: (_ctx, args: unknown) => {
      called.push(args);
    },
  });
  const backend = convexTest(schema, { ...modules, "./workforce.ts": async () => ({ start }) });
  await backend.mutation(api.workflows.register, { graph, hooks: { startSubWorkflowTasks: hook, subWorkflowTaskEnded: hook } });
  await backend.mutation(api.tasks.create, { workflow, fields: { name: "one" } });
  await backend.finishAllScheduledFunctions(() => {});
  expect(called).toMatchObject([
    { workflow: "child", parent: { workflow, step: "delegate" }, entries: [{ entryIndex: 0, fields: { name: "one" }, files: [] }] },
  ]);
});
