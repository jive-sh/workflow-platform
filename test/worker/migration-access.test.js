import { expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { defineTestApp } from "convex-test";
import { Option } from "effect";
import { WORKER_ACCESS_DEFAULTS, workerFunctions, workflowHolder } from "../../src";
import { taskMigration } from "../../src/migration";
import schema from "../../component/schema";
import { modules } from "../component/modules";

const app = defineTestApp({
  schema: defineSchema({
    computeLaunches: defineTable({ worker: v.string(), workflow: v.string(), holder: v.string(), state: v.string(), deadline: v.number() }).index("by_worker", [
      "worker",
    ]),
  }),
  components: { review: { register: (t, name) => t.registerComponent(name, schema, modules) } },
});
const component = app.components.review;
const workflow = "review";
const workers = workerFunctions({
  ...WORKER_ACCESS_DEFAULTS,
  maybeWorkerScopedPool: Option.none(),
  requirePackageVersionFor: [],
  maybeAuthorizeSession: Option.some(async (_ctx, { sessionToken }) =>
    sessionToken === "jive_org_launch" ? { status: "allowed", session: { worker: "one", workflow } } : { status: "refused", reason: "invalid session" },
  ),
  organization: "fixture",
  module: "workers",
  workflows: {
    maybeCallResource: Option.none(),
    maybeWithdrawTask: Option.none(),
    take: component.worker.take,
    complete: component.worker.complete,
    fail: component.worker.fail,
    heartbeat: component.worker.heartbeat,
    findTasks: component.tasks.find,
    budgets: component.workflows.counts,
    createTask: component.tasks.create,
    workflow: component.workflows.get,
    task: component.tasks.get,
  },
});

test("a live compute session can take work but cannot migrate tasks", async () => {
  const owner = { workflow };
  const migrate = taskMigration(component, owner);
  const deployment = app.defineModules({ workers, migration: { migrate } });
  const t = deployment.createTest();
  await t.mutation(component.workflows.register, {
    paused: true,
    graph: {
      name: workflow,
      events: [{ id: "arrive", kind: "task" }],
      endStates: ["done"],
      steps: [],
      lines: [{ id: "event.arrive>end.done", from: { event: "arrive" }, to: { end: "done" } }],
      budgets: { agents: 0, cpu: 1 },
    },
  });
  Object.assign(owner, await t.query(component.tasks.migrationOwner, { workflow }));
  const worker = t.withIdentity({ subject: "compute:one" });
  const attempt = (name) =>
    t.mutation(deployment.api.workers.take, { sessionToken: "jive_org_launch", steps: [{ workflow: name, step: "check" }], leaseMs: 60000 });
  await expect(attempt(workflow)).rejects.toThrow("token");
  await t.run((ctx) =>
    ctx.db.insert("computeLaunches", { worker: "one", workflow, holder: workflowHolder(workflow), state: "running", deadline: Date.now() + 60000 }),
  );
  expect(await attempt(workflow)).toBeNull();
  await expect(attempt("other")).rejects.toThrow("token");
  const input = { workflow, sourceId: "1", fields: {}, startedBy: "arrive", at: { end: "done" }, enteredAt: 10, notes: [] };
  expect(migrate.isInternal).toBe(true);
  await expect(t.mutation(deployment.internal.migration.migrate, { ...input, sessionToken: "jive_org_launch" })).rejects.toThrow("sessionToken");
  await expect(worker.mutation(deployment.internal.migration.migrate, input)).rejects.toThrow("deployment");
  expect(await t.query(component.tasks.find, { workflow, limit: 1 })).toEqual([]);
  expect(await t.mutation(deployment.internal.migration.migrate, input)).toBeString();
});
