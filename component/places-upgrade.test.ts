import { expect, test } from "bun:test";
import { Option } from "effect";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { lineIdOf, noSpend, nothingUsed, type WorkflowGraph } from "../src/graph";
import { nth } from "../src/testing/present";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => ["./" + path, () => import("./" + path)]),
);
const workflow = "check";
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "request", kind: "task" }],
  steps: [{ id: "verify", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: (
    [
      { from: { event: "request" }, to: { step: "verify" } },
      { from: { step: "verify", endState: "ok" }, to: { end: "done" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};
const line = nth(graph.lines, 0).id;
const files = [{ name: "checkpoint", ref: "ref" }];
async function fixture() {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph });
  return {
    t,
    pending: (lines = [line]) => t.query(api.places.pendingForUpgrade, { workflow, lines }),
    add: (count: number, payload = "", owner = workflow) =>
      t.run(async (ctx) => {
        for (let i = 0; i < count; i++) {
          const task = await ctx.db.insert("tasks", { workflow: owner, files, fields: { i, payload } });
          await ctx.db.insert("flows", { workflow, task, startedBy: "request", place: "line:" + line, enteredAt: i });
        }
      }),
  };
}

test("the queue read preserves order and file references without returning prior runs or notes", async () => {
  const { t, pending, add } = await fixture();
  expect(Option.fromNullOr(await pending())).toEqual(Option.some([]));
  await add(2);
  const ids = await t.run(async (ctx) => {
    const rows = await ctx.db.query("flows").collect();
    const flow = nth(rows, 0);
    for (let call = 1; call <= 100; call++) {
      await ctx.db.insert("stepRuns", {
        workflow,
        step: "verify",
        flow: flow._id,
        task: flow.task,
        startedAt: call,
        endedAt: call + 1,
        status: "failed",
        version: "prior",
        budget: "cpu",
        call,
        takenFrom: { place: flow.place, enteredAt: 0 },
        note: "private",
        transcripts: [{ name: "transcript", ref: "private" }],
        files: [],
        spend: noSpend,
        used: nothingUsed,
      });
    }
    return rows.map((row) => row.task);
  });
  expect(Option.fromNullOr(await pending())).toEqual(
    Option.some(
      ids.map((task, i) => ({
        task,
        line,
        fields: { i, payload: "" },
        files,
        startedBy: "request",
        enteredAt: i,
      })),
    ),
  );
  expect(Option.fromNullOr(await pending([line, line]))).toEqual(Option.none());
  expect(Option.fromNullOr(await pending(["unknown"]))).toEqual(Option.none());
  expect(Option.fromNullOr(await pending([nth(graph.lines, 1).id]))).toEqual(Option.none());
  await add(1, "", "other");
  expect(Option.fromNullOr(await pending())).toEqual(Option.none());
});

test("an oversized upgrade read returns no partial queue", async () => {
  const { add, pending } = await fixture();
  await add(256);
  expect(Option.getOrThrow(Option.fromNullOr(await pending()))).toHaveLength(256);
  await add(1);
  expect(Option.fromNullOr(await pending())).toEqual(Option.none());
  const large = await fixture();
  await large.add(9, "x".repeat(500_000));
  expect(Option.fromNullOr(await large.pending())).toEqual(Option.none());
});
