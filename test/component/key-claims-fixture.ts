import { setSystemTime } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import { type GraphLine, lineIdOf, type LineEnd, type LineStart, type WorkflowGraph } from "../../src/graph";
import { found } from "../present";
import { modules } from "./modules";
import schema from "../../component/schema";

/*
 * What the tests of `tasks.claimKey` share: two workflows of one code step on a component with Convex's own limits on a
 * transaction, tasks a worker took into that step, and what they do there.
 */

export const START = Date.parse("2027-01-01T00:00:00Z");
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const WORKFLOW = "approvals";
export const OTHER = "elsewhere";
export const KEY = "ack:plan-1";

const line = (from: LineStart, to: LineEnd): GraphLine => ({ id: lineIdOf({ from, to }), from, to });
/** One code step, `claim`, that tasks reach by arriving or from a timer's turn, and leave `ok` to `done` or `bad` to `failed`. */
const graphOf = (name: string): WorkflowGraph => ({
  name,
  events: [
    { id: "arrive", kind: "task" },
    { id: "tick", kind: "timer", everyMs: MINUTE, fields: {} },
  ],
  steps: [{ id: "claim", kind: "code", endStates: ["ok", "bad"] }],
  endStates: ["done", "failed"],
  lines: [
    line({ event: "arrive" }, { step: "claim" }),
    line({ event: "tick" }, { step: "claim" }),
    line({ step: "claim", endState: "ok" }, { end: "done" }),
    line({ step: "claim", endState: "bad" }, { end: "failed" }),
  ],
  budgets: { agents: 0, cpu: 10 },
  retention: { days: 1, keepAtLeastRuns: 1 },
});

export const start = async () => {
  setSystemTime(new Date(START));
  const backend = convexTest({ schema, modules, transactionLimits: true });
  for (const name of [WORKFLOW, OTHER]) await backend.mutation(api.workflows.register, { graph: graphOf(name) });
  return backend;
};
export type Backend = Awaited<ReturnType<typeof start>>;

/** The next task waiting in `claim`, taken by a worker: its run, and its id. */
export const takeNext = async (backend: Backend, workflow = WORKFLOW) => {
  const taken = await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow, step: "claim" }], leaseMs: 10 * MINUTE }));
  return { run: taken.run, task: taken.task.id };
};
/** A task arrives, and a worker takes it into `claim`. */
export const running = async (backend: Backend, workflow = WORKFLOW) => {
  await backend.mutation(api.tasks.create, { workflow, fields: {} });
  return await takeNext(backend, workflow);
};
export const claim = (backend: Backend, input: { readonly task: string; readonly takeOverFrom: ReadonlyArray<string> }) =>
  backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task: input.task, key: KEY, takeOverFrom: [...input.takeOverFrom] });
export const end = (backend: Backend, run: Id<"stepRuns">, endState: "ok" | "bad") =>
  backend.mutation(api.worker.complete, { run, workflow: WORKFLOW, endState });
/** Each claim of the workflow, as the key and the task holding it. */
export const claimsOf = (backend: Backend, workflow = WORKFLOW) =>
  backend.run(async ({ db }) => {
    const rows = await db
      .query("keyClaims")
      .withIndex("by_key", (q) => q.eq("workflow", workflow))
      .take(100);
    return rows.map(({ key, task }) => ({ key, task }));
  });
