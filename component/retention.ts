import { deleteReview } from "./review";
import { paginationOptsValidator } from "convex/server";
import { type Infer, v } from "convex/values";
import { Array as Arr, Option, Schema } from "effect";
import { createsTasks, retentionOf, workflowRetentionOf } from "../src/graph";
import { optionalField } from "../src/optional-field";
import { takeReleasedFilesResult } from "../src/workflows/component-validators";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, type ActionCtx, internalAction, internalMutation, internalQuery, mutation, type MutationCtx } from "./_generated/server";
import { deleteKeyClaimsOf } from "./keyClaims";
import { recordFlowDeleted } from "./placeCounts";
import { type DeletedRun, RELEASED_FILES_PER_TRANSACTION, releaseHookOf, releaseTranscripts } from "./releasedFiles";
import { everyFlowOf, findWorkflow, PRUNE_EVERY_MS, writeWorkflowRow } from "./store";

/**
 * RETENTION: once a day each workflow deletes the records it no longer keeps (`retentionOf` in `graph.ts`, where what
 * it keeps is written down). A pass pages through the records in transactions of its own, so keeping a step's newest
 * 10,000 runs never reads them in one, and deletes in batches.
 */

const PAGE = 500;
const passValidator = v.object({ runs: v.number(), turnTasks: v.number() });

/** When a run ended, as a page says it: null for one still running. */
const encodeEnd = Schema.encodeSync(Schema.Struct({ endedAt: Schema.OptionFromNullOr(Schema.Number) }));

/** One page of a step's runs, newest first: what a pass needs to judge each. */
export const runsPage = internalQuery({
  args: { workflow: v.string(), step: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("stepRuns")
      .withIndex("by_workflow_step_started", (q) => q.eq("workflow", args.workflow).eq("step", args.step))
      .order("desc")
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map((run) => ({ run: run._id, status: run.status, ...encodeEnd({ endedAt: Option.fromUndefinedOr(run.endedAt) }) })) };
  },
});

/** One page of the flows waiting at a place, newest first, with the event that started each. */
export const flowsPage = internalQuery({
  args: { workflow: v.string(), place: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("flows")
      .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", args.workflow).eq("place", args.place))
      .order("desc")
      .paginate(args.paginationOpts);
    return { ...page, page: page.page.map((flow) => ({ task: flow.task, startedBy: flow.startedBy, enteredAt: flow.enteredAt })) };
  },
});

/** The graph a pass judges by, or nothing for a workflow not registered. */
export const graphOf = internalQuery({
  args: { workflow: v.string() },
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) return;
    return maybeWorkflow.value.graph;
  },
});

const deleteRunRow = async (ctx: MutationCtx, run: Id<"stepRuns">) => {
  const maybeLease = Option.fromNullOr(
    await ctx.db
      .query("leases")
      .withIndex("by_run", (q) => q.eq("run", run))
      .unique(),
  );
  if (Option.isSome(maybeLease)) await ctx.db.delete(maybeLease.value._id);
  await deleteReview(ctx, run);
  await ctx.db.delete(run);
};

/** Queues the transcripts of the deleted runs of each workflow among them for its organization (`releaseTranscripts`). */
const releaseTranscriptsOf = async (ctx: MutationCtx, runs: ReadonlyArray<DeletedRun & { readonly workflow: string }>) => {
  for (const [workflow, ofWorkflow] of Object.entries(Arr.groupBy(runs, (run) => run.workflow))) {
    await releaseTranscripts(ctx, { workflow, runs: ofWorkflow, findHook: async () => Option.flatMap(await findWorkflow(ctx.db, workflow), releaseHookOf) });
  }
};

/**
 * Deletes these runs where each still qualifies: over, ended before `before`, and of a task that has ended. A run's
 * note stays on its task, as a task note at the time the run ended, so the task's history keeps what it said, and its
 * transcripts go to the organization to delete (`releaseTranscripts`).
 */
export const deleteRuns = internalMutation({
  args: { runs: v.array(v.id("stepRuns")), before: v.number() },
  returns: v.number(),
  handler: async (ctx, args) => {
    const released: Array<DeletedRun & { readonly workflow: string }> = [];
    for (const id of args.runs) {
      const maybeRun = Option.filter(Option.fromNullOr(await ctx.db.get(id)), (run) => run.status !== "running");
      const maybeEndedAt = Option.filter(
        Option.flatMap(maybeRun, (run) => Option.fromUndefinedOr(run.endedAt)),
        (endedAt) => endedAt < args.before,
      );
      if (Option.isNone(maybeRun) || Option.isNone(maybeEndedAt)) continue;
      const run = maybeRun.value;
      const maybeTask = Option.fromNullOr(await ctx.db.get(run.task));
      if (Option.exists(maybeTask, (task) => Option.isNone(Option.fromUndefinedOr(task.endedAs)))) continue;
      const maybeNote = Option.fromUndefinedOr(run.note);
      if (Option.isSome(maybeTask) && Option.isSome(maybeNote)) {
        await ctx.db.insert("taskNotes", { task: maybeTask.value._id, note: maybeNote.value, at: maybeEndedAt.value, step: run.step });
      }
      await deleteRunRow(ctx, id);
      released.push({ workflow: run.workflow, run: run._id, task: run.task, transcripts: run.transcripts });
    }
    await releaseTranscriptsOf(ctx, released);
    return released.length;
  },
});

/**
 * Deletes these turn tasks where each still qualifies (ended, a timer made it), with their flows, runs, notes and key
 * claims (`deleteKeyClaimsOf`, which reads nothing for a task that holds none), the runs' transcripts going to the
 * organization to delete (`releaseTranscripts`).
 */
export const deleteTurnTasks = internalMutation({
  args: { workflow: v.string(), tasks: v.array(v.id("tasks")) },
  returns: v.object({ tasks: v.number(), runs: v.number() }),
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    const events = Option.match(maybeWorkflow, { onNone: () => [], onSome: ({ graph }) => graph.events });
    const timers = new Set(events.filter((event) => event.kind === "timer").map((event) => event.id));
    const arrivalEvents = new Set(events.filter(createsTasks).map((event) => event.id));
    let tasks = 0;
    const released: Array<DeletedRun> = [];
    for (const id of args.tasks) {
      const maybeEnded = Option.filter(Option.fromNullOr(await ctx.db.get(id)), (task) => Option.isSome(Option.fromUndefinedOr(task.endedAs)));
      if (Option.isNone(maybeEnded)) continue;
      const flows = await everyFlowOf(ctx.db, id);
      if (!flows.some((flow) => timers.has(flow.startedBy))) continue;
      for (const flow of flows) {
        for (;;) {
          const rows = await ctx.db
            .query("subWorkflowTasks")
            .withIndex("by_flow_entry", (q) => q.eq("flow", flow._id))
            .take(256);
          if (rows.length === 0) break;
          for (const row of rows) await ctx.db.delete(row._id);
        }
        const maybeStreak = Option.fromNullOr(
          await ctx.db
            .query("flowFailureStreaks")
            .withIndex("by_flow", (q) => q.eq("flow", flow._id))
            .unique(),
        );
        if (Option.isSome(maybeStreak)) await ctx.db.delete(maybeStreak.value._id);
        await recordFlowDeleted(ctx.db, { workflow: flow.workflow, place: flow.place, isArrival: arrivalEvents.has(flow.startedBy) });
        await ctx.db.delete(flow._id);
      }
      for (;;) {
        const batch = await ctx.db
          .query("stepRuns")
          .withIndex("by_task", (q) => q.eq("task", id))
          .take(256);
        if (batch.length === 0) break;
        for (const run of batch) {
          await deleteRunRow(ctx, run._id);
          released.push({ run: run._id, task: run.task, transcripts: run.transcripts });
        }
      }
      for (;;) {
        const notes = await ctx.db
          .query("taskNotes")
          .withIndex("by_task", (q) => q.eq("task", id))
          .take(256);
        if (notes.length === 0) break;
        for (const note of notes) await ctx.db.delete(note._id);
      }
      await deleteKeyClaimsOf(ctx.db, maybeEnded.value);
      await ctx.db.delete(id);
      tasks += 1;
    }
    await releaseTranscripts(ctx, { workflow: args.workflow, runs: released, findHook: () => Promise.resolve(Option.flatMap(maybeWorkflow, releaseHookOf)) });
    return { tasks, runs: released.length };
  },
});

/** Records a pass on its workflow and schedules the next, a day on. */
export const recordPass = internalMutation({
  args: { workflow: v.string(), at: v.number(), runs: v.number(), turnTasks: v.number(), scheduleNext: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) return;
    const pruning = args.scheduleNext
      ? { pruning: await ctx.scheduler.runAfter(PRUNE_EVERY_MS, internal.retention.scheduledPass, { workflow: args.workflow }) }
      : {};
    await writeWorkflowRow(ctx.db, {
      kind: "patch",
      id: maybeWorkflow.value._id,
      changes: { lastPruned: { at: args.at, runs: args.runs, turnTasks: args.turnTasks }, ...pruning },
    });
  },
});

/**
 * Takes the oldest `RELEASED_FILES_PER_TRANSACTION` released files off the queue (`releasedFiles.ts`), for the
 * organization's `releaseFiles` to delete in the same transaction, and says whether more are queued. A file whose task is
 * still here and names it among its own files is dropped from the queue and left out: it is the task's file, whatever the
 * run's worker reported it as. Each file handed over says whether its task is gone, with all its runs, which the task's
 * one read already tells: then no run is left that could name the file.
 */
export const takeReleasedFiles = mutation({
  args: {},
  returns: takeReleasedFilesResult,
  handler: async (ctx) => {
    const queued = await ctx.db
      .query("releasedFiles")
      .withIndex("by_creation_time")
      .take(RELEASED_FILES_PER_TRANSACTION + 1);
    const taken = queued.slice(0, RELEASED_FILES_PER_TRANSACTION);
    const refsOfTask = new Map<string, Option.Option<ReadonlySet<string>>>();
    /** The refs of the files a task names, or none for a task that is gone; each task is read once. */
    const findRefsOf = async (task: string): Promise<Option.Option<ReadonlySet<string>>> => {
      const maybeKnown = Option.fromUndefinedOr(refsOfTask.get(task));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const maybeRow = await Option.match(Option.fromNullOr(ctx.db.normalizeId("tasks", task)), {
        onNone: () => Promise.resolve(Option.none<Doc<"tasks">>()),
        onSome: async (id) => Option.fromNullOr(await ctx.db.get(id)),
      });
      const maybeRefs = Option.map(maybeRow, (row): ReadonlySet<string> => new Set(row.files.map(({ ref }) => ref)));
      refsOfTask.set(task, maybeRefs);
      return maybeRefs;
    };
    const files: Array<Infer<typeof takeReleasedFilesResult>["files"][number]> = [];
    for (const row of taken) {
      await ctx.db.delete(row._id);
      const maybeRefs = await findRefsOf(row.task);
      if (Option.exists(maybeRefs, (refs) => refs.has(row.ref))) continue;
      const { workflow, task, ref } = row;
      files.push({ workflow, task, ref, ...optionalField("run", Option.fromUndefinedOr(row.run)), taskGone: Option.isNone(maybeRefs) });
    }
    return { files, more: queued.length > taken.length };
  },
});

/** Pages through `page` newest first, passing on every item after the newest `keep` that `qualifies`, in batches. */
const pastTheNewest = async <Item>(input: {
  readonly page: (
    maybeCursor: Option.Option<string>,
  ) => Promise<{ readonly page: ReadonlyArray<Item>; readonly isDone: boolean; readonly continueCursor: string }>;
  readonly keep: number;
  readonly qualifies: (item: Item) => boolean;
  readonly remove: (items: ReadonlyArray<Item>) => Promise<void>;
}) => {
  let seen = 0;
  let maybeCursor = Option.none<string>();
  while (true) {
    const page = await input.page(maybeCursor);
    const past = page.page.filter((_, index) => seen + index >= input.keep).filter(input.qualifies);
    seen += page.page.length;
    if (past.length > 0) await input.remove(past);
    if (page.isDone) return;
    maybeCursor = Option.some(page.continueCursor);
  }
};

/** A page to ask for: the one after a cursor, or the first, which Convex takes as null. */
const encodePage = Schema.encodeSync(Schema.Struct({ numItems: Schema.Number, cursor: Schema.OptionFromNullOr(Schema.String) }));

/** One pass over a workflow at `now`: its steps' runs, then its turn tasks, each as what it keeps says. */
const passOver = async (ctx: ActionCtx, input: { readonly workflow: string; readonly now: number }) => {
  const maybeGraph = Option.fromNullishOr(await ctx.runQuery(internal.retention.graphOf, { workflow: input.workflow }));
  if (Option.isNone(maybeGraph)) return { runs: 0, turnTasks: 0 };
  const graph = maybeGraph.value;
  const beforeOf = (days: number) => input.now - days * 24 * 60 * 60 * 1000;
  let runs = 0;
  let turnTasks = 0;
  for (const step of graph.steps.filter((candidate) => candidate.kind !== "workflow")) {
    const keeps = retentionOf(graph, step.id);
    const before = beforeOf(keeps.days);
    await pastTheNewest({
      page: (maybeCursor) =>
        ctx.runQuery(internal.retention.runsPage, {
          workflow: input.workflow,
          step: step.id,
          paginationOpts: encodePage({ numItems: PAGE, cursor: maybeCursor }),
        }),
      keep: keeps.keepAtLeastRuns,
      qualifies: (run) => run.status !== "running" && Option.exists(Option.fromNullOr(run.endedAt), (endedAt) => endedAt < before),
      remove: async (past) => {
        runs += await ctx.runMutation(internal.retention.deleteRuns, { runs: past.map((run) => run.run), before });
      },
    });
  }
  const timers = new Set(graph.events.filter((event) => event.kind === "timer").map((event) => event.id));
  if (timers.size > 0) {
    const keeps = workflowRetentionOf(graph);
    const before = beforeOf(keeps.days);
    for (const end of graph.endStates) {
      await pastTheNewest({
        page: async (maybeCursor) => {
          const page = await ctx.runQuery(internal.retention.flowsPage, {
            workflow: input.workflow,
            place: `end:${end}`,
            paginationOpts: encodePage({ numItems: PAGE, cursor: maybeCursor }),
          });
          // Only turn tasks count towards the newest kept at their end state.
          return { ...page, page: page.page.filter((flow) => timers.has(flow.startedBy)) };
        },
        keep: keeps.keepAtLeastRuns,
        qualifies: (flow) => flow.enteredAt < before,
        remove: async (past) => {
          const gone = await ctx.runMutation(internal.retention.deleteTurnTasks, { workflow: input.workflow, tasks: past.map((flow) => flow.task) });
          turnTasks += gone.tasks;
          runs += gone.runs;
        },
      });
    }
  }
  return { runs, turnTasks };
};

/** The daily pass, which schedules the next. */
export const scheduledPass = internalAction({
  args: { workflow: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const at = Date.now();
    const pass = await passOver(ctx, { workflow: args.workflow, now: at });
    await ctx.runMutation(internal.retention.recordPass, { workflow: args.workflow, at, ...pass, scheduleNext: true });
  },
});

/** A pass now, or as if at `now`; the workforce exposes it, and tests pass a `now` days ahead. */
export const pruneNow = action({
  args: { workflow: v.string(), now: v.optional(v.number()) },
  returns: passValidator,
  handler: async (ctx, args) => {
    const at = Option.getOrElse(Option.fromUndefinedOr(args.now), Date.now);
    const pass = await passOver(ctx, { workflow: args.workflow, now: at });
    await ctx.runMutation(internal.retention.recordPass, { workflow: args.workflow, at, ...pass, scheduleNext: false });
    return pass;
  },
});
