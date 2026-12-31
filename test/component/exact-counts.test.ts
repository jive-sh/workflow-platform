import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference, mutationGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import { api } from "../../component/_generated/api";
import type { DatabaseWriter } from "../../component/_generated/server";
import schema from "../../component/schema";
import { type GraphLine, lineIdOf, type WorkflowGraph } from "../../src/graph";
import { found, nth } from "../present";
import { modules } from "./modules";

/*
 * `workflows.counts` in every state a stored workflow can be in: from before the platform kept count of its tasks, with too
 * many of them to count, and with maintained counts. An organization refuses a new version of a workflow while these
 * counts show work under way, so a place that holds a task never counts 0. Every backend here enforces Convex's own
 * limits on a transaction.
 */

const START = Date.parse("2026-12-28T00:00:00Z");
const LONG = 600_000;
const WORKFLOW = "counted";

const line = (ends: Pick<GraphLine, "from" | "to">): GraphLine => ({ ...ends, id: lineIdOf(ends) });
const arriving = line({ from: { event: "arrive" }, to: { step: "check" } });
const between = line({ from: { step: "check", endState: "ok" }, to: { step: "finish" } });
const parked = line({ from: { end: "parked" }, to: { step: "finish" } });
const graph: WorkflowGraph = {
  name: WORKFLOW,
  events: [{ id: "arrive", kind: "task" }],
  steps: [
    { id: "check", kind: "code", endStates: ["ok", "short"] },
    { id: "finish", kind: "code", endStates: ["ok"] },
  ],
  endStates: ["done", "parked"],
  lines: [
    arriving,
    between,
    parked,
    line({ from: { step: "check", endState: "short" }, to: { end: "parked" } }),
    line({ from: { step: "finish", endState: "ok" }, to: { end: "done" } }),
  ],
  budgets: { agents: 0, cpu: 2000 },
};

/**
 * What an organization's registration does in one transaction: it refuses a changed workflow while a step holds a task or
 * one waits past the first line, and registers it otherwise.
 */
const guarded = mutationGeneric({
  args: { graph: v.any() },
  handler: async (ctx, args) => {
    const { steps, lines } = await ctx.runQuery(api.workflows.counts, { workflow: WORKFLOW });
    if (steps.some(({ tasks }) => tasks > 0) || lines.some((row) => row.tasks > 0 && row.line !== arriving.id)) throw new ConvexError("work is under way");
    await ctx.runMutation(api.workflows.register, { graph: args.graph });
  },
});

const makeBackend = () => convexTest({ schema, modules: { ...modules, "./organization.ts": async () => ({ guarded }) }, transactionLimits: true });
type Backend = ReturnType<typeof makeBackend>;

const seed = async (backend: Backend, count: number, write: (db: DatabaseWriter, n: number) => Promise<unknown>) => {
  for (let from = 0; from < count; from += 1000)
    await backend.run(async ({ db }) => {
      for (let n = from; n < Math.min(count, from + 1000); n += 1) await write(db, n);
    });
};
const put = async (db: DatabaseWriter, place: string, n: number) => {
  const task = await db.insert("tasks", { workflow: WORKFLOW, fields: { n }, files: [] });
  await db.insert("flows", { workflow: WORKFLOW, task, startedBy: "arrive", place, enteredAt: START + n });
};

/** A registered workflow with `ended` ended tasks and one at each of `places`, as a version that kept no counts left it. */
const fromBefore = async (ended: number, places: ReadonlyArray<string>) => {
  const backend = makeBackend();
  await backend.mutation(api.workflows.register, { graph });
  await seed(backend, ended, (db, n) => put(db, "end:done", n));
  await backend.run(async ({ db }) => {
    for (const [n, place] of places.entries()) await put(db, place, ended + n);
    for (const row of await db.query("placeCountState").withIndex("by_creation_time").take(10)) await db.delete(row._id);
    for (const row of await db.query("placeCounts").withIndex("by_creation_time").take(10)) await db.delete(row._id);
  });
  return backend;
};

const countsOf = async (backend: Backend) => {
  const { lines, steps, ends, runLimit } = await backend.query(api.workflows.counts, { workflow: WORKFLOW });
  return {
    lines: Object.fromEntries(lines.filter(({ tasks }) => tasks > 0).map((row) => [row.line, row.tasks])),
    steps: Object.fromEntries(steps.map((row) => [row.step, row.tasks])),
    ends: Object.fromEntries(ends.map((row) => [row.end, row.tasks])),
    inProgress: runLimit.inProgress,
  };
};
const organizationGuard = makeFunctionReference<"mutation", { graph: WorkflowGraph }>("organization:guarded");
const registerGuarded = (backend: Backend, next: WorkflowGraph) => backend.mutation(organizationGuard, { graph: next });

const atEach = [`line:${arriving.id}`, "step:check", `line:${between.id}`, "end:parked", "step:finish"];
const oneAtEach = (done: number) => ({
  // A line out of an end state counts the tasks waiting there.
  lines: { [arriving.id]: 1, [between.id]: 1, [parked.id]: 1 },
  steps: { check: 1, finish: 1 },
  ends: { done, parked: 1 },
  inProgress: 4,
});
/** The workflow with one more end state, as a new version has it. */
const changed: WorkflowGraph = { ...graph, endStates: [...graph.endStates, "withdrawn"] };

describe("a workflow from before the platform kept count of its tasks", () => {
  test.each([4000, 4200, 14_990])(
    "with %d ended tasks counts each place that holds one, before and after its first registration",
    async (ended) => {
      const backend = await fromBefore(ended, atEach);
      expect(await countsOf(backend)).toEqual(oneAtEach(ended));
      await backend.mutation(api.workflows.register, { graph });
      expect(await countsOf(backend)).toEqual(oneAtEach(ended));
      // Kept from here on: the oldest task in front of the first step goes in.
      await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "check" }], leaseMs: 60_000 }));
      expect(await countsOf(backend)).toEqual({
        ...oneAtEach(ended),
        lines: { [between.id]: 1, [parked.id]: 1 },
        steps: { check: 2, finish: 1 },
        inProgress: 5,
      });
    },
    LONG,
  );

  test.each(["step:check", `line:${between.id}`, "end:parked"])(
    "is not replaced over the one task at %s behind 14,990 ended ones",
    async (place) => {
      const backend = await fromBefore(14_990, [place]);
      await expect(registerGuarded(backend, changed)).rejects.toThrow("work is under way");
    },
    LONG,
  );

  test(
    "is replaced, in one transaction with the count, when 15,000 tasks have all ended",
    async () => {
      const backend = await fromBefore(15_000, []);
      await registerGuarded(backend, changed);
      expect(await countsOf(backend)).toEqual({ lines: {}, steps: { check: 0, finish: 0 }, ends: { done: 15_000, parked: 0, withdrawn: 0 }, inProgress: 0 });
    },
    LONG,
  );

  test(
    "says it can't count more than 15,000, and no registration makes it count from a part of them",
    async () => {
      const backend = await fromBefore(15_000, ["step:check"]);
      await expect(countsOf(backend)).rejects.toThrow("TooManyRows");
      await expect(registerGuarded(backend, changed)).rejects.toThrow("TooManyRows");
      await backend.mutation(api.workflows.register, { graph });
      await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { n: -1 } });
      await expect(countsOf(backend)).rejects.toThrow("TooManyRows");
      // The organization's list is refused too, read from the registration's copy or, for another graph, from the row.
      for (const installed of [graph, changed]) {
        await expect(backend.query(api.workflows.overview, { workflow: WORKFLOW, installed })).rejects.toThrow("TooManyRows");
      }
    },
    LONG,
  );
});

describe("maintained counts", () => {
  test(
    "show a step's task behind 1,100 places that earlier versions of the workflow had",
    async () => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph });
      await seed(backend, 1100, (db, n) => db.insert("placeCounts", { workflow: WORKFLOW, place: `end:earlier${n}`, count: 1, arrivalCount: 1 }));
      await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { n: 0 } });
      await found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step: "check" }], leaseMs: 60_000 }));
      expect((await countsOf(backend)).steps).toEqual({ check: 1, finish: 0 });
    },
    LONG,
  );

  test(
    "show every one of 1,100 running steps against the budget",
    async () => {
      const backend = makeBackend();
      await backend.mutation(api.workflows.register, { graph });
      await seed(backend, 1100, async (db, n) => {
        await put(db, "step:check", n);
        const flow = nth(
          await db
            .query("flows")
            .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", WORKFLOW).eq("place", "step:check"))
            .order("desc")
            .take(1),
          0,
        );
        await db.insert("stepRuns", {
          workflow: WORKFLOW,
          task: flow.task,
          flow: flow._id,
          step: "check",
          budget: "cpu",
          status: "running",
          startedAt: START + n,
          takenFrom: { place: `line:${arriving.id}`, enteredAt: START },
          version: "v",
          call: 1,
          spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 },
          used: { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 0 },
          files: [],
          transcripts: [],
        });
      });
      expect((await backend.query(api.workflows.counts, { workflow: WORKFLOW })).budgets.cpu).toEqual({ inUse: 1100, limit: 2000 });
    },
    LONG,
  );
});
