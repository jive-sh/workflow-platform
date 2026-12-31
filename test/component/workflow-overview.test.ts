import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Record } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { readOverview, readRegistered, readRegisteredCounts } from "../../component/workflows";
import { type GraphLine, lineIdOf, type WorkflowGraph } from "../../src/graph";
import { optionalField } from "../../src/optional-field";
import { nulls } from "../nulls";
import { found } from "../present";
import { type Read, recordReads } from "../reads";
import { modules } from "./modules";

/*
 * `workflows.overview`, which the organization's list of its workflows asks once per workflow with the graph it installs
 * (#68). It answers what `workflows.get` and `workflows.counts` answered together, field by field, in every state a
 * workflow can be in, and reads no `workflows` row, so no graph, while the graph registered is the one installed.
 */

const START = Date.parse("2027-01-01T00:00:00Z");
const MINUTE = 60_000;
const WORKFLOW = "listed";
const PACKAGE = { name: "jive-agentic-workflow-listed", version: "1.0.0" };

const line = (ends: Pick<GraphLine, "from" | "to">): GraphLine => ({ ...ends, id: lineIdOf(ends) });
/** An agent step and a code step, an end state a task waits at with a line out of it, and one it only ends at. */
const graphNamed = (name: string): WorkflowGraph => ({
  name,
  events: [{ id: "arrive", kind: "task" }],
  steps: [
    { id: "write", kind: "agent", endStates: ["ok", "hold"] },
    { id: "check", kind: "code", endStates: ["ok"] },
  ],
  endStates: ["done", "parked"],
  lines: [
    line({ from: { event: "arrive" }, to: { step: "write" } }),
    line({ from: { step: "write", endState: "ok" }, to: { step: "check" } }),
    line({ from: { step: "write", endState: "hold" }, to: { end: "parked" } }),
    line({ from: { end: "parked" }, to: { step: "check" } }),
    line({ from: { step: "check", endState: "ok" }, to: { end: "done" } }),
  ],
  budgets: { agents: 2, cpu: 2 },
});
const graph = graphNamed(WORKFLOW);
/** The same workflow as another version of the app installs it: one more end state. */
const another: WorkflowGraph = { ...graph, endStates: [...graph.endStates, "withdrawn"] };
/** At most one task in progress for each value of its `name` field. */
const perName: WorkflowGraph = { ...graph, inProgress: { limit: 1, per: "name" } };

afterEach(() => {
  setSystemTime();
});

const makeBackend = () => {
  setSystemTime(new Date(START));
  return convexTest(schema, modules);
};
type Backend = ReturnType<typeof makeBackend>;

/** What `workflows.get` and `workflows.counts` answered together, as the list used them: none for a workflow not registered. */
const answeredBefore = async (backend: Backend, workflow: string) => {
  const maybeRegistered = Option.fromNullOr(await backend.query(api.workflows.get, { workflow }));
  if (Option.isNone(maybeRegistered)) return Option.none();
  const counts = await backend.query(api.workflows.counts, { workflow });
  return Option.some({
    version: maybeRegistered.value.version,
    ...optionalField("package", Option.fromUndefinedOr(maybeRegistered.value.package)),
    counts,
  });
};

/** What `workflows.overview` answers, asked with `installed`. */
const answeredNow = async (backend: Backend, workflow: string, installed: WorkflowGraph) =>
  Option.fromNullOr(await backend.query(api.workflows.overview, { workflow, installed }));

/** What reading the overview read, by table: the documents and their JSON characters. */
const readsOfOverview = (backend: Backend, workflow: string, installed: WorkflowGraph) =>
  backend.run(async ({ db }) => {
    const reads: Array<Read> = [];
    await readOverview(recordReads(db, reads), workflow, installed);
    return reads;
  });
const documentsOf = (reads: ReadonlyArray<Read>, table: string) => reads.filter((read) => read.table === table).reduce((sum, read) => sum + read.documents, 0);

/** Both answers, which must be the same, and how many `workflows` rows and copies the overview read for its own. */
const compared = async (backend: Backend, installed: WorkflowGraph) => {
  const maybeBefore = await answeredBefore(backend, WORKFLOW);
  const maybeNow = await answeredNow(backend, WORKFLOW, installed);
  const reads = await readsOfOverview(backend, WORKFLOW, installed);
  return { maybeBefore, maybeNow, rows: documentsOf(reads, "workflows"), copies: documentsOf(reads, "registrationOverviews") };
};

/**
 * A registered workflow with tasks waiting on a line, in both steps, waiting at an end state and ended at another, and a
 * step running in each budget. Each call happens a minute after the last, so the queues' order is the order of the calls.
 */
const busy = async (installed: WorkflowGraph = graph) => {
  const backend = makeBackend();
  const minutes = { passed: 0 };
  const later = () => {
    minutes.passed += 1;
    setSystemTime(new Date(START + minutes.passed * MINUTE));
  };
  const takeAt = (step: string) => {
    later();
    return found(backend.mutation(api.worker.take, { worker: "w", steps: [{ workflow: WORKFLOW, step }], leaseMs: 10 * MINUTE }));
  };
  const completeAs = (run: Id<"stepRuns">, endState: string) => {
    later();
    return backend.mutation(api.worker.complete, { workflow: WORKFLOW, run, endState });
  };
  await backend.mutation(api.workflows.register, { graph: installed, package: PACKAGE });
  for (const name of ["a", "b", "c", "d", "e", "f"]) {
    later();
    await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: { name } });
  }
  const first = await takeAt("write");
  const second = await takeAt("write");
  await completeAs(first.run, "ok");
  await completeAs(second.run, "hold");
  // `a` ends at done, `b` waits at parked, then `c` joins it there.
  await completeAs((await takeAt("check")).run, "ok");
  await completeAs((await takeAt("write")).run, "hold");
  // `b` runs in check and `d` in write; `e` and `f` wait on the first line.
  await takeAt("check");
  await takeAt("write");
  return backend;
};

describe("the overview of a workflow", () => {
  test("registered with the graph installed is what get and counts answered, read from its copy and no row", async () => {
    const backend = await busy();
    const { maybeBefore, maybeNow, rows, copies } = await compared(backend, graph);
    expect(maybeNow).toEqual(maybeBefore);
    expect({ rows, copies }).toEqual({ rows: 0, copies: 1 });
    // Tasks are on a line, in both steps, waiting at an end state and ended, and a step runs in each budget.
    const { counts } = Option.getOrThrow(maybeNow);
    expect(counts.lines.some(({ tasks }) => tasks > 0)).toBe(true);
    expect(counts.steps.every(({ tasks }) => tasks > 0)).toBe(true);
    expect(counts.ends.every(({ tasks }) => tasks > 0)).toBe(true);
    expect([counts.budgets.agents.inUse, counts.budgets.cpu.inUse].every((inUse) => inUse > 0)).toBe(true);
    expect(Option.flatMap(maybeNow, (listed) => Option.fromUndefinedOr(listed.package))).toEqual(Option.some(PACKAGE));
  });

  test("not registered is none, and reads neither a copy nor a row", async () => {
    const backend = makeBackend();
    const { maybeBefore, maybeNow, rows, copies } = await compared(backend, graph);
    expect({ maybeBefore, maybeNow, rows, copies }).toEqual({ maybeBefore: Option.none(), maybeNow: Option.none(), rows: 0, copies: 0 });
  });

  test("registered with another graph than the one installed is what get and counts answered of the graph registered, read from the row once", async () => {
    const backend = await busy();
    const { maybeBefore, maybeNow, rows } = await compared(backend, another);
    expect(maybeNow).toEqual(maybeBefore);
    expect(rows).toBe(1);
  });

  test.each([
    { name: "paused", change: (backend: Backend) => backend.mutation(api.workflows.setPaused, { workflow: WORKFLOW, paused: true }) },
    { name: "with an owner's run limit", change: (backend: Backend) => backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, limit: 3 }) },
    {
      name: "with its run limit taken off again",
      change: async (backend: Backend) => {
        await backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, limit: 3 });
        await backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, ...nulls("limit") });
      },
    },
    {
      name: "with budgets set",
      change: (backend: Backend) => backend.mutation(api.workflows.setBudgets, { workflow: WORKFLOW, budgets: { agents: 0, cpu: 5 } }),
    },
    { name: "registered again with no package", change: (backend: Backend) => backend.mutation(api.workflows.register, { graph }) },
  ])("$name is what get and counts answered, read from its copy", async ({ change }) => {
    const backend = await busy();
    await change(backend);
    const { maybeBefore, maybeNow, rows, copies } = await compared(backend, graph);
    expect(maybeNow).toEqual(maybeBefore);
    expect({ rows, copies }).toEqual({ rows: 0, copies: 1 });
  });

  test("with a run limit for each value of a field, and an owner's over it, is what get and counts answered", async () => {
    const backend = await busy(perName);
    const per = await compared(backend, perName);
    expect(per.maybeNow).toEqual(per.maybeBefore);
    expect(Option.map(per.maybeNow, ({ counts }) => counts.runLimit)).toMatchObject(Option.some({ per: { field: "name", limit: 1 }, overridden: false }));
    await backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, limit: 4 });
    const overridden = await compared(backend, perName);
    expect(overridden.maybeNow).toEqual(overridden.maybeBefore);
    expect(Option.map(overridden.maybeNow, ({ counts }) => counts.runLimit)).toMatchObject(Option.some({ limit: 4, overridden: true }));
    expect({ rows: overridden.rows, copies: overridden.copies }).toEqual({ rows: 0, copies: 1 });
  });

  test("registered by a release that kept no copy of it is read from the row until its next registration writes one", async () => {
    const backend = await busy();
    await backend.mutation(api.workflows.setRunLimit, { workflow: WORKFLOW, limit: 3 });
    await backend.run(async ({ db }) => {
      for (const copy of await db.query("registrationOverviews").withIndex("by_creation_time").take(64)) await db.delete(copy._id);
    });
    const fromRow = await compared(backend, graph);
    expect(fromRow.maybeNow).toEqual(fromRow.maybeBefore);
    expect({ rows: fromRow.rows, copies: fromRow.copies }).toEqual({ rows: 1, copies: 0 });
    // The deploy registers every workflow, which writes the copy.
    await backend.mutation(api.workflows.register, { graph, package: PACKAGE });
    const fromCopy = await compared(backend, graph);
    expect(fromCopy.maybeNow).toEqual(fromCopy.maybeBefore);
    expect({ rows: fromCopy.rows, copies: fromCopy.copies }).toEqual({ rows: 0, copies: 1 });
  });
});

/** Nine workflows, one of them with 2,000 tasks waiting on its first line, as an organization's list reads them. */
const NINE = Array.from({ length: 9 }, (_unused, n) => `listed${n + 1}`);
const WAITING = 2000;

test(`the list of nine workflows reads no row, and one with ${WAITING} tasks waiting reads one count for them`, async () => {
  const backend = makeBackend();
  for (const name of NINE) await backend.mutation(api.workflows.register, { graph: graphNamed(name), package: { ...PACKAGE, name } });
  const crowded = Option.getOrThrow(Arr.head(NINE));
  for (let n = 0; n < WAITING; n += 1) await backend.mutation(api.tasks.create, { workflow: crowded, fields: { name: `${n}` } });
  const { before, after, crowdedPlaces, rowBytes } = await backend.run(async ({ db }) => {
    const beforeReads: Array<Read> = [];
    const afterReads: Array<Read> = [];
    const crowdedReads: Array<Read> = [];
    for (const name of NINE) {
      const recorded = recordReads(db, beforeReads);
      if (Option.isSome(await readRegistered(recorded, name))) await readRegisteredCounts(recorded, name);
      await readOverview(recordReads(db, name === crowded ? crowdedReads : afterReads), name, graphNamed(name));
    }
    const rows = await db.query("workflows").withIndex("by_creation_time").take(16);
    return {
      before: beforeReads,
      after: [...afterReads, ...crowdedReads],
      crowdedPlaces: documentsOf(crowdedReads, "placeCounts"),
      rowBytes: rows.reduce((sum, row) => sum + JSON.stringify(row).length, 0),
    };
  });
  const bytes = (reads: ReadonlyArray<Read>) => reads.reduce((sum, read) => sum + read.bytes, 0);
  const byTable = (reads: ReadonlyArray<Read>) =>
    reads.reduce<Readonly<Record<string, number>>>(
      (sums, read) => ({ ...sums, [read.table]: Option.getOrElse(Record.get(sums, read.table), () => 0) + read.documents }),
      {},
    );
  // Before: each workflow's row twice, its place count state, its counts and its running steps.
  expect(byTable(before)).toEqual({ workflows: 18, placeCountState: 9, placeCounts: 1, stepRuns: 0 });
  // After: each workflow's copy instead of its row, and the rest as before. The 2,000 waiting tasks are one count.
  expect(byTable(after)).toEqual({ registrationOverviews: 9, placeCountState: 9, placeCounts: 1, stepRuns: 0 });
  expect(crowdedPlaces).toBe(1);
  // Nothing read before is left out but the two rows, which held every graph.
  expect(bytes(before)).toBeGreaterThanOrEqual(2 * rowBytes);
  expect(bytes(after)).toBeLessThan(bytes(before) - 2 * rowBytes + 9 * 400);
}, 600_000);
