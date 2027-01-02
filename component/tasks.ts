import { paginationOptsValidator } from "convex/server";
import { affinityBranchValidator } from "../src/affinity-branch";
import { migrationArgs, migrationOwnerValidator, type TaskSnapshot } from "../src/migration";
import { compareValues, ConvexError, convexToJson, type Infer, type Value, v } from "convex/values";
import { Array as Arr, Option, Predicate, Struct } from "effect";
import { modelChoiceValidator } from "../src/model-selection";
import {
  createsTasks,
  endStateOfPlace,
  lineFrom,
  noteWriterValidator,
  inputPlacesOf,
  manualPlaceOf,
  manualStepOfPlace,
  parentRefValidator,
  placeAtStartOf,
  placeRefValidator,
  skippedOtherValidator,
  stepOfPlace,
  stepReportedValidator,
  stepSpendValidator,
  stepUsedValidator,
  taskFileValidator,
  taskAtOf,
  taskAtValidator,
  taskNoteValidator,
  type WorkflowGraph,
} from "../src/graph";
import type { Doc, Id } from "./_generated/dataModel";
import { type DatabaseReader, type DatabaseWriter, internalMutation, mutation, query, type QueryCtx } from "./_generated/server";
import { withdrawalValidator } from "./schema";
import { keyClaimArgs, keyClaimResult, taskStatus, taskStatusResult } from "../src/workflows/component-validators";
import * as Engine from "./engine";
import { runEngine } from "./runEngine";
import { notesOfTask, notesPageOf } from "./notes";
import { recordFlowInserted } from "./placeCounts";
import { optionalField } from "../src/optional-field";
import { everyRow, rowsUntilFound } from "../src/rows";
import { findWorkflow } from "./store";
import { claimedKeysOf, dropClaimedKey, findKeyClaim, recordKeyClaim } from "./keyClaims";
import { MOST_CLAIMS_PER_TASK } from "../src/definition/tasks";

/** A task arrives: through the workflow's task event, or through a named request event. Fields are already encoded by the task schema. */
export const create = mutation({
  args: {
    workflow: v.string(),
    event: v.optional(v.string()),
    fields: v.any(),
    files: v.optional(v.array(taskFileValidator)),
    parent: v.optional(parentRefValidator),
    affinityBranch: v.optional(affinityBranchValidator),
  },
  returns: v.id("tasks"),
  handler: (ctx, args) =>
    runEngine(
      ctx,
      Engine.createTask({
        workflow: args.workflow,
        maybeEvent: Option.fromUndefinedOr(args.event),
        fields: args.fields,
        files: Option.getOrElse(Option.fromUndefinedOr(args.files), () => []),
        maybeParent: Option.fromUndefinedOr(args.parent),
        maybeAffinityBranch: Option.fromUndefinedOr(args.affinityBranch),
      }),
    ),
});

/** Replaces a task's fields (and files, when given); every change event watching a field that changed starts a flow. */
export const setFields = mutation({
  args: { task: v.id("tasks"), fields: v.any(), files: v.optional(v.array(taskFileValidator)) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.setTaskFields({ task: args.task, fields: args.fields, maybeFiles: Option.fromUndefinedOr(args.files) }));
  },
});

const stepRunValidator = v.object({
  step: v.string(),
  status: v.string(),
  worker: v.optional(v.string()),
  startedAt: v.number(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  call: v.number(),
  version: v.string(),
  spend: stepSpendValidator,
  /** What the step reported beside what was measured, where it reported any (`stepReportedValidator`). */
  reported: v.optional(stepReportedValidator),
  used: stepUsedValidator,
  agent: v.optional(v.string()),
  modelChoice: v.optional(modelChoiceValidator),
  files: v.array(v.string()),
  note: v.optional(v.string()),
  transcripts: v.array(taskFileValidator),
  skippedOthers: v.optional(v.array(skippedOtherValidator)),
});

/** How many of a task's step runs `get` gives: the newest, since a task in progress keeps every run however many. */
export const MOST_TASK_RUNS = 1024;

/**
 * A task as it is now: its fields, files, every place its flows are, and the record of the steps it went through: its
 * newest `MOST_TASK_RUNS` step runs, oldest first, and `olderStepRunsLeftOut: true` only when it has older ones, so the
 * answer for a task with no more runs than that is what it was before 6.6.0.
 */
export const get = query({
  // Any string, so a task id that came from outside, such as another task's run writing to it, reads as no task.
  args: { task: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      id: v.id("tasks"),
      createdAt: v.optional(v.number()),
      workflow: v.string(),
      fields: v.any(),
      files: v.array(taskFileValidator),
      endedAs: v.optional(v.string()),
      withdrawn: v.optional(withdrawalValidator),
      parent: v.optional(parentRefValidator),
      affinityBranch: v.optional(affinityBranchValidator),
      places: v.array(v.object({ startedBy: v.string(), place: v.string() })),
      stepRuns: v.array(stepRunValidator),
      olderStepRunsLeftOut: v.optional(v.literal(true)),
    }),
  ),
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("tasks", args.task));
    const maybeTask = Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeTask)) return;
    const task = maybeTask.value;
    const fields: unknown = task.fields;
    const flows = await ctx.db
      .query("flows")
      .withIndex("by_task_started_by", (q) => q.eq("task", task._id))
      .take(256);
    const newestRuns = await ctx.db
      .query("stepRuns")
      .withIndex("by_task", (q) => q.eq("task", task._id))
      .order("desc")
      .take(MOST_TASK_RUNS + 1);
    const runs = newestRuns.slice(0, MOST_TASK_RUNS).toReversed();
    return {
      id: task._id,
      ...optionalField("createdAt", Option.fromUndefinedOr(task.createdAt)),
      workflow: task.workflow,
      fields,
      files: task.files,
      ...optionalField("endedAs", Option.fromUndefinedOr(task.endedAs)),
      ...optionalField("withdrawn", Option.fromUndefinedOr(task.withdrawn)),
      ...optionalField("parent", Option.fromUndefinedOr(task.parent)),
      ...optionalField("affinityBranch", Option.fromUndefinedOr(task.affinityBranch)),
      places: flows.map((flow) => ({ startedBy: flow.startedBy, place: flow.place })),
      stepRuns: runs.map((run) => ({
        step: run.step,
        status: run.status,
        call: run.call,
        version: run.version,
        spend: run.spend,
        ...optionalField("reported", Option.fromUndefinedOr(run.reported)),
        used: run.used,
        files: run.files,
        transcripts: run.transcripts,
        ...optionalField("agent", Option.fromUndefinedOr(run.agent)),
        ...optionalField("modelChoice", Option.fromUndefinedOr(run.modelChoice)),
        startedAt: run.startedAt,
        ...optionalField("worker", Option.fromUndefinedOr(run.worker)),
        ...optionalField("endedAt", Option.fromUndefinedOr(run.endedAt)),
        ...optionalField("endState", Option.fromUndefinedOr(run.endState)),
        ...optionalField("error", Option.fromUndefinedOr(run.error)),
        ...optionalField("note", Option.fromUndefinedOr(run.note)),
        ...optionalField("skippedOthers", Option.fromUndefinedOr(run.skippedOthers)),
      })),
      ...(newestRuns.length > MOST_TASK_RUNS ? { olderStepRunsLeftOut: true as const } : {}),
    };
  },
});

type TaskStatus = Infer<typeof taskStatus>;
/** Where one of a task's flows is: every status but a withdrawal, which is the task's. */
type FlowStatus = Exclude<TaskStatus, { readonly state: "withdrawn" }>;

/**
 * What `status` answers, read from the task's row, its workflow's registered graph and the one flow each task-creating
 * event started for it: never its step runs or the flows its change events started, so it reads as many rows for a task
 * that went through its steps a thousand times as for a new one. The place of its arrival flow says where it is; a task
 * with flows from more than one such event is told by the one furthest along: in a step before queued before ended.
 */
export const readTaskStatus = async (db: DatabaseReader, task: string): Promise<Option.Option<TaskStatus>> => {
  const maybeId = Option.fromNullOr(db.normalizeId("tasks", task));
  const maybeTask = Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await db.get(maybeId.value));
  if (Option.isNone(maybeTask)) return Option.none();
  const row = maybeTask.value;
  const maybeWithdrawn = Option.fromUndefinedOr(row.withdrawn);
  if (Option.isSome(maybeWithdrawn)) return Option.some({ state: "withdrawn", endState: maybeWithdrawn.value.endState, at: maybeWithdrawn.value.at });
  const graph = Option.getOrThrowWith(await findWorkflow(db, row.workflow), () => new ConvexError(`workflow ${row.workflow} is not registered`)).graph;
  const fields: unknown = row.fields;
  const arrivals: Array<Doc<"flows">> = [];
  for (const event of graph.events.filter(createsTasks)) {
    const maybeFlow = Option.fromNullOr(
      await db
        .query("flows")
        .withIndex("by_task_started_by", (q) => q.eq("task", row._id).eq("startedBy", event.id))
        .first(),
    );
    arrivals.push(...Option.toArray(maybeFlow));
  }
  const statusOf = (flow: Doc<"flows">): FlowStatus => {
    const maybeStep = stepOfPlace(flow.place);
    if (Option.isSome(maybeStep)) return { state: "inStep", step: maybeStep.value, since: flow.enteredAt };
    // A line's queue is the line, or the end state it leaves from (`placeAtStartOf`).
    const maybeLine = Arr.findFirst(graph.lines, (line) => placeAtStartOf(line) === flow.place && "step" in line.to);
    // A task an operator moved to a step with several lines into it waits in the step's manual-entry queue (`manualPlaceOf`).
    const maybeLineTo = Option.flatMap(maybeLine, ({ to }) => ("step" in to ? Option.some(to.step) : Option.none()));
    const maybeNext = Option.isSome(maybeLineTo) ? maybeLineTo : manualStepOfPlace(flow.place);
    if (Option.isSome(maybeNext)) return { state: "queued", step: maybeNext.value };
    const maybeEnd = endStateOfPlace(flow.place);
    if (Option.isSome(maybeEnd)) return { state: "ended", endedAs: maybeEnd.value, at: flow.enteredAt, fields };
    throw new ConvexError(`task ${row._id} waits at ${flow.place}, which its registered graph has no line from`);
  };
  const rank: Readonly<Record<FlowStatus["state"], number>> = { inStep: 0, queued: 1, ended: 2 };
  const statuses = arrivals.map(statusOf).toSorted((a, b) => rank[a.state] - rank[b.state]);
  return Option.some(Option.getOrThrowWith(Arr.head(statuses), () => new ConvexError(`task ${row._id} has no flow from an event that creates tasks`)));
};

/** Where a task is now (`readTaskStatus`), or null for an id that is no task of this workflow. */
export const status = query({
  args: { task: v.string() },
  returns: taskStatusResult,
  handler: async (ctx, args) => {
    const maybeStatus = await readTaskStatus(ctx.db, args.task);
    if (Option.isNone(maybeStatus)) return;
    return maybeStatus.value;
  },
});

/** The tasks a flow of this task waits on in a sub-workflow step, by list entry; their fields live in the sub-workflow's component. */
export const subWorkflowTasks = query({
  args: { task: v.id("tasks") },
  returns: v.array(v.object({ entryIndex: v.number(), workflow: v.string(), task: v.optional(v.string()), endedAs: v.optional(v.string()) })),
  handler: async (ctx, args) => {
    const flows = await ctx.db
      .query("flows")
      .withIndex("by_task_started_by", (q) => q.eq("task", args.task))
      .take(256);
    const rows = [];
    for (const flow of flows) {
      rows.push(
        ...(await ctx.db
          .query("subWorkflowTasks")
          .withIndex("by_flow_entry", (q) => q.eq("flow", flow._id))
          .take(1024)),
      );
    }
    return rows.map((row) => ({
      entryIndex: row.entryIndex,
      workflow: row.workflow,
      ...optionalField("task", Option.fromUndefinedOr(row.task)),
      ...optionalField("endedAs", Option.fromUndefinedOr(row.endedAs)),
    }));
  },
});

/**
 * One entry a flow waiting here waits on: nothing once the flow has left the step, `task` once its task was made. The
 * workforce reads it in the transaction that would make the task, so an entry whose hook ran twice is made once.
 */
export const subWorkflowTaskOf = query({
  args: { flow: v.string(), entryIndex: v.number() },
  returns: v.union(v.null(), v.object({ task: v.optional(v.string()) })),
  handler: async (ctx, args) => {
    const maybeFlow = Option.fromNullOr(ctx.db.normalizeId("flows", args.flow));
    if (Option.isNone(maybeFlow)) return;
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("subWorkflowTasks")
        .withIndex("by_flow_entry", (q) => q.eq("flow", maybeFlow.value).eq("entryIndex", args.entryIndex))
        .unique(),
    );
    if (Option.isNone(maybeRow)) return;
    return optionalField("task", Option.fromUndefinedOr(maybeRow.value.task));
  },
});

/**
 * The first task the newest flow in sub-workflow step `step` waits for, when `startedBy` started that flow and the task
 * has not ended: `maybeTask` once the task was made. Tasks are taken in the order they were made, so while this one
 * waits to be taken no task of that flow, nor of a flow that entered the step before it, has been. Two reads: the newest
 * flow in the step, and the record of its first task.
 */
export const findUnendedFirstSubWorkflowTaskOfNewestFlow = async (
  db: DatabaseReader,
  input: { readonly workflow: string; readonly step: string; readonly startedBy: string },
): Promise<Option.Option<{ readonly maybeTask: Option.Option<string> }>> => {
  const maybeNewest = Option.filter(
    Option.fromNullOr(
      await db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", Engine.stepPlace(input.step)))
        .order("desc")
        .first(),
    ),
    (flow) => flow.startedBy === input.startedBy,
  );
  if (Option.isNone(maybeNewest)) return Option.none();
  const newest = maybeNewest.value;
  const maybeFirst = Option.filter(
    Option.fromNullOr(
      await db
        .query("subWorkflowTasks")
        .withIndex("by_flow_entry", (q) => q.eq("flow", newest._id).eq("entryIndex", 0))
        .unique(),
    ),
    (row) => Option.isNone(Option.fromUndefinedOr(row.endedAs)),
  );
  return Option.map(maybeFirst, (row) => ({ maybeTask: Option.fromUndefinedOr(row.task) }));
};

/** What `findUnendedFirstSubWorkflowTaskOfNewestFlow` finds, for the workforce to ask before a timer's turn (`timerTurnDue`). */
export const unendedFirstSubWorkflowTaskOfNewestFlow = query({
  args: { workflow: v.string(), step: v.string(), startedBy: v.string() },
  returns: v.union(v.null(), v.object({ task: v.optional(v.string()) })),
  handler: async (ctx, args) => {
    const maybeFirst = await findUnendedFirstSubWorkflowTaskOfNewestFlow(ctx.db, args);
    if (Option.isNone(maybeFirst)) return;
    return optionalField("task", maybeFirst.value.maybeTask);
  },
});

/**
 * Whether this task still waits for a step to take it: it is there, has not ended, and no step has run it. A run of a
 * task that has not ended is never deleted (`retention.ts`), so one read of its runs answers. Two reads.
 */
export const isWaitingToBeTaken = async (db: DatabaseReader, task: string): Promise<boolean> => {
  const maybeId = Option.fromNullOr(db.normalizeId("tasks", task));
  if (Option.isNone(maybeId)) return false;
  const maybeTask = Option.fromNullOr(await db.get(maybeId.value));
  if (Option.isNone(maybeTask) || Option.isSome(Option.fromUndefinedOr(maybeTask.value.endedAs))) return false;
  const maybeRun = Option.fromNullOr(
    await db
      .query("stepRuns")
      .withIndex("by_task", (q) => q.eq("task", maybeId.value))
      .first(),
  );
  return Option.isNone(maybeRun);
};

/** What `isWaitingToBeTaken` says of a task here, for the workforce to ask of a parent's sub-workflow task (`timerTurnDue`). */
export const waitsToBeTaken = query({
  args: { task: v.string() },
  returns: v.boolean(),
  handler: (ctx, args) => isWaitingToBeTaken(ctx.db, args.task),
});

/** Sends again what a sub-workflow step lost (`Engine.sweepSubWorkflowSteps`): the workforce's sweep runs it per workflow. */
export const sweepSubWorkflowSteps = mutation({
  args: { workflow: v.string(), olderThanMs: v.number(), upTo: v.number() },
  returns: v.object({ restarted: v.number(), continued: v.number() }),
  handler: (ctx, args) => runEngine(ctx, Engine.sweepSubWorkflowSteps(args)),
});

/** The workforce created the sub-workflow task for one entry of a flow waiting here. */
export const recordSubWorkflowTask = mutation({
  args: { flow: v.id("flows"), entryIndex: v.number(), task: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.recordSubWorkflowTask(args));
  },
});

/** The workforce relays that a sub-workflow task of a flow waiting here ended, with that task's fields. */
export const subWorkflowTaskEnded = mutation({
  args: { flow: v.id("flows"), entryIndex: v.number(), endState: v.string(), fields: v.any(), task: v.string(), workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.subWorkflowTaskEnded(args));
  },
});

/**
 * Sends a task back through a task or request event of its workflow, with new fields when given and `note` kept as
 * why: from the end state it stopped at onto that event's line. Fields are already encoded by the task schema.
 */
export const requeue = mutation({
  args: { task: v.id("tasks"), event: v.string(), fields: v.optional(v.any()), note: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.requeue({ task: args.task, event: args.event, maybeFields: Option.fromNullishOr(args.fields), note: args.note }));
  },
});

/**
 * Withdraws a task so that no step starts for it again (`Engine.withdraw`): it ends at `endState`, one of its workflow's
 * final end states, now or, when a step's run has it, as that run ends; `note` is kept as why. A task already withdrawn
 * answers when that was. A task in a step that acts outside the platform is refused (`TaskInProgress`) until it ends.
 */
export const withdraw = mutation({
  args: { task: v.id("tasks"), endState: v.string(), note: v.string() },
  returns: v.union(
    v.object({ outcome: v.literal("withdrawn") }),
    v.object({ outcome: v.literal("whenStepEnds"), step: v.string() }),
    v.object({ outcome: v.literal("alreadyWithdrawn"), at: v.number(), step: v.optional(v.string()) }),
  ),
  handler: async (ctx, args) => {
    const done = await runEngine(ctx, Engine.withdraw(args));
    if (done.outcome !== "alreadyWithdrawn") return done;
    return { outcome: done.outcome, at: done.at, ...optionalField("step", done.maybeStep) };
  },
});

/**
 * Everything said about a task, oldest first: its step runs' notes and the reasons calls sent it back. Past `MOST_NOTES`,
 * the newest that many, after a note saying that older ones are left out.
 */
export const notes = query({
  args: { task: v.id("tasks") },
  returns: v.array(taskNoteValidator),
  handler: async (ctx, args) => {
    const maybeTask = Option.fromNullOr(await ctx.db.get(args.task));
    return Option.isNone(maybeTask) ? [] : await notesOfTask(ctx.db, maybeTask.value);
  },
});

/** An object of values Convex can hold, as everything it stores and every argument is. */
const isStoredObject = (value: unknown): value is Record<string, Value> => Predicate.isObject(value);

/** Whether a task's fields equal every value of `where`; anything but an object asks for nothing, which every task matches. */
const matching =
  (where: unknown) =>
  (fields: unknown): boolean => {
    if (!isStoredObject(where)) return true;
    const wanted = Object.keys(where);
    return isStoredObject(fields) && compareValues(Struct.pick(fields, wanted), where) === 0;
  };

/** How many rows `find` reads of a range before it has to go on past them. */
const FIND_USUAL = 2048;

/**
 * How many tasks `find` reads by id, each an index range of its own, of which Convex allows a transaction 4,096. It picks
 * the tasks after them out of the workflow's own, read as one range.
 */
const FIND_BY_ID = 2048;

/** The flow that brought a task in, looked up by each event that can, whatever other flows the task has. */
const arrivalOf = async (
  db: DatabaseReader,
  input: { readonly task: Id<"tasks">; readonly arrivalEvents: ReadonlySet<string> },
): Promise<Option.Option<Doc<"flows">>> => {
  for (const event of [...input.arrivalEvents].sort()) {
    const maybeFlow = Option.fromNullOr(
      await db
        .query("flows")
        .withIndex("by_task_started_by", (q) => q.eq("task", input.task).eq("startedBy", event))
        .first(),
    );
    if (Option.isSome(maybeFlow)) return maybeFlow;
  }
  return Option.none();
};

/** The tasks whose arrival is at one of these places, place by place, the longest there first. */
async function* tasksArrivedAt(
  ctx: QueryCtx,
  input: { readonly workflow: string; readonly places: ReadonlyArray<string>; readonly arrivalEvents: ReadonlySet<string> },
): AsyncGenerator<Doc<"tasks">, void> {
  let read = 0;
  const later: Array<Id<"tasks">> = [];
  for (const place of input.places) {
    const flows = rowsUntilFound({
      what: `the tasks of ${input.workflow} at ${place}`,
      usual: FIND_USUAL,
      take: (most) =>
        ctx.db
          .query("flows")
          .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", place))
          .take(most),
    });
    for await (const { startedBy, task } of flows) {
      if (!input.arrivalEvents.has(startedBy)) continue;
      if (read === FIND_BY_ID) {
        later.push(task);
        continue;
      }
      read += 1;
      yield* Option.toArray(Option.fromNullOr(await ctx.db.get(task)));
    }
  }
  if (later.length === 0) return;
  const tasks = await everyRow(`the tasks of ${input.workflow}`, (most) =>
    ctx.db
      .query("tasks")
      .withIndex("by_workflow", (q) => q.eq("workflow", input.workflow))
      .take(most),
  );
  const byId = new Map(tasks.map((task) => [task._id, task] as const));
  for (const id of later) yield* Option.toArray(Option.fromUndefinedOr(byId.get(id)));
}

/**
 * Tasks of the workflow whose fields equal every value of `where` (compared as stored), narrowed by `at` to those
 * waiting in front of a step, in a step, at an end state or on one line; at most `limit`. Each comes with its fields,
 * files, notes and where it is now. The workforce checks that the asking step may read this workflow.
 *
 * It answers fewer than `limit` only after looking at every task it could be: of the workflow, or at `at`. Where that is
 * more than one transaction reads, it fails (`TooManyRows`) rather than answer that the rest don't match.
 */
export const find = query({
  args: { workflow: v.string(), where: v.optional(v.any()), at: v.optional(placeRefValidator), limit: v.number() },
  returns: v.array(
    v.object({ taskId: v.id("tasks"), fields: v.any(), files: v.array(taskFileValidator), notes: v.array(taskNoteValidator), at: taskAtValidator }),
  ),
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) return [];
    const { graph } = maybeWorkflow.value;
    const arrivalEvents = new Set(graph.events.filter(createsTasks).map((event) => event.id));
    const matches = matching(args.where);
    const maybePlaces = Option.map(Option.fromUndefinedOr(args.at), (at) =>
      "inFrontOf" in at
        ? [...inputPlacesOf(graph, at.inFrontOf), manualPlaceOf(at.inFrontOf)]
        : "step" in at
          ? [`step:${at.step}`]
          : "end" in at
            ? [`end:${at.end}`]
            : graph.lines.filter((line) => line.id === at.line).map(placeAtStartOf),
    );
    if (args.limit <= 0) return [];
    const candidates = Option.match(maybePlaces, {
      onNone: () =>
        rowsUntilFound({
          what: `the tasks of ${args.workflow}`,
          usual: FIND_USUAL,
          take: (most) =>
            ctx.db
              .query("tasks")
              .withIndex("by_workflow", (q) => q.eq("workflow", args.workflow))
              .take(most),
        }),
      onSome: (places) => tasksArrivedAt(ctx, { workflow: args.workflow, places, arrivalEvents }),
    });
    const found = [];
    for await (const task of candidates) {
      const fields: unknown = task.fields;
      if (!matches(fields)) continue;
      const maybeArrival = await arrivalOf(ctx.db, { task: task._id, arrivalEvents });
      if (Option.isNone(maybeArrival)) continue;
      const { place } = maybeArrival.value;
      found.push({
        taskId: task._id,
        fields,
        files: task.files,
        notes: await notesOfTask(ctx.db, task),
        at: taskAtOf(place),
      });
      if (found.length >= args.limit) break;
    }
    return found;
  },
});

/**
 * Another task's run writes to one of this workflow's tasks, inside the workforce mutation completing that run. Returns
 * why the write was skipped, or null once it is applied (`Engine.writeOther`). Fields are already encoded and checked.
 */
export const writeOther = mutation({
  args: {
    task: v.string(),
    fields: v.optional(v.any()),
    files: v.optional(v.array(taskFileValidator)),
    note: v.string(),
    by: noteWriterValidator,
    requeue: v.optional(v.object({ event: v.string() })),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args) => {
    const maybeTask = Option.fromNullOr(ctx.db.normalizeId("tasks", args.task));
    if (Option.isNone(maybeTask)) return "there is no such task";
    const maybeSkipped = await runEngine(
      ctx,
      Engine.writeOther({
        task: maybeTask.value,
        maybeFields: Option.fromNullishOr(args.fields),
        maybeFiles: Option.fromUndefinedOr(args.files),
        note: args.note,
        by: args.by,
        maybeRequeue: Option.map(Option.fromUndefinedOr(args.requeue), ({ event }) => event),
      }),
    );
    if (Option.isNone(maybeSkipped)) return;
    return maybeSkipped.value;
  },
});

/**
 * Moves these tasks to the front of the queues they wait in, in this order, with `note` as why (`Engine.moveToFront`):
 * those in a step, ended, or of another workflow are named as not waiting.
 */
export const moveToFront = mutation({
  args: { workflow: v.string(), tasks: v.array(v.string()), note: v.string() },
  returns: v.object({ moved: v.array(v.string()), notWaiting: v.array(v.string()) }),
  handler: async (ctx, args) => {
    const tasks = args.tasks.map((id) => ({ id, maybeTask: Option.fromNullOr(ctx.db.normalizeId("tasks", id)) }));
    const result = await runEngine(ctx, Engine.moveToFront({ workflow: args.workflow, tasks, note: args.note }));
    return { moved: [...result.moved], notWaiting: [...result.notWaiting] };
  },
});

/** The most tasks or notes one page gives, whatever it asks for, so a page reads a bounded number of rows. */
export const MOST_PER_PAGE = 100;

/** The page size a reader asked for, between 1 and `MOST_PER_PAGE`. Pure. */
const pageSizeOf = (numItems: number): number => Math.max(1, Math.min(MOST_PER_PAGE, Math.floor(numItems)));

/** This workflow's task by an id that came from outside: none for no such task, or one of another workflow. */
const findTaskOf = async (db: DatabaseReader, input: { readonly workflow: string; readonly task: string }): Promise<Option.Option<Doc<"tasks">>> => {
  const maybeId = Option.fromNullOr(db.normalizeId("tasks", input.task));
  const maybeTask = Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await db.get(maybeId.value));
  return Option.filter(maybeTask, (task) => task.workflow === input.workflow);
};

/** One task of a page of `list`. */
const listedTaskValidator = v.object({
  id: v.id("tasks"),
  createdAt: v.optional(v.number()),
  fields: v.any(),
  endedAs: v.optional(v.string()),
  at: taskAtValidator,
});

/** Where a task is: where the flow that brought it in is, or, for a task with none, its first flow; none for a task with no flow. */
const placeOfTask = async (
  db: DatabaseReader,
  input: { readonly task: Id<"tasks">; readonly arrivalEvents: ReadonlySet<string> },
): Promise<Option.Option<string>> => {
  const maybeArrival = await arrivalOf(db, input);
  if (Option.isSome(maybeArrival)) return Option.some(maybeArrival.value.place);
  const maybeFirst = Option.fromNullOr(
    await db
      .query("flows")
      .withIndex("by_task_started_by", (q) => q.eq("task", input.task))
      .first(),
  );
  return Option.map(maybeFirst, ({ place }) => place);
};

/**
 * Every task of the workflow, newest first, a page at a time: its fields, when it was made, the end it reached, and where
 * it is (`taskAtOf`): where the flow that brought it in is, or, for a task with none, its first flow. The cursor is a
 * position in the workflow's tasks, so a task made while a reader pages comes before the pages it reads, never in them.
 */
export const list = query({
  args: { workflow: v.string(), paginationOpts: paginationOptsValidator },
  returns: v.object({ page: v.array(listedTaskValidator), isDone: v.boolean(), continueCursor: v.string() }),
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) throw new Error(`workflow ${args.workflow} is not registered`);
    const arrivalEvents = new Set(maybeWorkflow.value.graph.events.filter(createsTasks).map((event) => event.id));
    const result = await ctx.db
      .query("tasks")
      .withIndex("by_workflow", (q) => q.eq("workflow", args.workflow))
      .order("desc")
      .paginate({ ...args.paginationOpts, numItems: pageSizeOf(args.paginationOpts.numItems) });
    const page = [];
    for (const task of result.page) {
      const maybePlace = await placeOfTask(ctx.db, { task: task._id, arrivalEvents });
      if (Option.isNone(maybePlace)) continue;
      const fields: unknown = task.fields;
      page.push({
        id: task._id,
        ...optionalField("createdAt", Option.fromUndefinedOr(task.createdAt)),
        fields,
        ...optionalField("endedAs", Option.fromUndefinedOr(task.endedAs)),
        at: taskAtOf(maybePlace.value),
      });
    }
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

const refusedClaim = (tag: string, message: string) => new ConvexError({ tag, message });

/**
 * Claims `key` of the workflow for `task`, the task of a running run (`ITasks.claimKey`), and answers who holds it now.
 * The task holds it when it held it already, when no task does, or when the one that does ended at one of
 * `takeOverFrom` or has no flow left; otherwise the holder is answered with where it is, as `find` says it. A task that
 * takes the key over takes it off the old holder's `claimedKeys` too.
 *
 * It reads a fixed few rows, however many tasks and claims the workflow has: its registration, the task, the key's row,
 * and, for a key another task holds, that task and its flows by the events that bring tasks in. Convex runs it as one
 * transaction, so of two tasks claiming one key at once, one holds it and the other is told so.
 */
export const claimKeyFor = async (db: DatabaseWriter, input: Infer<typeof keyClaimArgs>): Promise<Infer<typeof keyClaimResult>> => {
  const { workflow, key } = input;
  const maybeWorkflow = await findWorkflow(db, workflow);
  const { graph } = Option.getOrThrowWith(maybeWorkflow, () => refusedClaim("WorkflowNotRegistered", `workflow ${workflow} is not registered`));
  const notEnds = input.takeOverFrom.filter((end) => !graph.endStates.includes(end));
  if (notEnds.length > 0) throw refusedClaim("NotAnEndState", `a claim is taken over from end states of ${workflow}, and ${notEnds.join(", ")} is none`);
  const maybeTask = await findTaskOf(db, { workflow, task: input.task });
  const task = Option.getOrThrowWith(maybeTask, () => refusedClaim("TaskNotFound", `there is no task ${input.task} in ${workflow}`));
  const maybeClaim = await findKeyClaim(db, { workflow, key });
  if (Option.exists(maybeClaim, (claim) => claim.task === task._id)) return { kind: "held" };
  if (claimedKeysOf(task).length >= MOST_CLAIMS_PER_TASK) throw refusedClaim("TooManyClaims", `a task holds at most ${MOST_CLAIMS_PER_TASK} keys`);
  const maybeHolder = Option.isSome(maybeClaim) ? Option.fromNullOr(await db.get(maybeClaim.value.task)) : Option.none<Doc<"tasks">>();
  if (Option.isSome(maybeHolder)) {
    const holder = maybeHolder.value;
    const hasGivenUp = Option.exists(Option.fromUndefinedOr(holder.endedAs), (end) => input.takeOverFrom.includes(end));
    const arrivalEvents = new Set(graph.events.filter(createsTasks).map((event) => event.id));
    const maybePlace = hasGivenUp ? Option.none<string>() : await placeOfTask(db, { task: holder._id, arrivalEvents });
    if (Option.isSome(maybePlace)) return { kind: "heldByOther", taskId: holder._id, at: taskAtOf(maybePlace.value) };
    await dropClaimedKey(db, { task: holder, key });
  }
  await recordKeyClaim(db, { task, key, maybeClaim });
  return { kind: "held" };
};

/** Claims a key for a running run's task (`claimKeyFor`). The workforce checks that the run's step may write its own workflow's tasks. */
export const claimKey = mutation({
  args: keyClaimArgs,
  returns: keyClaimResult,
  handler: (ctx, args) => claimKeyFor(ctx.db, args),
});

/** Every note of one of the workflow's tasks, oldest first, a page at a time (`notesPageOf`); null for no such task of it. */
export const notesPage = query({
  args: { workflow: v.string(), task: v.string(), paginationOpts: paginationOptsValidator },
  returns: v.union(v.null(), v.object({ page: v.array(taskNoteValidator), isDone: v.boolean(), continueCursor: v.string() })),
  handler: async (ctx, args) => {
    const maybeTask = await findTaskOf(ctx.db, args);
    if (Option.isNone(maybeTask)) return;
    const { page, isDone, continueCursor } = await notesPageOf(ctx.db, {
      task: maybeTask.value,
      numItems: pageSizeOf(args.paginationOpts.numItems),
      maybeCursor: Option.fromNullOr(args.paginationOpts.cursor),
    });
    return { page: [...page], isDone, continueCursor };
  },
});

/**
 * One transcript a run of one of the workflow's tasks lists, as its record holds it, with the ids of the task and the run:
 * the run is the task's try `call` of `step`, and `transcript` counts its transcripts from 0. Null for no such task of the
 * workflow, no such run, or no such transcript. The record holds what the worker reported, so the caller checks the file
 * is the run's.
 */
export const runTranscript = query({
  args: { workflow: v.string(), task: v.string(), step: v.string(), call: v.number(), transcript: v.number() },
  returns: v.union(v.null(), v.object({ task: v.id("tasks"), file: taskFileValidator, run: v.id("stepRuns") })),
  handler: async (ctx, args) => {
    const maybeTask = await findTaskOf(ctx.db, args);
    if (Option.isNone(maybeTask) || !Number.isInteger(args.call) || !Number.isInteger(args.transcript)) return;
    const task = maybeTask.value._id;
    // A task's tries of a step count up as they start, so newest first they count down to the one asked for.
    const runs = rowsUntilFound({
      what: `the runs of task ${task} in step ${args.step}`,
      usual: 16,
      take: (most) =>
        ctx.db
          .query("stepRuns")
          .withIndex("by_task_step", (q) => q.eq("task", task).eq("step", args.step))
          .order("desc")
          .take(most),
    });
    for await (const run of runs) {
      if (run.call < args.call) return;
      if (run.call > args.call) continue;
      const maybeFile = Arr.get(run.transcripts, args.transcript);
      if (Option.isNone(maybeFile)) return;
      return { task, file: maybeFile.value, run: run._id };
    }
    return;
  },
});

/**
 * Sets the next step of one of the workflow's tasks, by an operator (`Engine.moveTaskTo`): `moved`, `running` with the
 * step it is in now and nothing changed, `notFound`, or `refused` with why. A step the workflow lacks is an error naming
 * its steps (`UnknownStep`).
 */
export const moveTo = mutation({
  args: { workflow: v.string(), task: v.string(), step: v.string() },
  returns: v.union(
    v.object({ status: v.literal("moved"), step: v.string() }),
    v.object({ status: v.literal("running"), step: v.string() }),
    v.object({ status: v.literal("notFound") }),
    v.object({ status: v.literal("refused"), reason: v.string() }),
  ),
  handler: (ctx, args) =>
    runEngine(ctx, Engine.moveTaskTo({ workflow: args.workflow, maybeTask: Option.fromNullOr(ctx.db.normalizeId("tasks", args.task)), step: args.step })),
});

/** The next batch of a sub-workflow step's entries (`Engine.continueSubWorkflowEntries`), scheduled by the one before. */
export const continueSubWorkflowEntries = internalMutation({
  args: { flow: v.id("flows"), from: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runEngine(ctx, Engine.continueSubWorkflowEntries(args));
  },
});

/** The next positions of a list sync (`Engine.continueListSync`), scheduled by the batch before. */
export const continueListSync = internalMutation({
  args: {
    workflow: v.string(),
    event: v.string(),
    step: v.string(),
    task: v.id("tasks"),
    listed: v.array(v.any()),
    from: v.number(),
    afterKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { workflow, event, step, task, listed, from } = args;
    await runEngine(ctx, Engine.continueListSync({ workflow, event, step, task, listed, from, maybeAfterKey: Option.fromUndefinedOr(args.afterKey) }));
  },
});

/** Only the installing deployment can call component functions. Pin this binding in its internal migration. */
export const migrationOwner = query({
  args: { workflow: v.string() },
  returns: migrationOwnerValidator,
  handler: async (ctx, { workflow }) => {
    const maybeRow = await findWorkflow(ctx.db, workflow);
    if (Option.isNone(maybeRow)) throw new ConvexError("Missing migration owner");
    const row = maybeRow.value;
    return { workflow, id: row._id, version: row.version, generation: row.timerGeneration };
  },
});

/** Where an imported task's flow is put: at an end state, on a line, or back in a step it was interrupted in, to retry from a line. */
const placeOfImport = (graph: WorkflowGraph, at: TaskSnapshot["at"]) => {
  if ("end" in at) {
    if (!graph.endStates.includes(at.end)) throw new ConvexError("Invalid migration end place");
    const hasEnded = Option.isNone(lineFrom(graph, { end: at.end }));
    return { place: `end:${at.end}`, maybeResumeFrom: Option.none(), maybeEndedAs: hasEnded ? Option.some(at.end) : Option.none() };
  }
  const maybeLine = Arr.findFirst(graph.lines, (candidate) => candidate.id === ("step" in at ? at.from : at.line));
  if (Option.isNone(maybeLine) || !("step" in maybeLine.value.to)) throw new ConvexError("Invalid migration input place");
  const place = placeAtStartOf(maybeLine.value);
  if (!("step" in at)) return { place, maybeResumeFrom: Option.none(), maybeEndedAs: Option.none() };
  const { step } = at;
  if (maybeLine.value.to.step !== step || !graph.steps.some((candidate) => candidate.id === step && candidate.kind !== "workflow")) {
    throw new ConvexError("Invalid migration step place");
  }
  return { place: `step:${step}`, maybeResumeFrom: Option.some({ step, place }), maybeEndedAs: Option.none() };
};

/** Insert a snapshot atomically, without replaying events or starting any work. */
export const importTask = mutation({
  args: { ...migrationArgs, owner: migrationOwnerValidator },
  returns: v.id("tasks"),
  handler: async (ctx, args) => {
    const { owner, ...snapshot } = args;
    const { workflow, sourceId, startedBy, at, enteredAt, notes } = snapshot;
    const key = Option.getOrElse(Option.fromUndefinedOr(snapshot.key), () => sourceId);
    const maybeCreatedAt = Option.fromUndefinedOr(snapshot.createdAt);
    const fields: unknown = args.fields;
    const maybeRow = Option.filter(
      await findWorkflow(ctx.db, workflow),
      (row) => row._id === owner.id && row.version === owner.version && row.timerGeneration === owner.generation,
    );
    if (Option.isNone(maybeRow) || !workflow.trim() || workflow !== owner.workflow) {
      throw new ConvexError("Invalid or stale migration owner");
    }
    const row = maybeRow.value;
    if (!Option.contains(Option.fromUndefinedOr(row.paused), true)) throw new ConvexError("Migration requires a paused workflow");
    for (const budget of ["agents", "cpu", "none"] as const) {
      const running = await ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", workflow).eq("budget", budget).eq("status", "running"))
        .take(1);
      if (running.length > 0) throw new ConvexError("Migration requires a quiescent workflow");
    }
    // Components are installed once per workflow. Even an orphan lease makes this destination unsafe.
    if ((await ctx.db.query("leases").withIndex("by_creation_time").take(1)).length > 0) throw new ConvexError("Migration requires a lease-free component");
    const sources = [sourceId, ...Option.getOrElse(Option.fromUndefinedOr(snapshot.sourceKeys), () => [])];
    if (!key.trim() || sources.some((id) => !id.trim()) || new Set(sources).size !== sources.length) {
      throw new ConvexError("Invalid migration source identity");
    }
    // A snapshot is an object, never the null that JSON can also be.
    const canonical = JSON.stringify(Option.getOrThrow(Option.fromNullOr(convexToJson(snapshot))));
    const maybeReceipt = Option.fromNullOr(
      await ctx.db
        .query("taskImports")
        .withIndex("by_key", (q) => q.eq("workflow", workflow).eq("key", key))
        .unique(),
    );
    if (Option.isSome(maybeReceipt)) {
      const { task, snapshot: imported } = maybeReceipt.value;
      const isHere = Option.exists(Option.fromNullOr(await ctx.db.get(task)), (one) => one.workflow === workflow);
      if (!isHere || imported !== canonical) throw new ConvexError("Conflicting migration snapshot");
      return task;
    }
    for (const id of sources) {
      const prior = await ctx.db
        .query("importSources")
        .withIndex("by_source", (q) => q.eq("workflow", workflow).eq("sourceId", id))
        .take(1);
      if (prior.length > 0) throw new ConvexError("Conflicting migration source identity");
    }

    const graph = row.graph;
    const maybeEvent = Arr.findFirst(graph.events, (candidate) => candidate.id === startedBy);
    if (Option.isNone(maybeEvent) || !["task", "request", "list"].includes(maybeEvent.value.kind)) throw new ConvexError("Invalid migration arrival event");
    const event = maybeEvent.value;
    if (event.kind === "list") {
      if (!Predicate.hasProperty(fields, event.key) || fields[event.key] !== key) throw new ConvexError("Invalid migration list key");
      const listed = await ctx.db
        .query("tasks")
        .withIndex("by_listed", (q) => q.eq("workflow", workflow).eq("listedAs.event", startedBy).eq("listedAs.key", key))
        .take(1);
      if (listed.length > 0) throw new ConvexError("Existing list task");
    }
    const times = [enteredAt, ...Option.toArray(maybeCreatedAt), ...notes.map((note) => note.at)];
    if (!times.every(Number.isFinite)) throw new ConvexError("Invalid migration timestamp");
    const { place, maybeResumeFrom, maybeEndedAs } = placeOfImport(graph, at);
    const travelled = Option.getOrElse(Option.fromUndefinedOr(snapshot.travelled), () => []);
    const priorFailures = Option.getOrElse(Option.fromUndefinedOr(snapshot.priorFailures), () => 0);
    const maybeNotBefore = Option.fromUndefinedOr(snapshot.notBefore);
    if (new Set(travelled.map((entry) => entry.line)).size !== travelled.length) throw new ConvexError("Duplicate migration traversal");
    for (const { line, times } of travelled) {
      const maybeLimit = Option.flatMap(
        Arr.findFirst(graph.lines, (candidate) => candidate.id === line),
        (found) => Option.fromUndefinedOr(found.limit),
      );
      if (!Number.isSafeInteger(times) || times < 0 || !Option.exists(maybeLimit, (limit) => times <= limit.times))
        throw new ConvexError("Invalid migration traversal");
    }
    if (priorFailures !== 0 || Option.isSome(maybeNotBefore)) {
      const maybeNext = Arr.findFirst(
        graph.steps,
        (step) => Option.exists(maybeResumeFrom, (resumeFrom) => resumeFrom.step === step.id) || inputPlacesOf(graph, step.id).includes(place),
      );
      const mayTryAgain = Option.exists(
        maybeNext,
        (next) => next.kind !== "workflow" && !Option.exists(Option.fromUndefinedOr(next.retries), (retries) => priorFailures >= retries.limit),
      );
      if (
        !mayTryAgain ||
        !Number.isSafeInteger(priorFailures) ||
        priorFailures < 0 ||
        Option.exists(maybeNotBefore, (notBefore) => !Number.isFinite(notBefore))
      ) {
        throw new ConvexError("Invalid migration retry checkpoint");
      }
    }
    const ordered = notes.map((given, index) => ({
      ordinal: Option.getOrElse(Option.fromUndefinedOr(given.ordinal), () => index),
      note: Struct.omit(given, ["ordinal"]),
    }));
    if (ordered.some(({ ordinal }) => !Number.isSafeInteger(ordinal) || ordinal < 0)) throw new ConvexError("Invalid note ordinal");
    ordered.sort((a, b) => a.note.at - b.note.at || a.ordinal - b.ordinal);
    const task = await ctx.db.insert("tasks", {
      workflow,
      fields,
      files: Option.getOrElse(Option.fromUndefinedOr(args.files), () => []),
      ...(event.kind === "list" ? { listedAs: { event: startedBy, key } } : {}),
      ...optionalField("createdAt", maybeCreatedAt),
      ...optionalField("endedAs", maybeEndedAs),
    });
    await ctx.db.insert("flows", {
      workflow,
      task,
      startedBy,
      place,
      enteredAt,
      ...optionalField("admittedAt", maybeCreatedAt),
      ...optionalField("resumeFrom", maybeResumeFrom),
      ...(travelled.length === 0 ? {} : { travelled }),
      ...(priorFailures === 0 ? {} : { priorFailures }),
      ...optionalField("notBefore", maybeNotBefore),
    });
    await recordFlowInserted(ctx.db, { workflow, place, isArrival: true });
    for (const { note } of ordered) await ctx.db.insert("taskNotes", { task, ...note });
    await ctx.db.insert("taskImports", { workflow, key, task, snapshot: canonical });
    for (const id of sources) await ctx.db.insert("importSources", { workflow, sourceId: id, task });
    return task;
  },
});
