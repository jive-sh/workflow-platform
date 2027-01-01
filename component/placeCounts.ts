import { ConvexError } from "convex/values";
import { Option } from "effect";
import { createsTasks, manualPlaceOf, type WorkflowGraph } from "../src/graph";
import { admissionPlaces, inProgressTasks } from "./admission";
import type { Doc } from "./_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "./_generated/server";
import { everyRow } from "../src/rows";

/**
 * The most flows of a workflow without maintained counts that are counted in one read. An organization counts them and
 * registers the workflow, which counts them again, in one transaction, and Convex refuses one that scans 32,000 documents.
 */
const MOST_FLOWS = 15_000;

/** The flows of a workflow in the order of their places, one more than `MOST_FLOWS` when it has more. */
const flowsToCount = (db: DatabaseReader, workflow: string) =>
  db
    .query("flows")
    .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow))
    .take(MOST_FLOWS + 1);

export interface PlaceCount {
  readonly count: number;
  readonly arrivalCount: number;
}

const ZERO_COUNT: PlaceCount = { count: 0, arrivalCount: 0 };

/** Whether `eventId` is an arrival event of `graph` (creates tasks, so its flows count toward `inProgress`). */
export const isArrivalEvent = (graph: WorkflowGraph, eventId: string): boolean => graph.events.some((event) => event.id === eventId && createsTasks(event));

const findState = async (db: DatabaseReader, workflow: string) =>
  Option.fromNullOr(
    await db
      .query("placeCountState")
      .withIndex("by_workflow", (q) => q.eq("workflow", workflow))
      .unique(),
  );

/** Whether `placeCounts` has been initialized for `workflow`. */
export const isPlaceCountsInitialized = async (db: DatabaseReader, workflow: string): Promise<boolean> =>
  Option.exists(await findState(db, workflow), (row) => row.initialized);

/** Marks a newly registered workflow's `placeCounts` as initialized (0 flows exist). */
export const markPlaceCountsInitialized = async (db: DatabaseWriter, workflow: string): Promise<void> => {
  const maybeState = await findState(db, workflow);
  if (Option.isNone(maybeState)) await db.insert("placeCountState", { workflow, initialized: true });
  else if (!maybeState.value.initialized) await db.patch(maybeState.value._id, { initialized: true });
};

/**
 * Atomically backfills `placeCounts` for a pre-existing workflow on its first registration after upgrade.
 * Leaves `placeCounts` uninitialized (so `workflows.counts` refuses to answer) if the workflow exceeds `MOST_FLOWS`: counts
 * that started from some of its flows would stay wrong.
 */
export const initializePlaceCounts = async (db: DatabaseWriter, workflow: Doc<"workflows">): Promise<boolean> => {
  if (await isPlaceCountsInitialized(db, workflow.name)) return true;
  const flows = await flowsToCount(db, workflow.name);
  if (flows.length > MOST_FLOWS) return false;
  for (;;) {
    const existing = await db
      .query("placeCounts")
      .withIndex("by_workflow_place", (q) => q.eq("workflow", workflow.name))
      .take(256);
    if (existing.length === 0) break;
    for (const row of existing) await db.delete(row._id);
  }
  const arrivalEvents = new Set(workflow.graph.events.filter(createsTasks).map((event) => event.id));
  const totals = new Map<string, { count: number; arrivalCount: number }>();
  for (const flow of flows) {
    const current = Option.getOrElse(Option.fromUndefinedOr(totals.get(flow.place)), () => ({ count: 0, arrivalCount: 0 }));
    current.count += 1;
    if (arrivalEvents.has(flow.startedBy)) current.arrivalCount += 1;
    totals.set(flow.place, current);
  }
  for (const [place, { count, arrivalCount }] of totals) {
    await db.insert("placeCounts", { workflow: workflow.name, place, count, arrivalCount });
  }
  await markPlaceCountsInitialized(db, workflow.name);
  return true;
};

const adjustPlaceCount = async (
  db: DatabaseWriter,
  input: { readonly workflow: string; readonly place: string; readonly delta: number; readonly arrivalDelta: number },
): Promise<void> => {
  const maybeRow = Option.fromNullOr(
    await db
      .query("placeCounts")
      .withIndex("by_workflow_place", (q) => q.eq("workflow", input.workflow).eq("place", input.place))
      .unique(),
  );
  if (Option.isNone(maybeRow)) {
    const count = Math.max(0, input.delta);
    const arrivalCount = Math.max(0, input.arrivalDelta);
    if (count > 0 || arrivalCount > 0) await db.insert("placeCounts", { workflow: input.workflow, place: input.place, count, arrivalCount });
    return;
  }
  const row = maybeRow.value;
  const count = Math.max(0, row.count + input.delta);
  const arrivalCount = Math.max(0, row.arrivalCount + input.arrivalDelta);
  if (count === 0 && arrivalCount === 0) await db.delete(row._id);
  else await db.patch(row._id, { count, arrivalCount });
};

/** Updates `placeCounts` when a flow is inserted into `place`. */
export const recordFlowInserted = async (
  db: DatabaseWriter,
  input: { readonly workflow: string; readonly place: string; readonly isArrival: boolean },
): Promise<void> => {
  if (!(await isPlaceCountsInitialized(db, input.workflow))) return;
  await adjustPlaceCount(db, { workflow: input.workflow, place: input.place, delta: 1, arrivalDelta: input.isArrival ? 1 : 0 });
};

/** Updates `placeCounts` when a flow moves between two distinct places. */
export const recordFlowMoved = async (
  db: DatabaseWriter,
  input: { readonly workflow: string; readonly fromPlace: string; readonly toPlace: string; readonly isArrival: boolean },
): Promise<void> => {
  if (input.fromPlace === input.toPlace) return;
  if (!(await isPlaceCountsInitialized(db, input.workflow))) return;
  const arrivalDelta = input.isArrival ? 1 : 0;
  await adjustPlaceCount(db, { workflow: input.workflow, place: input.fromPlace, delta: -1, arrivalDelta: -arrivalDelta });
  await adjustPlaceCount(db, { workflow: input.workflow, place: input.toPlace, delta: 1, arrivalDelta });
};

/** Updates `placeCounts` when a flow is deleted from `place`. */
export const recordFlowDeleted = async (
  db: DatabaseWriter,
  input: { readonly workflow: string; readonly place: string; readonly isArrival: boolean },
): Promise<void> => {
  if (!(await isPlaceCountsInitialized(db, input.workflow))) return;
  await adjustPlaceCount(db, { workflow: input.workflow, place: input.place, delta: -1, arrivalDelta: input.isArrival ? -1 : 0 });
};

/** Deletes all maintained place count rows and state for a removed workflow. */
export const deleteWorkflowPlaceCounts = async (db: DatabaseWriter, workflow: string): Promise<void> => {
  for (;;) {
    const rows = await db
      .query("placeCounts")
      .withIndex("by_workflow_place", (q) => q.eq("workflow", workflow))
      .take(256);
    if (rows.length === 0) break;
    for (const row of rows) await db.delete(row._id);
  }
  const maybeState = await findState(db, workflow);
  if (Option.isSome(maybeState)) await db.delete(maybeState.value._id);
};

/** Reads all maintained place counts for `workflow`, or none if not yet initialized. */
export const readPlaceCounts = async (db: DatabaseReader, workflow: string): Promise<Option.Option<ReadonlyMap<string, PlaceCount>>> => {
  if (!(await isPlaceCountsInitialized(db, workflow))) return Option.none();
  const rows = await everyRow(`the places of ${workflow} that hold tasks`, (most) =>
    db
      .query("placeCounts")
      .withIndex("by_workflow_place", (q) => q.eq("workflow", workflow))
      .take(most),
  );
  return Option.some(new Map(rows.map((row) => [row.place, { count: row.count, arrivalCount: row.arrivalCount }] as const)));
};

/** Reads one place's count from a `readPlaceCounts` map, defaulting to zeros. */
export const countAtPlace = (counts: ReadonlyMap<string, PlaceCount>, place: string): PlaceCount =>
  Option.getOrElse(Option.fromUndefinedOr(counts.get(place)), () => ZERO_COUNT);

/**
 * Reads per-place task counts and `inProgress` for `workflows.counts` in O(places) from `placeCounts`, falling back
 * to counting every flow only while a pre-upgrade workflow has not yet been re-registered. One with more than
 * `MOST_FLOWS` is refused: what waits and runs comes after what ended, so a part of them would show no work under way.
 */
export const readWorkflowPlaceTotals = async (
  db: DatabaseReader,
  workflow: Pick<Doc<"workflows">, "name" | "graph">,
): Promise<{ readonly tasksAt: (place: string) => number; readonly inProgress: number }> => {
  const places = admissionPlaces(workflow.graph);
  const maybeCounts = await readPlaceCounts(db, workflow.name);
  if (Option.isSome(maybeCounts)) {
    const byPlace = maybeCounts.value;
    return {
      tasksAt: (place) => countAtPlace(byPlace, place).count,
      inProgress: [...places.progressPlaces, ...workflow.graph.steps.map((step) => manualPlaceOf(step.id))].reduce(
        (total, place) => total + countAtPlace(byPlace, place).arrivalCount,
        0,
      ),
    };
  }
  const flows = await flowsToCount(db, workflow.name);
  if (flows.length > MOST_FLOWS) {
    throw new ConvexError({
      tag: "TooManyRows",
      message: `workflow ${workflow.name} has more than ${MOST_FLOWS} tasks from before the platform kept count of them, more than one transaction counts`,
    });
  }
  return {
    tasksAt: (place) => flows.filter((flow) => flow.place === place).length,
    inProgress: inProgressTasks(places, flows).size,
  };
};

/** The tasks an operator moved to each step that wait in its manual-entry queue, as `workflows.counts` gives them: no field while none do. */
export const manualCountsOf = (graph: WorkflowGraph, tasksAt: (place: string) => number) => {
  const counted = graph.steps.map((step) => ({ step: step.id, tasks: tasksAt(manualPlaceOf(step.id)) }));
  const manual = counted.filter(({ tasks }) => tasks > 0);
  return manual.length > 0 ? { manual } : {};
};
