import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type GenericDatabaseReader,
  type GenericDataModel,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v, type GenericId, type ObjectType } from "convex/values";
import { Array as Arr, Option, Result, Schema, Struct } from "effect";
import { outsideFailureValidator, stepOfPlace } from "../graph";
import { MAX_CLAIM_KEY } from "../definition/tasks";
import { isStoredBy } from "../workflows/transcripts";
import { waitingArguments } from "../workflows/waiting";
import { isComputeWorker, workerChecks, type WorkerCtx, type WorkerModel, type WorkerRun } from "./checks";
import { allowsWorkflow, refuseWorkflow, type Worker } from "./claims";
import {
  MAX_ERROR_BYTES,
  MAX_FEEDBACK_PER_HOUR,
  MAX_FIELDS_BYTES,
  MAX_FILE_BYTES,
  MAX_FILE_NAME,
  MAX_FILES,
  MAX_FILTER_BYTES,
  MAX_NOTE_BYTES,
  MAX_OTHERS,
  refuseFeedbackItemName,
  refuseLease,
  refuseMoreThan,
  refuseOver,
} from "./limits";
import { readsOfStep, stepsActingOutside } from "./registered";
import { attempt, findRefusalTag } from "./refusals";
import { changesOf, RETRACTION_NOT_OFFERED, RETRACTION_RUNS_LEFT_OUT, TaskRead, Withdrawal, type FeedbackRetraction } from "./retraction";
import { FEEDBACK_STATUS_NOT_OFFERED, feedbackStatusOf, TaskStatus, type FeedbackStatus } from "./status";
import type { FeedbackSettings, WorkerAccessInput } from "./settings";
import { modelReportKeeper, reportModelsArguments, takeArguments, taskFinder } from "./take";

const query: QueryBuilder<WorkerModel, "public"> = queryGeneric;
const mutation: MutationBuilder<WorkerModel, "public"> = mutationGeneric;
const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;
const internalQuery: QueryBuilder<WorkerModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<WorkerModel, "internal"> = internalMutationGeneric;

const refusal = (tag: string, message: string) => new ConvexError({ tag, message });
/** What a worker is told by an organization whose workflow functions answer no `waiting`. */
const WAITING_NOT_OFFERED = "this organization offers no live wait for tasks";
/** What a worker is told by an organization whose workflow functions answer no `claimKey`. */
const CLAIM_NOT_OFFERED = "this organization offers no claim of a key";
const FOREIGN_FILE = "a file the run reports wasn't stored for its task";

/** A write to another task, as a run reports it: the platform reads the rest of it. */
const OtherWrite = Schema.Struct({ workflow: Schema.String });
const FilesOfWrite = Schema.Struct({ files: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.Struct({ ref: Schema.String }))) });
const isOfWorkflow = Schema.is(Schema.Struct({ workflow: Schema.String }));

interface Reader {
  readonly db: GenericDatabaseReader<WorkerModel>;
}
const findStorageId = ({ db }: Reader, ref: string): Option.Option<GenericId<"_storage">> => Option.fromNullOr(db.system.normalizeId("_storage", ref));
const storageIdOf = (ctx: Reader, ref: string): GenericId<"_storage"> =>
  Option.getOrThrowWith(findStorageId(ctx, ref), () => refusal("WorkerRefused", "that is no stored file"));
/** Which task a stored file was written for, or none for a file no worker stored. */
const findFile = async (ctx: Reader, ref: string) => {
  const maybeId = findStorageId(ctx, ref);
  if (Option.isNone(maybeId)) return Option.none();
  return Option.fromNullOr(
    await ctx.db
      .query("workerFiles")
      .withIndex("by_ref", (q) => q.eq("ref", maybeId.value))
      .first(),
  );
};
const refuseOtherWorkflow = (run: WorkerRun, workflow: string): void => {
  if (run.workflow !== workflow) throw refusal("RunNotYours", "that run isn't of this workflow");
};
const isOfTask = (file: Pick<WorkerRun, "workflow" | "task">, run: WorkerRun): boolean => file.task === run.task && file.workflow === run.workflow;
/** The transcripts a run's measurements list. Measurements `stepMeasurementsValidator` refuses list none here: the report is refused anyway. */
const TranscriptsOf = Schema.Struct({ transcripts: Schema.Array(Schema.Struct({ ref: Schema.String })) });
const transcriptRefsOf = (measurements: unknown): ReadonlyArray<string> =>
  Option.match(Schema.decodeUnknownOption(TranscriptsOf)(measurements), { onNone: () => [], onSome: ({ transcripts }) => transcripts.map(({ ref }) => ref) });

/**
 * Refuses a report whose measurements list a transcript stored on this server that the run didn't store itself, as a
 * task's file stored for another task is refused: a transcript is its run's alone, so deleting the run deletes it
 * (`deleteReleasedTranscripts`). A reference that is no file of this server's storage is one its worker keeps. Reads one
 * record per stored transcript, and nothing for a report without any.
 */
const refuseTranscriptsOfOthers = async (ctx: Reader, input: { readonly run: WorkerRun; readonly measurements: unknown }): Promise<void> => {
  for (const ref of transcriptRefsOf(input.measurements)) {
    if (Option.isNone(findStorageId(ctx, ref))) continue;
    if (!Option.exists(await findFile(ctx, ref), (file) => isStoredBy(file, input.run))) throw refusal("WorkerRefused", FOREIGN_FILE);
  }
};

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/**
 * The functions an organization's workers call: `take`, `complete`, `fail`, `heartbeat`, `findTasks`, `claimKey`, `budgets`,
 * `resourceCall`, and for a waiting machine `waiting` and `reportModels` (purpose `work`), plus the internal helpers for
 * `workerHttp` (`POST /worker/files`, `GET /worker/files`, `POST /worker/feedback`, `POST /worker/feedback/retract`,
 * `GET /worker/feedback`). Local workers reach these through `jive-daemon` with a derived per-organization `sessionToken`
 * (`maybeAuthorizeSession`).
 * Exported under their own names by the app module `input.module`; every other workflow function stays internal.
 */
export const workerFunctions = (input: WorkerAccessInput) => {
  const { organization, workflows, module, maybeFeedback, maybeAuthorizeSession, maybeWorkerWorkflows } = input;
  const { worker, ownRun } = workerChecks({ organization, maybeAuthorizeSession, maybeWorkerWorkflows });
  const findTask = taskFinder(input);
  const keepModelReport = modelReportKeeper(input);
  const runAllowedArgs = { run: v.string(), sessionToken: v.string() };
  const fileAllowedArgs = { run: v.string(), ref: v.string(), sessionToken: v.string() };
  const recordFileArgs = { run: v.string(), ref: v.string(), name: v.string(), size: v.number(), sessionToken: v.string() };
  const recordFeedbackArgs = {
    item: v.string(),
    contentHash: v.string(),
    ref: v.string(),
    size: v.number(),
    earlierRef: v.optional(v.string()),
    sessionToken: v.string(),
  };
  const retractFeedbackArgs = { item: v.string(), sessionToken: v.string() };
  const feedbackStatusArgs = { item: v.string(), sessionToken: v.string() };
  const references = {
    runAllowed: makeFunctionReference<"query", ObjectType<typeof runAllowedArgs>, { workflow: string; step: string }>(`${module}:runAllowed`),
    fileAllowed: makeFunctionReference<"query", ObjectType<typeof fileAllowedArgs>>(`${module}:fileAllowed`),
    recordFile: makeFunctionReference<"mutation", ObjectType<typeof recordFileArgs>>(`${module}:recordFile`),
    recordFeedback: makeFunctionReference<"mutation", ObjectType<typeof recordFeedbackArgs>>(`${module}:recordFeedback`),
    retractFeedback: makeFunctionReference<"mutation", ObjectType<typeof retractFeedbackArgs>>(`${module}:retractFeedback`),
    feedbackStatus: makeFunctionReference<"query", ObjectType<typeof feedbackStatusArgs>>(`${module}:feedbackStatus`),
    forgetFile: makeFunctionReference<"mutation", { ref: string }>(`${module}:forgetFile`),
  };

  /** The worker that calls, when the run it names is its own and of the workflow it names. */
  const workerOfRun = async (
    ctx: WorkerCtx,
    { workflow, run, sessionToken }: { readonly workflow: string; readonly run: string; readonly sessionToken: string },
  ): Promise<Worker> => {
    const who = await worker(ctx, "work", sessionToken);
    refuseOtherWorkflow(await ownRun(ctx, who, run), workflow);
    return who;
  };

  /** The intake worker that calls, with the feedback settings, when its credential may hand items to their workflow. */
  const intakeOf = async (ctx: WorkerCtx, sessionToken: string): Promise<{ readonly who: Worker; readonly feedback: FeedbackSettings }> => {
    const who = await worker(ctx, "intake", sessionToken);
    const feedback = Option.getOrThrowWith(maybeFeedback, () => refusal("WorkerRefused", "this organization takes no feedback items"));
    refuseWorkflow(who, feedback.workflow);
    return { who, feedback };
  };
  /** The feedback item this device added under that name, if it added one: another device's item by the same name is never it. */
  const findFeedbackItem = async (ctx: Reader, { device, item }: { readonly device: string; readonly item: string }) =>
    Option.fromNullOr(
      await ctx.db
        .query("feedbackItems")
        .withIndex("by_device_item", (q) => q.eq("device", device).eq("item", item))
        .unique(),
    );
  /**
   * The task of the feedback item this device added under that name, as retracting it and reading its status both find
   * it: a name no machine gives an item is refused, and an item only another device added by that name is none, found by
   * the same one read as an item never added.
   */
  const findOwnFeedbackTask = async (ctx: Reader, { who, item }: { readonly who: Worker; readonly item: string }): Promise<Option.Option<string>> => {
    refuseFeedbackItemName(item);
    return Option.map(await findFeedbackItem(ctx, { device: who.device, item }), ({ task }) => task);
  };

  return {
    /** Takes the oldest task this worker may run, under its device's own name: the `worker` argument of the platform's call is not taken. */
    take: mutation({
      args: takeArguments,
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        const maybeTaken = await findTask(ctx, who, args);
        if (Option.isNone(maybeTaken)) return;
        return maybeTaken.value;
      },
    }),
    complete: mutation({
      args: {
        sessionToken: v.string(),
        workflow: v.string(),
        run: v.string(),
        endState: v.string(),
        fields: v.optional(v.any()),
        files: v.optional(v.array(v.object({ name: v.string(), ref: v.string() }))),
        measurements: v.optional(v.any()),
        note: v.optional(v.string()),
        listed: v.optional(v.array(v.any())),
        others: v.optional(v.array(v.any())),
      },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        const run = await ownRun(ctx, who, args.run);
        refuseWorkflow(who, args.workflow);
        refuseOtherWorkflow(run, args.workflow);
        const files = Option.getOrElse(Option.fromUndefinedOr(args.files), () => []);
        const others: ReadonlyArray<unknown> = Option.getOrElse(Option.fromUndefinedOr(args.others), () => []);
        refuseOver("the task's fields", args.fields, MAX_FIELDS_BYTES);
        Option.map(Option.fromUndefinedOr(args.note), (note) => refuseOver("the note", note, MAX_NOTE_BYTES));
        refuseOver("the measurements", args.measurements, MAX_FIELDS_BYTES);
        refuseMoreThan("the file list", files.length, MAX_FILES);
        refuseMoreThan("the other writes", others.length, MAX_OTHERS);
        Option.map(Option.fromUndefinedOr(args.listed), (listed) => refuseOver("the items listed", listed, MAX_FIELDS_BYTES));
        refuseOver("the other writes", others, MAX_FIELDS_BYTES);
        for (const other of others) {
          const { workflow } = Option.getOrThrowWith(Schema.decodeUnknownOption(OtherWrite)(other), () =>
            refusal("WorkerRefused", "another task's write names its workflow"),
          );
          refuseWorkflow(who, workflow);
        }
        const filesOf = (other: unknown) =>
          Option.getOrElse(
            Option.getOrThrowWith(Schema.decodeUnknownOption(FilesOfWrite)(other), () => refusal("WorkerRefused", FOREIGN_FILE)).files,
            () => [],
          );
        // Every file a run reports is one stored for its own task: attaching another's would make it look like this task's.
        for (const { ref } of [...files, ...others.flatMap(filesOf)]) {
          if (!Option.exists(await findFile(ctx, ref), (file) => isOfTask(file, run))) throw refusal("WorkerRefused", FOREIGN_FILE);
        }
        await refuseTranscriptsOfOthers(ctx, { run, measurements: args.measurements });
        // Null, or the end state the run's task was withdrawn to while the step ran (`runAnswerValidator`).
        return await ctx.runMutation(workflows.complete, Struct.omit(args, ["sessionToken"]));
      },
    }),
    fail: mutation({
      args: {
        sessionToken: v.string(),
        workflow: v.string(),
        run: v.string(),
        error: v.string(),
        measurements: v.optional(v.any()),
        outside: v.optional(outsideFailureValidator),
      },
      handler: async (ctx, args) => {
        const run = await ownRun(ctx, await worker(ctx, "work", args.sessionToken), args.run);
        refuseOtherWorkflow(run, args.workflow);
        refuseOver("the error", args.error, MAX_ERROR_BYTES);
        Option.map(Option.fromUndefinedOr(args.outside), (outside) => refuseOver("the outside failure", outside, MAX_ERROR_BYTES));
        refuseOver("the measurements", args.measurements, MAX_FIELDS_BYTES);
        await refuseTranscriptsOfOthers(ctx, { run, measurements: args.measurements });
        await ctx.runMutation(workflows.fail, Struct.omit(args, ["sessionToken"]));
        return answerNull();
      },
    }),
    heartbeat: mutation({
      args: { sessionToken: v.string(), workflow: v.string(), run: v.string(), leaseMs: v.number() },
      handler: async (ctx, args) => {
        await workerOfRun(ctx, { workflow: args.workflow, run: args.run, sessionToken: args.sessionToken });
        refuseLease(args.leaseMs);
        // Null, or the end state the run's task was withdrawn to while the step runs (`runAnswerValidator`).
        return await ctx.runMutation(workflows.heartbeat, Struct.omit(args, ["sessionToken"]));
      },
    }),
    findTasks: query({
      args: {
        sessionToken: v.string(),
        workflow: v.string(),
        run: v.string(),
        in: v.string(),
        where: v.optional(v.any()),
        at: v.optional(v.any()),
        limit: v.number(),
      },
      handler: async (ctx, args) => {
        const who = await workerOfRun(ctx, { workflow: args.workflow, run: args.run, sessionToken: args.sessionToken });
        refuseWorkflow(who, args.in);
        refuseOver("the filter", args.where, MAX_FILTER_BYTES);
        if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500) throw refusal("WorkerRefused", "a limit is from 1 to 500");
        return ctx.runQuery(workflows.findTasks, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /**
     * Claims a key for the task of one of this machine's running runs, among its own workflow's keys (`Tasks.claimKey`), in
     * this one transaction. The key is 1 to `MAX_CLAIM_KEY` characters; the step's access is checked by the workflow function.
     */
    claimKey: mutation({
      args: { sessionToken: v.string(), workflow: v.string(), run: v.string(), key: v.string(), takeOverFrom: v.array(v.string()) },
      handler: async (ctx, args) => {
        const who = await workerOfRun(ctx, { workflow: args.workflow, run: args.run, sessionToken: args.sessionToken });
        refuseWorkflow(who, args.workflow);
        if (args.key.length === 0 || [...args.key].length > MAX_CLAIM_KEY) throw refusal("WorkerRefused", `a key is 1 to ${MAX_CLAIM_KEY} characters`);
        refuseOver("the end states to take over from", args.takeOverFrom, MAX_FILTER_BYTES);
        const claimKey = Option.getOrThrowWith(workflows.maybeClaimKey, () => refusal("WorkerRefused", CLAIM_NOT_OFFERED));
        return await ctx.runMutation(claimKey, Struct.omit(args, ["sessionToken"]));
      },
    }),
    /**
     * What a signed-in person's machine watches live between takes, instead of asking `take` on a timer: of the steps it
     * names (as it names them to `take`), those that could hand out a task now, each with the flows at the head of its
     * queues and nothing of any task's content. Only a workflow the session may serve may be named. A machine the
     * launcher started is refused: it watches its launch (the launcher's `waiting`). Its answer changes only when one of
     * the reads behind it does, and Convex re-runs it then; a refusal reaches a subscriber when its session is revoked.
     */
    waiting: query({
      args: { sessionToken: v.string(), ...waitingArguments },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        if (isComputeWorker(who)) throw refusal("WorkerRefused", "a machine the launcher started watches its launch instead");
        refuseMoreThan("the list of steps", args.steps.length, 200);
        for (const step of args.steps) refuseWorkflow(who, step.workflow);
        const waiting = Option.getOrThrowWith(workflows.maybeWaiting, () => refusal("WorkerRefused", WAITING_NOT_OFFERED));
        return ctx.runQuery(waiting, { steps: args.steps });
      },
    }),
    /**
     * Keeps this machine's report of its own models current while it waits, as `take` keeps it (`modelReportKeeper`), so
     * the activity view keeps showing a waiting machine's models. Answers how soon to renew it again.
     */
    reportModels: mutation({
      args: reportModelsArguments,
      handler: async (ctx, args) => keepModelReport(ctx, await worker(ctx, "work", args.sessionToken), args),
    }),
    budgets: query({
      args: { sessionToken: v.string() },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(await ctx.runQuery(workflows.budgets, {}));
        return rows.filter(isOfWorkflow).filter(({ workflow }) => allowsWorkflow(who, workflow));
      },
    }),

    /**
     * One resource function of the connector the run's resource is bound to, made as the run's workflow: the run must be
     * this device's, and `maybeCallResource` then checks that its step lists the resource and that it is bound. Answers the
     * connector's own answer, or `{ status: "refused", reason }`.
     */
    resourceCall: action({
      args: {
        sessionToken: v.string(),
        run: v.string(),
        resource: v.string(),
        module: v.string(),
        function: v.string(),
        args: v.optional(v.any()),
      },
      handler: async (ctx, args): Promise<unknown> => {
        const { workflow, step } = await ctx.runQuery(references.runAllowed, {
          run: args.run,
          sessionToken: args.sessionToken,
        });
        if (Option.isNone(workflows.maybeCallResource)) return { status: "refused", reason: "this organization gives its workers no resource calls" };
        refuseOver("the call's arguments", args.args, MAX_FIELDS_BYTES);
        return ctx.runAction(workflows.maybeCallResource.value, {
          run: args.run,
          workflow,
          step,
          resource: args.resource,
          module: args.module,
          function: args.function,
          args: Option.getOrElse(Option.fromNullishOr(args.args), () => ({})),
        });
      },
    }),

    // Internal: the file and feedback routes and `resourceCall` call these, and no client reaches them.

    /** The run's workflow and step, when it is this device's. */
    runAllowed: internalQuery({
      args: runAllowedArgs,
      handler: async (ctx, args) => {
        const { workflow, step } = await ownRun(ctx, await worker(ctx, "work", args.sessionToken), args.run);
        return { workflow, step };
      },
    }),

    /** Whether the run is this device's, and whether a stored file may be read by it. */
    fileAllowed: internalQuery({
      args: fileAllowedArgs,
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", args.sessionToken);
        const run = await ownRun(ctx, who, args.run);
        const isReadable = async (file: Pick<WorkerRun, "workflow" | "task">): Promise<boolean> => {
          if (isOfTask(file, run)) return true;
          const reads = readsOfStep(await ctx.runQuery(workflows.workflow, { workflow: run.workflow }), run.step);
          if (!reads.includes(file.workflow)) return false;
          refuseWorkflow(who, file.workflow);
          return true;
        };
        const maybeFile = await findFile(ctx, args.ref);
        if (Option.isSome(maybeFile) && (await isReadable(maybeFile.value))) return { contentType: "application/octet-stream" };
        return;
      },
    }),
    recordFile: internalMutation({
      args: recordFileArgs,
      handler: async (ctx, args) => {
        const { run, ref, name, size } = args;
        const who = await worker(ctx, "work", args.sessionToken);
        const { workflow, task } = await ownRun(ctx, who, run);
        if (name.length > MAX_FILE_NAME || size > MAX_FILE_BYTES) throw refusal("WorkerRequestTooLarge", "the file is too large");
        await ctx.db.insert("workerFiles", { ref: storageIdOf(ctx, ref), name, size, workflow, task, device: who.device, writtenAt: Date.now(), run });
        return answerNull();
      },
    }),
    /** Adds one feedback item as a task, once: the same item and text again answers the task it already is, other content is refused. */
    recordFeedback: internalMutation({
      args: recordFeedbackArgs,
      handler: async (ctx, args) => {
        const { item, contentHash, ref, size } = args;
        const { who, feedback } = await intakeOf(ctx, args.sessionToken);
        const { device, deviceName } = who;
        const { workflow, textFile, earlierTriesFile, fieldsOf } = feedback;
        refuseFeedbackItemName(item);
        const maybeBefore = await findFeedbackItem(ctx, { device, item });
        if (Option.isSome(maybeBefore)) {
          if (maybeBefore.value.contentHash !== contentHash) throw refusal("FeedbackDiffers", "this device already added that item with other content");
          return { task: maybeBefore.value.task, added: false };
        }
        const hour = await ctx.db
          .query("feedbackItems")
          .withIndex("by_device_added", (q) => q.eq("device", device).gt("addedAt", Date.now() - 60 * 60_000))
          .take(MAX_FEEDBACK_PER_HOUR);
        refuseMoreThan("this hour's feedback", hour.length + 1, MAX_FEEDBACK_PER_HOUR);
        const maybeEarlier = Option.map(Option.fromUndefinedOr(args.earlierRef), (earlier) => ({ name: earlierTriesFile, ref: storageIdOf(ctx, earlier) }));
        const files = [{ name: textFile, ref: storageIdOf(ctx, ref) }, ...Option.toArray(maybeEarlier)];
        const task = Schema.decodeUnknownSync(Schema.String)(
          await ctx.runMutation(workflows.createTask, {
            workflow,
            event: "task",
            fields: fieldsOf({ item, machine: deviceName, earlierTries: Option.isSome(maybeEarlier) }),
            files,
          }),
        );
        await ctx.db.insert("feedbackItems", { device, item, contentHash, task, addedAt: Date.now() });
        for (const file of files) await ctx.db.insert("workerFiles", { ...file, size, workflow, task, device, writtenAt: Date.now() });
        return { task, added: true };
      },
    }),
    /**
     * Retracts one feedback item this device added, in one transaction: finds its task by the device and the item, refuses
     * one that ended where the workflow keeps it (`keepWhenEndedAs`), else withdraws the task to the workflow's
     * retraction end. Every answer names the steps already run for the task that act outside the platform, and what of
     * that stays. An item no feedback row of this device names is not found, whoever else added one by that name.
     */
    retractFeedback: internalMutation({
      args: retractFeedbackArgs,
      handler: async (ctx, args): Promise<FeedbackRetraction> => {
        const { item } = args;
        const { who, feedback } = await intakeOf(ctx, args.sessionToken);
        const { workflow } = feedback;
        const notOffered = () => refusal(RETRACTION_NOT_OFFERED.tag, RETRACTION_NOT_OFFERED.message);
        const retraction = Option.getOrThrowWith(feedback.maybeRetraction, notOffered);
        const withdrawTask = Option.getOrThrowWith(workflows.maybeWithdrawTask, notOffered);
        const maybeTask = await findOwnFeedbackTask(ctx, { who, item });
        if (Option.isNone(maybeTask)) return { outcome: "notFound" };
        const task = maybeTask.value;
        const read = Schema.decodeUnknownSync(TaskRead)(await ctx.runQuery(workflows.task, { workflow, task }));
        if (Option.isSome(read.olderStepRunsLeftOut)) throw refusal(RETRACTION_RUNS_LEFT_OUT.tag, RETRACTION_RUNS_LEFT_OUT.message);
        const acting = stepsActingOutside(await ctx.runQuery(workflows.workflow, { workflow }));
        const changesThatStay = changesOf({ runs: read.stepRuns, acting, retraction });
        if (Option.exists(read.endedAs, (end) => retraction.keepWhenEndedAs.includes(end))) {
          const at = Math.max(0, ...read.stepRuns.flatMap(({ endedAt }) => Option.toArray(endedAt)));
          return { outcome: "ended", task, endedAs: Option.getOrThrow(read.endedAs), at, fields: read.fields };
        }
        const note = `retracted by ${who.deviceName} (device ${who.device}) at ${new Date().toISOString()}`;
        const withdrawn = await attempt(() => ctx.runMutation(withdrawTask, { workflow, task, endState: retraction.endState, note }));
        if (Result.isFailure(withdrawn)) {
          const maybeTag = findRefusalTag(withdrawn.failure);
          if (Option.contains(maybeTag, "TaskInProgress")) {
            const step = Option.getOrElse(
              Arr.findFirst(read.places, ({ place }) => stepOfPlace(place)),
              () => "",
            );
            return { outcome: "inStep", task, step };
          }
          if (Option.contains(maybeTag, "EndStateNotFinal")) {
            return { outcome: "notRetractableYet", task, reason: `the registered version of ${workflow} has no final ${retraction.endState} end yet` };
          }
          throw withdrawn.failure;
        }
        const done = Schema.decodeUnknownSync(Withdrawal)(withdrawn.success);
        if (done.outcome === "withdrawn") return { outcome: "retracted", task, changesThatStay };
        if (done.outcome === "whenStepEnds") return { outcome: "retractedWhenStepEnds", task, step: done.step, changesThatStay };
        return { outcome: "alreadyRetracted", task, at: done.at };
      },
    }),
    /**
     * Where one feedback item this device added is now, writing nothing: found as `retractFeedback` finds it
     * (`findOwnFeedbackTask`), then read from the fixed few rows of the component's `tasks.status` through the
     * organization's `taskStatus`, however many runs its task has had. An item no feedback row of this device names is not
     * found, whoever else added one by that name, and neither is one whose task is gone.
     */
    feedbackStatus: internalQuery({
      args: feedbackStatusArgs,
      handler: async (ctx, args): Promise<FeedbackStatus> => {
        const { who, feedback } = await intakeOf(ctx, args.sessionToken);
        const taskStatus = Option.getOrThrowWith(workflows.maybeTaskStatus, () =>
          refusal(FEEDBACK_STATUS_NOT_OFFERED.tag, FEEDBACK_STATUS_NOT_OFFERED.message),
        );
        const maybeTask = await findOwnFeedbackTask(ctx, { who, item: args.item });
        if (Option.isNone(maybeTask)) return { outcome: "notFound" };
        const task = maybeTask.value;
        const maybeStatus = Option.fromNullOr(Schema.decodeUnknownSync(TaskStatus)(await ctx.runQuery(taskStatus, { workflow: feedback.workflow, task })));
        if (Option.isNone(maybeStatus)) return { outcome: "notFound" };
        return feedbackStatusOf({ task, status: maybeStatus.value });
      },
    }),
    /** Deletes a stored file that became no task's: the routes call it when a feedback item turned out to be added already. */
    forgetFile: internalMutation({
      args: { ref: v.string() },
      handler: async (ctx, { ref }) => {
        await ctx.storage.delete(storageIdOf(ctx, ref));
        return answerNull();
      },
    }),
    /** Where the HTTP routes find the references of the internal functions above. */
    references,
  };
};
