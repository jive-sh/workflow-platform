import { paginationOptsValidator } from "convex/server";
import { getDocumentSize, v } from "convex/values";
import { Array as Arr, Option } from "effect";
import { inputPlacesOf, placeAtStartOf, placeRefValidator, taskFileValidator } from "../src/graph";
import type { Doc } from "./_generated/dataModel";
import { type QueryCtx, query } from "./_generated/server";
import { optionalField } from "../src/optional-field";
import { notesOf, stepRunsWithNotes } from "./notes";
import { findWorkflow } from "./store";

/**
 * Read only the inputs a deployment needs to validate queued work in its registration transaction.
 * No attempt, transcript or note reads. An answer of nothing must hold the upgrade, never authorize a subset.
 */
export const pendingForUpgrade = query({
  args: { workflow: v.string(), lines: v.array(v.string()) },
  returns: v.union(
    v.null(),
    v.array(
      v.object({
        line: v.string(),
        task: v.id("tasks"),
        startedBy: v.string(),
        enteredAt: v.number(),
        fields: v.any(),
        files: v.array(taskFileValidator),
      }),
    ),
  ),
  handler: async (ctx, { workflow, lines }) => {
    if (lines.length > 64) return;
    const maybeRegistration = await findWorkflow(ctx.db, workflow);
    if (Option.isNone(maybeRegistration)) return;
    const registration = maybeRegistration.value;
    const places = new Set<string>();
    const pending = [];
    const limit = 4 * 1024 * 1024;
    let bytes = getDocumentSize(registration);
    for (const id of lines) {
      const maybeLine = Arr.findFirst(registration.graph.lines, (one) => one.id === id && "step" in one.to);
      if (Option.isNone(maybeLine)) return;
      const place = placeAtStartOf(maybeLine.value);
      if (places.has(place)) return;
      places.add(place);
      const flows = await ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow).eq("place", place))
        .take(256 - pending.length + 1);
      for (const flow of flows) {
        bytes += getDocumentSize(flow);
        if (pending.length >= 256 || bytes > limit || Option.isSome(Option.fromUndefinedOr(flow.resumeFrom))) return;
        const maybeTask: Option.Option<Doc<"tasks">> = Option.fromNullOr(await ctx.db.get(flow.task));
        if (Option.isNone(maybeTask) || maybeTask.value.workflow !== workflow) return;
        const task: Doc<"tasks"> = maybeTask.value;
        const fields: unknown = task.fields;
        bytes += getDocumentSize(task);
        if (bytes > limit) return;
        pending.push({
          line: id,
          task: flow.task,
          startedBy: flow.startedBy,
          enteredAt: flow.enteredAt,
          fields,
          files: task.files,
        });
      }
    }
    return pending;
  },
});

/** The latest thing said about a task, by a step or by a call that sent it back; none when nothing has been. */
const latestNoteOf = async (ctx: QueryCtx, task: Doc<"tasks">): Promise<Option.Option<string>> => {
  const runs = await stepRunsWithNotes(ctx.db, task._id);
  const left = await ctx.db
    .query("taskNotes")
    .withIndex("by_task", (q) => q.eq("task", task._id))
    .take(512);
  return Option.map(Arr.last(notesOf({ task, runs, left })), ({ note }) => note);
};

/** Who holds a task in a step: the run's worker and try, and when its worker was last heard from. */
const holderOf = async (ctx: QueryCtx, run: Doc<"stepRuns">) => {
  const maybeLease = Option.fromNullOr(
    await ctx.db
      .query("leases")
      .withIndex("by_run", (q) => q.eq("run", run._id))
      .unique(),
  );
  return {
    startedAt: run.startedAt,
    call: run.call,
    ...optionalField("worker", Option.fromUndefinedOr(run.worker)),
    ...optionalField(
      "heartbeatAt",
      Option.map(maybeLease, ({ heartbeatAt }) => heartbeatAt),
    ),
  };
};

/** Queue order, the order a step takes its tasks in: longest waiting first, the earlier-made flow first on a tie. */
const inQueueOrder = (a: Doc<"flows">, b: Doc<"flows">) => a.enteredAt - b.enteredAt || a._creationTime - b._creationTime;

/** The queue position a page's cursor names. */
const positionOf = (cursor: string): { readonly enteredAt: number; readonly creationTime: number } => {
  const [enteredAt = NaN, creationTime = NaN, ...more] = cursor.split(":").map(Number);
  if (more.length > 0 || !Number.isFinite(enteredAt) || !Number.isFinite(creationTime)) throw new Error(`invalid cursor ${cursor}`);
  return { enteredAt, creationTime };
};

/**
 * One page of every task waiting in front of a step, across all the lines into it, in the order the step takes them.
 * The cursor is the queue position (`enteredAt` and creation time) of the last task of the page before.
 */
const pageInFrontOf = async (
  ctx: QueryCtx,
  input: { readonly workflow: Doc<"workflows">; readonly step: string; readonly numItems: number; readonly maybeCursor: Option.Option<string> },
) => {
  if (!input.workflow.graph.steps.some((step) => step.id === input.step)) throw new Error(`workflow ${input.workflow.name} has no step ${input.step}`);
  // The last page of an empty queue answers an empty cursor, which is no position in it either.
  const maybeAfter = Option.map(
    Option.filter(input.maybeCursor, (cursor) => cursor !== ""),
    positionOf,
  );
  const wanted = input.numItems + 1;
  const flows: Array<Doc<"flows">> = [];
  for (const place of inputPlacesOf(input.workflow.graph, input.step)) {
    if (Option.isNone(maybeAfter)) {
      flows.push(
        ...(await ctx.db
          .query("flows")
          .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow.name).eq("place", place))
          .take(wanted)),
      );
      continue;
    }
    const { enteredAt, creationTime } = maybeAfter.value;
    flows.push(
      ...(await ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) =>
          q.eq("workflow", input.workflow.name).eq("place", place).eq("enteredAt", enteredAt).gt("_creationTime", creationTime),
        )
        .take(wanted)),
      ...(await ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow.name).eq("place", place).gt("enteredAt", enteredAt))
        .take(wanted)),
    );
  }
  const sorted = flows.sort(inQueueOrder);
  const page = sorted.slice(0, input.numItems);
  return {
    page,
    isDone: sorted.length <= input.numItems,
    continueCursor: Option.match(Arr.last(page), {
      onNone: () => Option.getOrElse(input.maybeCursor, () => ""),
      onSome: (last) => `${last.enteredAt}:${last._creationTime}`,
    }),
  };
};

/**
 * The tasks at one place of a workflow, oldest first, a page at a time: waiting on a line (a line out of an end state
 * lists the tasks waiting at that end state, since they are its queue), waiting in front of a step on any line into it
 * (in the order the step takes them), in a step, or at an end state. A task in a step comes with the run that holds
 * it, and every task with the latest note a step left on it.
 */
export const tasksAt = query({
  args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
  returns: v.object({
    page: v.array(
      v.object({
        task: v.id("tasks"),
        fields: v.any(),
        startedBy: v.string(),
        enteredAt: v.number(),
        note: v.optional(v.string()),
        run: v.optional(v.object({ worker: v.optional(v.string()), startedAt: v.number(), call: v.number(), heartbeatAt: v.optional(v.number()) })),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const maybeWorkflow = await findWorkflow(ctx.db, args.workflow);
    if (Option.isNone(maybeWorkflow)) throw new Error(`workflow ${args.workflow} is not registered`);
    const workflow = maybeWorkflow.value;
    const asked = args.place;
    let place = "";
    if ("line" in asked) {
      const maybeLine = Arr.findFirst(workflow.graph.lines, (candidate) => candidate.id === asked.line);
      if (Option.isNone(maybeLine)) throw new Error(`workflow ${args.workflow} has no line ${asked.line}`);
      place = placeAtStartOf(maybeLine.value);
    } else if ("step" in asked) {
      place = `step:${asked.step}`;
    } else if ("end" in asked) {
      place = `end:${asked.end}`;
    }
    const result =
      "inFrontOf" in asked
        ? await pageInFrontOf(ctx, {
            workflow,
            step: asked.inFrontOf,
            numItems: args.paginationOpts.numItems,
            maybeCursor: Option.fromNullOr(args.paginationOpts.cursor),
          })
        : await ctx.db
            .query("flows")
            .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", args.workflow).eq("place", place))
            .order("asc")
            .paginate(args.paginationOpts);
    const page = [];
    for (const flow of result.page) {
      const maybeTask = Option.fromNullOr(await ctx.db.get(flow.task));
      if (Option.isNone(maybeTask)) continue;
      const task = maybeTask.value;
      const fields: unknown = task.fields;
      const maybeRun = flow.place.startsWith("step:")
        ? Option.fromNullOr(
            await ctx.db
              .query("stepRuns")
              .withIndex("by_flow_status", (q) => q.eq("flow", flow._id).eq("status", "running"))
              .unique(),
          )
        : Option.none();
      page.push({
        task: task._id,
        fields,
        startedBy: flow.startedBy,
        enteredAt: flow.enteredAt,
        ...optionalField("note", await latestNoteOf(ctx, task)),
        ...(Option.isSome(maybeRun) ? { run: await holderOf(ctx, maybeRun.value) } : {}),
      });
    }
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});
