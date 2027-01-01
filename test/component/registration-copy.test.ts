import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Order, Struct } from "effect";
import { join, relative } from "node:path";
import ts from "typescript";
import { lineIdOf, type WorkflowGraph } from "../../src/graph";
import { graphHashOf } from "../../src/registration-summary";
import { findWaitedStep } from "../../src/workflows/waiting";
import { api, internal } from "../../component/_generated/api";
import schema from "../../component/schema";
import { registrationOverviewOf, registrationSummaryOf, registrationTimersOf } from "../../component/store";
import { nulls } from "../nulls";
import { found } from "../present";
import { modules } from "./modules";

/**
 * A workflow's registration summary (`registrationSummaries`), overview (`registrationOverviews`) and timers
 * (`registrationTimers`) are copies of its `workflows` row without the graph, which `writeWorkflowRow` alone writes, with
 * the row, in the same transaction. These tests hold the component to that: its source writes none of the tables
 * anywhere else, every mutation that changes a row leaves every copy agreeing with it, a row
 * with no copy is answered from the row, and a copy an older release left stale after a rollback only changes who asks,
 * never what `take` hands out, until the next registration rewrites it.
 */
const root = join(import.meta.dir, "../..");
/** The database calls that write. */
const WRITES = ["insert", "patch", "replace", "delete"];
const START = Date.parse("2026-12-31T00:00:00Z");
const WORKFLOW = "summarized";

const lines = [
  { from: { event: "arrive" }, to: { step: "check" } },
  { from: { event: "tick" }, to: { step: "check" } },
  { from: { step: "check", endState: "ok" }, to: { end: "done" } },
] as const;
const graph: WorkflowGraph = {
  name: WORKFLOW,
  events: [
    { id: "arrive", kind: "task" },
    { id: "tick", kind: "timer", everyMs: 300_000, fields: {} },
  ],
  steps: [{ id: "check", kind: "code", endStates: ["ok"] }],
  endStates: ["done"],
  lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};
/** The same workflow with a second step: a registration that replaces the graph. */
const longer: WorkflowGraph = {
  ...graph,
  steps: [...graph.steps, { id: "recheck", kind: "code", endStates: ["ok"] }],
  lines: [
    { from: { event: "arrive" }, to: { step: "check" } },
    { from: { event: "tick" }, to: { step: "check" } },
    { from: { step: "check", endState: "ok" }, to: { step: "recheck" } },
    { from: { step: "recheck", endState: "ok" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) })),
};
const other: WorkflowGraph = { ...graph, name: "other" };

afterEach(() => {
  setSystemTime();
});

const makeBackend = () => {
  setSystemTime(new Date(START));
  return convexTest(schema, modules);
};
type Backend = ReturnType<typeof makeBackend>;

/** Each row's summary as `writeWorkflowRow` would write it, beside each copy the component holds, both by name. */
const copiesAndRows = (backend: Backend) =>
  backend.run(async ({ db }) => {
    const byName = Order.mapInput(Order.String, ({ name }: { readonly name: string }) => name);
    const rows = await db.query("workflows").withIndex("by_creation_time").take(64);
    const fromRows = [];
    const overviewsFromRows = [];
    const timersFromRows = [];
    for (const row of rows) {
      fromRows.push({ name: row.name, ...registrationSummaryOf(row) });
      overviewsFromRows.push({ name: row.name, ...registrationOverviewOf(row) });
      timersFromRows.push({ name: row.name, ...registrationTimersOf(row) });
    }
    const copies = (await db.query("registrationSummaries").withIndex("by_creation_time").take(64)).map((copy) => Struct.omit(copy, ["_id", "_creationTime"]));
    const overviews = (await db.query("registrationOverviews").withIndex("by_creation_time").take(64)).map((copy) =>
      Struct.omit(copy, ["_id", "_creationTime"]),
    );
    const timers = (await db.query("registrationTimers").withIndex("by_creation_time").take(64)).map((copy) => Struct.omit(copy, ["_id", "_creationTime"]));
    return {
      copies: Arr.sort(copies, byName),
      fromRows: Arr.sort(fromRows, byName),
      overviews: Arr.sort(overviews, byName),
      overviewsFromRows: Arr.sort(overviewsFromRows, byName),
      timers: Arr.sort(timers, byName),
      timersFromRows: Arr.sort(timersFromRows, byName),
    };
  });

describe("the registration summary", () => {
  test("is written only by writeWorkflowRow, as the component's source shows: no other insert, patch, replace or delete of either table", () => {
    const refuse = (problem: ts.Diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, " "));
    };
    const { options } = Option.getOrThrow(
      Option.fromUndefinedOr(ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: refuse })),
    );
    const files = [...new Bun.Glob("component/**/*.ts").scanSync({ cwd: root })]
      .filter((path) => !path.startsWith("component/_generated/"))
      .map((path) => join(root, path));
    const program = ts.createProgram({ rootNames: files, options });
    const checker = program.getTypeChecker();
    const writes: Array<string> = [];
    /** The names of the functions and constants a node is inside, innermost first. */
    const enclosing = (node: ts.Node): ReadonlyArray<string> => {
      if (ts.isSourceFile(node)) return [];
      const maybeName =
        ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
          ? Option.map(Option.fromUndefinedOr(node.name), (name) => name.getText())
          : Option.none<string>();
      return [...Option.toArray(maybeName), ...enclosing(node.parent)];
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITES.includes(node.expression.name.text)) {
        // The table a write names: a literal one for an insert, the one an id is of for the rest (`Id` or `GenericId`).
        const maybeTable = Option.flatMap(Arr.head(node.arguments), (first) =>
          Option.fromNullOr(
            /"(workflows|registrationSummaries|registrationOverviews|registrationTimers)"/.exec(checker.typeToString(checker.getTypeAtLocation(first))),
          ),
        );
        if (Option.isSome(maybeTable)) {
          const where = Option.getOrElse(Arr.head(enclosing(node.parent)), () => "(top level)");
          writes.push(`${relative(root, node.getSourceFile().fileName)} ${where} ${node.expression.name.text} ${maybeTable.value[0].slice(1, -1)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    for (const file of files) visit(Option.getOrThrow(Option.fromUndefinedOr(program.getSourceFile(file))));
    // Every write found is in the writer, and the writer's own writes are found, so the scan can see one elsewhere.
    expect(writes.filter((write) => !/^component\/store\.ts (writeWorkflowRow|writtenWorkflowRow) /.test(write))).toEqual([]);
    expect(writes.map((write) => write.split(" ").slice(2).join(" ")).sort()).toEqual([
      "delete registrationOverviews",
      "delete registrationSummaries",
      "delete registrationTimers",
      "delete workflows",
      "insert registrationOverviews",
      "insert registrationSummaries",
      "insert registrationTimers",
      "insert workflows",
      "patch workflows",
      "replace registrationOverviews",
      "replace registrationSummaries",
      "replace registrationTimers",
      "replace workflows",
    ]);
  }, 60_000);

  test("agrees with its row after every mutation that changes one, and goes with it", async () => {
    const backend = makeBackend();
    const changes: ReadonlyArray<{ readonly name: string; readonly change: () => Promise<unknown> }> = [
      { name: "registered", change: () => backend.mutation(api.workflows.register, { graph, package: { name: "pkg", version: "1.0.0" } }) },
      { name: "another registered", change: () => backend.mutation(api.workflows.register, { graph: other }) },
      {
        name: "registered again, with another graph and package, paused",
        change: () => backend.mutation(api.workflows.register, { graph: longer, package: { name: "pkg", version: "1.1.0" }, paused: true }),
      },
      { name: "resumed", change: () => backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: false }) },
      { name: "paused", change: () => backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true }) },
      { name: "budgets set", change: () => backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 2, cpu: 0 } }) },
      { name: "run limit set", change: () => backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, limit: 3 }) },
      { name: "run limit taken off", change: () => backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, ...nulls("limit") }) },
      {
        name: "a retention pass recorded",
        change: () => backend.mutation(internal.retention.recordPass, { workflow: WORKFLOW, at: START, runs: 0, turnTasks: 0, scheduleNext: true }),
      },
      { name: "registered with no package", change: () => backend.mutation(api.workflows.register, { graph: longer }) },
      { name: "removed", change: () => backend.mutation(api.workflows.remove, { workflow: WORKFLOW }) },
    ];
    const seen: Array<{ readonly name: string; readonly copies: number }> = [];
    for (const { name, change } of changes) {
      await change();
      const { copies, fromRows, overviews, overviewsFromRows, timers, timersFromRows } = await copiesAndRows(backend);
      expect({ name, copies, overviews, timers }).toEqual({ name, copies: fromRows, overviews: overviewsFromRows, timers: timersFromRows });
      seen.push({ name, copies: copies.length });
    }
    expect(seen.map(({ copies }) => copies)).toEqual([1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1]);
    // What is left is `other`'s copies alone, as its registration made them.
    const { copies, overviews } = await copiesAndRows(backend);
    expect(copies).toEqual([{ name: "other", graphHash: graphHashOf(other), budgets: { agents: 0, cpu: 1 }, paused: false }]);
    expect(overviews).toEqual([{ name: "other", graphHash: graphHashOf(other), version: expect.any(String), budgets: { agents: 0, cpu: 1 } }]);
  });

  test("is answered from the row where no copy was written, and the row's next write writes one", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph, package: { name: "pkg", version: "1.0.0" } });
    // As a row an older release registered: it has no copy.
    await backend.run(async ({ db }) => {
      for (const copy of await db.query("registrationSummaries").withIndex("by_creation_time").take(64)) await db.delete(copy._id);
    });
    const fromRow = { graphHash: graphHashOf(graph), budgets: { agents: 0, cpu: 1 }, paused: false, package: { name: "pkg", version: "1.0.0" } };
    expect(Option.fromNullOr(await backend.query(api.workflows.registrationSummary, { workflow: WORKFLOW }))).toEqual(Option.some(fromRow));
    expect(Option.fromNullOr(await backend.query(api.workflows.registrationSummary, { workflow: "elsewhere" }))).toEqual(Option.none());
    await backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 4 } });
    const { copies, fromRows } = await copiesAndRows(backend);
    expect({ copies: copies.length, agree: copies }).toEqual({ copies: 1, agree: fromRows });
  });

  test("left stale by an older release after a rollback, only makes a machine ask; take goes by the row, and registration repairs it", async () => {
    const backend = makeBackend();
    await backend.mutation(api.workflows.register, { graph, package: { name: "pkg", version: "1.0.0" } });
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: {} });
    // An older release, which knows no copy, pauses the workflow and sets its budget to 0 on the row alone.
    await backend.run(async ({ db }) => {
      const row = Option.getOrThrow(Arr.head(await db.query("workflows").withIndex("by_creation_time").take(1)));
      await db.patch(row._id, { paused: true, budgets: { agents: 0, cpu: 0 } });
    });
    const installed = {
      graphHash: graphHashOf(graph),
      steps: Arr.getSomes([Option.map(findWaitedStep(graph, "check"), ({ budget, places }) => ({ step: "check", budget, places: [...places] }))]),
    };
    const watched = () => backend.query(api.worker.takeableSteps, { workflow: WORKFLOW, steps: ["check"], installed });
    // Between the push and the registration: the stale copy says a task could be handed out, and `take` hands out none.
    expect((await found(watched())).map(({ step }) => step)).toEqual(["check"]);
    const maybeTaken = Option.fromNullOr(
      await backend.mutation(api.worker.take, { worker: "laptop", steps: [{ workflow: WORKFLOW, step: "check" }], leaseMs: 60_000 }),
    );
    expect(maybeTaken).toEqual(Option.none());
    // The deploy registers every workflow: the copy is the row's again, and the machine stops asking.
    await backend.mutation(api.workflows.register, { graph, package: { name: "pkg", version: "1.0.0" } });
    const { copies, fromRows } = await copiesAndRows(backend);
    expect(copies).toEqual(fromRows);
    expect(copies).toMatchObject([{ paused: true, budgets: { agents: 0, cpu: 0 } }]);
    expect(Option.fromNullOr(await watched())).toEqual(Option.some([]));
  });
});
