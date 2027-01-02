import { Array as Arr, Context, Effect, Option, pipe, Schema, Struct } from "effect";
import { getFunctionName, type WithoutSystemFields } from "convex/server";
import { compareValues } from "convex/values";
import {
  type Budgets,
  errorKept,
  manualStepOfPlace,
  nothingUsed,
  noSpend,
  type NoteWriter,
  type OutsideFailure,
  type ParentRef,
  type SkippedOther,
  type StepMeasurements,
  type TaskFile,
  type TaskNote,
  type Travelled,
  versionOf,
  type WorkflowGraph,
  type WorkforceHooks,
  type WorkflowPackage,
} from "../src/graph";
import type { AffinityBranch } from "../src/affinity-branch";
import { MACHINE_BATCH } from "../src/compute/machine";
import type { SelectedModel } from "../src/model-selection";
import { isTrue, optionalField } from "../src/optional-field";
import {
  graphHashOf,
  registeredTimersOf,
  type RegistrationOverview,
  type RegistrationSummary,
  type RegistrationTimers,
  type TimerEntry,
} from "../src/registration-summary";
import { internal } from "./_generated/api";
import { decide, deleteReview, type Review } from "./review";
import { actionHookReference, mutationHookReference } from "./hooks";
import { type DeletedRun, releaseHookOf, releaseTranscripts } from "./releasedFiles";
import { deleteKeyClaimsOfWorkflow } from "./keyClaims";
import { notesOfTask } from "./notes";
import { everyRow, rowsUntilFound } from "../src/rows";
import {
  deleteWorkflowPlaceCounts,
  initializePlaceCounts,
  isArrivalEvent,
  markPlaceCountsInitialized,
  recordFlowInserted,
  recordFlowMoved,
} from "./placeCounts";

/** How often a registered workflow's retention pass runs (`retention.ts`). */
export const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
import type { Doc, Id, TableNames } from "./_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, MutationCtx } from "./_generated/server";

export type WorkflowRow = Doc<"workflows">;
export type TaskRow = Doc<"tasks">;
export type FlowRow = Doc<"flows">;
export type StepRunRow = Doc<"stepRuns">;
export type BudgetName = StepRunRow["budget"];
export type SubWorkflowTaskRow = Doc<"subWorkflowTasks">;
export type ResourceEventDeliveryRow = Doc<"resourceEventDeliveries">;

/**
 * The component's tables, as the state transitions the engine makes. The one place Convex's promise API is
 * crossed; everything above it is Effect.
 */
export interface IWorkflowStore {
  readonly now: number;
  readonly pendingRetryOrder: boolean;
  decideReview(run: Id<"stepRuns">, rules: Review, outcome: string): Effect.fn.Return<string>;
  getWorkflow(name: string): Effect.fn.Return<Option.Option<WorkflowRow>>;
  insertWorkflow(input: {
    readonly graph: WorkflowGraph;
    readonly maybeReview: Option.Option<Review>;
    readonly maybeHooks: Option.Option<WorkforceHooks>;
    readonly maybePackage: Option.Option<WorkflowPackage>;
  }): Effect.fn.Return<WorkflowRow>;
  /**
   * Replaces the graph, review, hooks and package, and whether the organization holds the workflow where `maybePaused`
   * says; a registration naming no package leaves the workflow with none. The row is written only where this changes it,
   * and its copies are repaired either way. Answers the row, and whether its graph, review, hooks or package changed.
   */
  replaceGraph(input: {
    readonly workflow: WorkflowRow;
    readonly graph: WorkflowGraph;
    readonly maybeReview: Option.Option<Review>;
    readonly maybeHooks: Option.Option<WorkforceHooks>;
    readonly maybePackage: Option.Option<WorkflowPackage>;
    readonly maybePaused: Option.Option<boolean>;
  }): Effect.fn.Return<{ readonly workflow: WorkflowRow; readonly replaced: boolean }>;
  setBudgets(input: { readonly workflow: WorkflowRow; readonly budgets: Budgets }): Effect.fn.Return<void>;
  /** Sets the owner's limit over the definition's, or takes it off again. */
  setRunLimit(input: { readonly workflow: WorkflowRow; readonly maybeLimit: Option.Option<number> }): Effect.fn.Return<void>;
  /** Holds the workflow for its organization, or lets it go; writes nothing when it already is. */
  setPaused(input: { readonly workflow: WorkflowRow; readonly paused: boolean }): Effect.fn.Return<void>;
  startTimers(input: { readonly workflow: WorkflowRow }): Effect.fn.Return<void>;
  /**
   * The timer a tick or turn is of, while its workflow is registered and the registration the tick carries the generation
   * of is the current one; none once the workflow was removed or registered again with its timers started anew. It reads
   * the registration's copy of its timers (`registrationTimers`), never the row with its graph, unless the copy was not
   * written yet or an older release left it behind (`RegistrationTimers`).
   */
  findTimer(input: {
    readonly workflow: string;
    readonly event: string;
    readonly maybeGeneration: Option.Option<number>;
  }): Effect.fn.Return<Option.Option<CurrentTimer>>;
  /** A workflow's registration without its graph (`readRegistrationSummary`); none if it isn't registered. */
  getRegistrationSummary(workflow: string): Effect.fn.Return<Option.Option<RegistrationSummary>>;
  /**
   * Whether the timers `startTimers` started still run: the next retention pass and every timer's next tick in the current
   * generation are scheduled or running. Reads, and writes nothing.
   */
  areTimersRunning(input: { readonly workflow: WorkflowRow }): Effect.fn.Return<boolean>;
  /** Schedules a timer's next tick in its workflow's current generation, writing nothing, so a tick never contends with a call on its workflow. */
  rescheduleTimer(input: CurrentTimer): Effect.fn.Return<void>;
  /** Schedules a timer's turn at once, as a mutation apart from its tick (`Engine.timerTurn`), in the workflow's current generation. */
  scheduleTimerTurn(input: CurrentTimer): Effect.fn.Return<void>;

  /** Keeps why a timer's turn started no task, counting the turns skipped in a row. */
  recordSkippedTimerTurn(input: { readonly workflow: string; readonly event: string; readonly reason: string }): Effect.fn.Return<void>;
  /** Clears a timer event's skipped turns, once one of its turns starts a task. */
  clearSkippedTimerTurns(input: { readonly workflow: string; readonly event: string }): Effect.fn.Return<void>;
  /** The delivery receipt recorded for `(workflow, event, eventId)`, if this resource event already started a task. */
  findResourceEventDelivery(input: {
    readonly workflow: string;
    readonly event: string;
    readonly eventId: string;
  }): Effect.fn.Return<Option.Option<ResourceEventDeliveryRow>>;
  /** Records that `(workflow, event, eventId)` started `taskId` so webhook replays are deduplicated atomically. */
  recordResourceEventDelivery(input: {
    readonly workflow: string;
    readonly event: string;
    readonly eventId: string;
    readonly taskId: Id<"tasks">;
    readonly maybeOccurredAt: Option.Option<number>;
  }): Effect.fn.Return<void>;

  getTask(id: Id<"tasks">): Effect.fn.Return<Option.Option<TaskRow>>;
  insertTask(input: {
    readonly workflow: string;
    readonly fields: unknown;
    readonly files: ReadonlyArray<TaskFile>;
    readonly maybeParent: Option.Option<ParentRef>;
    readonly maybeListedAs: Option.Option<{ readonly event: string; readonly key: string }>;
    readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  }): Effect.fn.Return<TaskRow>;
  /** Marks a list task whose item left the list after it ended, or clears the mark when its item comes back. */
  setLeftWhileEnded(input: { readonly task: Id<"tasks">; readonly left: boolean }): Effect.fn.Return<void>;
  /** Every task a list event made, whatever became of it. */
  listedTasksOf(input: { readonly workflow: string; readonly event: string }): Effect.fn.Return<ReadonlyArray<TaskRow>>;
  /** The task listed under `key` on a list event, if any. */
  listedTaskOf(input: { readonly workflow: string; readonly event: string; readonly key: string }): Effect.fn.Return<Option.Option<TaskRow>>;
  /** Up to `limit` tasks listed on a list event, by key, after `afterKey`. */
  listedTasksAfter(input: {
    readonly workflow: string;
    readonly event: string;
    readonly afterKey: string;
    readonly limit: number;
  }): Effect.fn.Return<ReadonlyArray<TaskRow>>;
  setTaskData(input: { readonly task: Id<"tasks">; readonly fields: unknown; readonly files: ReadonlyArray<TaskFile> }): Effect.fn.Return<void>;
  markTaskEnded(input: { readonly task: Id<"tasks">; readonly endState: string }): Effect.fn.Return<void>;
  /** Records that the task was withdrawn (`Engine.withdraw`), to which end state, now, and why. */
  markTaskWithdrawn(input: { readonly task: Id<"tasks">; readonly endState: string; readonly note: string }): Effect.fn.Return<void>;
  /** Marks a running run's lease with the end state its task was withdrawn to, so its heartbeat tells the worker (`extendLeaseAndFindWithdrawal`). */
  markLeaseWithdrawn(input: { readonly run: Id<"stepRuns">; readonly endState: string }): Effect.fn.Return<void>;
  /** The task left the end state it had ended in: a change event resumed it. */
  markTaskResumed(task: Id<"tasks">): Effect.fn.Return<void>;
  insertSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly workflow: string }): Effect.fn.Return<void>;
  /** Schedules the next batch of a sub-workflow step's entries, as a mutation of its own (`Engine.continueSubWorkflowEntries`). */
  scheduleSubWorkflowEntries(input: { readonly flow: Id<"flows">; readonly from: number }): Effect.fn.Return<void>;
  /** Schedules the next positions of a list sync, as a mutation of its own (`Engine.continueListSync`). */
  scheduleListSync(input: {
    readonly workflow: string;
    readonly event: string;
    readonly step: string;
    readonly task: Id<"tasks">;
    readonly listed: ReadonlyArray<unknown>;
    readonly from: number;
    readonly maybeAfterKey: Option.Option<string>;
  }): Effect.fn.Return<void>;
  setSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly task: string }): Effect.fn.Return<void>;
  markSubWorkflowTaskEnded(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly endState: string }): Effect.fn.Return<void>;
  /** The record of one entry a flow waits on, if any. */
  findSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number }): Effect.fn.Return<Option.Option<SubWorkflowTaskRow>>;
  /** Which of the entries `from` up to `until` a flow has a record of. */
  recordedEntries(input: { readonly flow: Id<"flows">; readonly from: number; readonly until: number }): Effect.fn.Return<ReadonlySet<number>>;
  /** How many sub-workflow tasks a flow waited on, once every one recorded has ended; none while one has not. */
  countOnceAllEnded(flow: Id<"flows">): Effect.fn.Return<Option.Option<number>>;
  /** Every record of a flow, at most one for each item of a list field, which Convex holds to 8,192. */
  subWorkflowTasksOf(flow: Id<"flows">): Effect.fn.Return<ReadonlyArray<SubWorkflowTaskRow>>;
  /** Forgets the sub-workflow tasks a flow waited on, once it leaves their step, so its next sub-workflow step starts with none. */
  clearSubWorkflowTasks(flow: Id<"flows">): Effect.fn.Return<void>;
  /** Runs a workforce mutation hook right after this transaction commits, so another workflow component is never entered mid-transaction. */
  scheduleHook(input: { readonly hook: string; readonly args: Record<string, unknown> }): Effect.fn.Return<void>;
  /** Runs a workforce action hook right after this transaction commits (e.g. fail-open step telemetry emission). */
  scheduleActionHook(input: { readonly hook: string; readonly args: Record<string, unknown> }): Effect.fn.Return<void>;

  insertFlow(input: { readonly workflow: string; readonly task: Id<"tasks">; readonly startedBy: string; readonly place: string }): Effect.fn.Return<FlowRow>;
  getFlow(id: Id<"flows">): Effect.fn.Return<Option.Option<FlowRow>>;
  /**
   * Moves a flow to a place. `maybeNotBefore` keeps workers from taking it until then; any other move clears it.
   * `maybeTravelled`, when given, replaces its counts of limited lines travelled; otherwise they stay. Most moves spread `AT_ONCE`.
   */
  moveFlow(input: FlowMove): Effect.fn.Return<FlowRow>;
  releaseDueRetries(input: { readonly workflow: string; readonly upTo: number }): Effect.fn.Return<boolean>;
  interruptedAt(input: { readonly workflow: string; readonly step: string }): Effect.fn.Return<Option.Option<FlowRow>>;
  /**
   * The first `upTo` flows bound to a step that a worker may take now, oldest first: those interrupted in it and those in
   * its manual-entry queue (`manualPlaceOf`), which wait outside its lines.
   */
  boundHeadsOf(input: { readonly workflow: string; readonly step: string; readonly upTo: number }): Effect.fn.Return<ReadonlyArray<FlowRow>>;
  /** Every flow waiting in a manual-entry queue of any step of a workflow: one index range over those places. */
  flowsInManualQueues(workflow: string): Effect.fn.Return<ReadonlyArray<FlowRow>>;
  headOf(input: { readonly workflow: string; readonly place: string }): Effect.fn.Return<Option.Option<FlowRow>>;
  /** The first `upTo` flows waiting at a place that a worker may take now, oldest first. */
  headsOf(input: {
    readonly workflow: string;
    readonly place: string;
    readonly upTo: number;
    readonly retriesReleased: boolean;
  }): Effect.fn.Return<ReadonlyArray<FlowRow>>;
  /** The flow that has waited longest at a place, whatever its retry delay. */
  firstAt(input: { readonly workflow: string; readonly place: string }): Effect.fn.Return<Option.Option<FlowRow>>;
  /** Whether a flow one event started waits at a place, whatever its retry delay. */
  isWaitingStartedBy(input: { readonly workflow: string; readonly place: string; readonly startedBy: string }): Effect.fn.Return<boolean>;
  /** Every flow at a place. */
  flowsAt(input: { readonly workflow: string; readonly place: string }): Effect.fn.Return<ReadonlyArray<FlowRow>>;
  flowsOfTaskStartedBy(input: { readonly task: Id<"tasks">; readonly startedBy: string }): Effect.fn.Return<ReadonlyArray<FlowRow>>;
  flowsOfTask(task: Id<"tasks">): Effect.fn.Return<ReadonlyArray<FlowRow>>;
  flowsOfWorkflow(workflow: string): Effect.fn.Return<ReadonlyArray<FlowRow>>;

  workerBusy(input: { readonly workflow: string; readonly worker: string }): Effect.fn.Return<boolean>;
  runningInBudget(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }): Effect.fn.Return<ReadonlyArray<StepRunRow>>;
  /** Counts running step runs up to `upTo`, so a full budget is known without reading every run. */
  countRunning(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }): Effect.fn.Return<number>;
  insertStepRun(input: NewStepRun): Effect.fn.Return<InsertedStepRun>;
  getStepRun(id: Id<"stepRuns">): Effect.fn.Return<Option.Option<StepRunRow>>;
  runningStepRunOf(flow: Id<"flows">): Effect.fn.Return<Option.Option<StepRunRow>>;
  /** Writes to other tasks the run made that were not applied, each with why. */
  recordSkippedOthers(input: { readonly run: Id<"stepRuns">; readonly skipped: ReadonlyArray<SkippedOther> }): Effect.fn.Return<void>;
  finishStepRun(input: FinishedStepRun): Effect.fn.Return<void>;
  /** Extends a run's lease, and finds the end state its task was withdrawn to when `markLeaseWithdrawn` marked the lease. */
  extendLeaseAndFindWithdrawal(input: { readonly run: Id<"stepRuns">; readonly leaseMs: number }): Effect.fn.Return<Option.Option<string>>;
  leaseExpiryOf(run: Id<"stepRuns">): Effect.fn.Return<Option.Option<number>>;
  scheduleLeaseCheck(input: { readonly run: Id<"stepRuns">; readonly at: number }): Effect.fn.Return<void>;
  /** Schedules `internal.worker.releaseRetries` at `at` so delayed retries wake pool admission once due. */
  scheduleRetryRelease(input: { readonly workflow: string; readonly at: number }): Effect.fn.Return<void>;
  stepRunsOfTask(task: Id<"tasks">): Effect.fn.Return<ReadonlyArray<StepRunRow>>;
  /** Newest runs of one flow in one step, up to `upTo`, used to seed failure streaks for pre-upgrade flows without scanning all history. */
  recentStepRunsOfFlowStep(input: { readonly flow: Id<"flows">; readonly step: string; readonly upTo: number }): Effect.fn.Return<ReadonlyArray<StepRunRow>>;
  /** Consecutive failure streak recorded for a flow's current step, if any. */
  getFailureStreak(flow: Id<"flows">): Effect.fn.Return<Option.Option<FailureStreak>>;
  /** Records the consecutive failure streak for a flow's current step. */
  setFailureStreak(input: {
    readonly workflow: string;
    readonly flow: Id<"flows">;
    readonly step: string;
    readonly own: number;
    readonly outside: number;
  }): Effect.fn.Return<void>;
  /** Keeps a note about a task that no step wrote, such as why a call sent it back. */
  insertTaskNote(input: { readonly task: Id<"tasks">; readonly note: string }): Effect.fn.Return<void>;
  /** Keeps a note another task's run wrote on this task, with that run as who wrote it. */
  insertTaskNoteBy(input: { readonly task: Id<"tasks">; readonly note: string; readonly by: NoteWriter }): Effect.fn.Return<void>;
  /** Everything said about a task, oldest first: its step runs' notes and the notes calls left. */
  notesOfTask(task: TaskRow): Effect.fn.Return<ReadonlyArray<TaskNote>>;
  /**
   * The inputs fingerprint an inputs gate settled last: the newest finished run of the step whose task ended in one of
   * `settledBy`, across all its tasks.
   */
  lastFingerprintOf(input: {
    readonly workflow: string;
    readonly step: string;
    readonly settledBy: ReadonlyArray<string>;
  }): Effect.fn.Return<Option.Option<string>>;
  /** Deletes a workflow with every task, flow and step record it has; its timer ticks stop when they find it gone. */
  deleteWorkflow(workflow: WorkflowRow): Effect.fn.Return<void>;
}

export interface FlowMove {
  readonly flow: Id<"flows">;
  readonly place: string;
  readonly enteredAt: number;
  readonly maybeNotBefore: Option.Option<number>;
  readonly maybeTravelled: Option.Option<Travelled>;
}
/** A move after which a worker may take the flow at once, with its counts of limited lines as they were. */
export const AT_ONCE = { maybeNotBefore: Option.none<number>(), maybeTravelled: Option.none<Travelled>() } as const satisfies Pick<
  FlowMove,
  "maybeNotBefore" | "maybeTravelled"
>;

export interface NewStepRun {
  readonly flow: FlowRow;
  readonly step: string;
  readonly version: string;
  readonly budget: BudgetName;
  readonly maybeWorker: Option.Option<string>;
  readonly maybeLeaseMs: Option.Option<number>;
  readonly maybeModelChoice: Option.Option<SelectedModel>;
}

export interface InsertedStepRun {
  readonly run: StepRunRow;
  /** When the prior failed run of this same flow/queue visit ended, for retry wait calculation without extra reads. */
  readonly maybeRetrySince: Option.Option<number>;
}

export interface FinishedStepRun {
  readonly run: Id<"stepRuns">;
  readonly status: "ended" | "failed";
  readonly maybeEndState: Option.Option<string>;
  readonly maybeError: Option.Option<string>;
  readonly maybeMeasurements: Option.Option<StepMeasurements>;
  readonly maybeNote: Option.Option<string>;
  /** Set on a failed run an outside service failed: it is no try (`Engine.fail`). */
  readonly maybeOutside: Option.Option<OutsideFailure>;
}

export interface FailureStreak {
  readonly step: string;
  readonly own: number;
  readonly outside: number;
}

/** A timer of a workflow's current registration (`IWorkflowStore.findTimer`): the generation its ticks carry now. */
export interface CurrentTimer {
  readonly workflow: string;
  readonly generation: number;
  readonly event: string;
  readonly everyMs: number;
  /** Where its turn enters the workflow; none when no step takes its tasks. */
  readonly maybeEntry: Option.Option<TimerEntry>;
}

export class WorkflowStore extends Context.Service<WorkflowStore, IWorkflowStore>()("WorkflowStore") {}

/** The workflow registered under a name. */
export const findWorkflow = async (db: DatabaseReader, name: string): Promise<Option.Option<WorkflowRow>> =>
  Option.fromNullOr(
    await db
      .query("workflows")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique(),
  );

/** The fields of a workflow's row that are changed on their own: its budgets, its timers' generation, a retention pass. */
export type WorkflowRowChange = Pick<WorkflowRow, "budgets"> | Pick<WorkflowRow, "timerGeneration" | "pruning"> | Pick<WorkflowRow, "lastPruned" | "pruning">;

/**
 * A write to a workflow's row: a new one, one replaced whole, some of its fields changed over whatever the row holds now
 * (so a caller holding an older copy of the row undoes nothing written since), one deleted, or one kept as it is stored,
 * which writes only the copies that disagree with it (a registration that changes nothing, after a rollback).
 */
export type WorkflowRowWrite =
  | { readonly kind: "insert"; readonly row: WithoutSystemFields<WorkflowRow> }
  | { readonly kind: "replace"; readonly row: WorkflowRow }
  | { readonly kind: "patch"; readonly id: Id<"workflows">; readonly changes: WorkflowRowChange }
  | { readonly kind: "delete"; readonly row: WorkflowRow }
  | { readonly kind: "kept"; readonly row: WorkflowRow };

/** The copy of a workflow's registration (`registrationSummaries`), once one was written. */
export const findRegistrationSummary = async (db: DatabaseReader, name: string) =>
  Option.fromNullOr(
    await db
      .query("registrationSummaries")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique(),
  );

/** What a workflow's row says of its registration, as its copy keeps it. */
export const registrationSummaryOf = (row: WithoutSystemFields<WorkflowRow>): RegistrationSummary => ({
  graphHash: graphHashOf(row.graph),
  budgets: row.budgets,
  paused: isTrue(Option.fromUndefinedOr(row.paused)),
  ...optionalField("package", Option.fromUndefinedOr(row.package)),
});

/** The copy of what the organization's list shows of a workflow's registration (`registrationOverviews`), once one was written. */
export const findRegistrationOverview = async (db: DatabaseReader, name: string) =>
  Option.fromNullOr(
    await db
      .query("registrationOverviews")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique(),
  );

/** What a workflow's row says of what the organization's list shows of it, as its copy keeps it. */
export const registrationOverviewOf = (row: WithoutSystemFields<WorkflowRow>): RegistrationOverview => ({
  graphHash: graphHashOf(row.graph),
  version: row.version,
  budgets: row.budgets,
  ...optionalField("runLimit", Option.fromUndefinedOr(row.runLimit)),
  ...optionalField("package", Option.fromUndefinedOr(row.package)),
});

/**
 * A workflow's registration without its graph, for a caller that only decides whether to ask anything of it: its copy, or
 * what its row says where no copy was written yet. None if not registered.
 */
export const readRegistrationSummary = async (db: DatabaseReader, name: string): Promise<Option.Option<RegistrationSummary>> => {
  const maybeSummary = await findRegistrationSummary(db, name);
  if (Option.isSome(maybeSummary)) return Option.some(Struct.omit(maybeSummary.value, ["_id", "_creationTime", "name"]));
  const maybeWorkflow = await findWorkflow(db, name);
  if (Option.isNone(maybeWorkflow)) return Option.none();
  return Option.some(registrationSummaryOf(maybeWorkflow.value));
};

/** The copy of a workflow's timers (`registrationTimers`), once one was written. */
export const findRegistrationTimers = async (db: DatabaseReader, name: string) =>
  Option.fromNullOr(
    await db
      .query("registrationTimers")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique(),
  );

/** What a workflow's row says of its timers, as its copy keeps them. */
export const registrationTimersOf = (row: WithoutSystemFields<WorkflowRow>): RegistrationTimers => ({
  timerGeneration: row.timerGeneration,
  ...optionalField("pruning", Option.fromUndefinedOr(row.pruning)),
  timers: [...registeredTimersOf(row.graph)],
});

/** A workflow's row held for its organization, or let go: a row that isn't held has no `paused`. */
export const pausedAs = (row: WorkflowRow, paused: boolean): WorkflowRow => ({ ...Struct.omit(row, ["paused"]), ...(paused ? { paused } : {}) });

/**
 * THE ONE WRITER OF A WORKFLOW'S ROW. Every insert, replacement and deletion of a `workflows` row goes through here, and
 * writes the row's copies (`registrationSummaries`, `registrationOverviews` and `registrationTimers`) in the same
 * transaction, so they never disagree with it once it commits. A copy is written only when it differs: a write that
 * changes nothing the summary or the overview holds (a timer's generation, a retention pass) writes neither, so a query
 * that reads one doesn't run again for it, and writes only the copy of the timers, which no query reads. A row `kept` is
 * not written at all, only a copy that disagrees with it. Nothing else in the component writes any of the four tables
 * (test/component/registration-copy.test.ts reads the component's source to hold it to that).
 */
export const writeWorkflowRow = async (db: DatabaseWriter, write: WorkflowRowWrite): Promise<Id<"workflows">> => {
  if (write.kind === "delete") {
    const maybeSummary = await findRegistrationSummary(db, write.row.name);
    const maybeOverview = await findRegistrationOverview(db, write.row.name);
    const maybeTimers = await findRegistrationTimers(db, write.row.name);
    await db.delete(write.row._id);
    if (Option.isSome(maybeSummary)) await db.delete(maybeSummary.value._id);
    if (Option.isSome(maybeOverview)) await db.delete(maybeOverview.value._id);
    if (Option.isSome(maybeTimers)) await db.delete(maybeTimers.value._id);
    return write.row._id;
  }
  const written = await writtenWorkflowRow(db, write);
  const summary = { name: written.row.name, ...registrationSummaryOf(written.row) };
  const maybeSummary = await findRegistrationSummary(db, summary.name);
  if (Option.isNone(maybeSummary)) await db.insert("registrationSummaries", summary);
  else if (compareValues(Struct.omit(maybeSummary.value, ["_id", "_creationTime"]), summary) !== 0) await db.replace(maybeSummary.value._id, summary);
  const overview = { name: written.row.name, ...registrationOverviewOf(written.row) };
  const maybeOverview = await findRegistrationOverview(db, overview.name);
  if (Option.isNone(maybeOverview)) await db.insert("registrationOverviews", overview);
  else if (compareValues(Struct.omit(maybeOverview.value, ["_id", "_creationTime"]), overview) !== 0) await db.replace(maybeOverview.value._id, overview);
  const timers = { name: written.row.name, ...registrationTimersOf(written.row) };
  const maybeTimers = await findRegistrationTimers(db, timers.name);
  if (Option.isNone(maybeTimers)) await db.insert("registrationTimers", timers);
  else if (compareValues(Struct.omit(maybeTimers.value, ["_id", "_creationTime"]), timers) !== 0) await db.replace(maybeTimers.value._id, timers);
  return written.id;
};

/**
 * Writes a row that stays, unless it is kept, and answers it as it is stored now: a changed one read back, since the
 * caller's copy of it may be older.
 */
const writtenWorkflowRow = async (
  db: DatabaseWriter,
  write: Exclude<WorkflowRowWrite, { readonly kind: "delete" }>,
): Promise<{ readonly id: Id<"workflows">; readonly row: WithoutSystemFields<WorkflowRow> }> => {
  if (write.kind === "kept") return { id: write.row._id, row: write.row };
  if (write.kind === "insert") return { id: await db.insert("workflows", write.row), row: write.row };
  if (write.kind === "replace") {
    await db.replace(write.row._id, write.row);
    return { id: write.row._id, row: write.row };
  }
  await db.patch(write.id, write.changes);
  const row = Option.getOrThrowWith(Option.fromNullOr(await db.get(write.id)), () => new Error(`workflow row ${write.id} is gone`));
  return { id: write.id, row };
};

/** What a read of one document finds. */
const found = <Row>(read: () => Promise<Row>) => Effect.map(Effect.promise(read), (row) => Option.fromNullOr(row));

/** Every flow of a task: its arrival's, and one for each change event that started one. */
export const everyFlowOf = (db: DatabaseReader, task: Id<"tasks">) =>
  everyRow(`the flows of task ${task}`, (most) =>
    db
      .query("flows")
      .withIndex("by_task_started_by", (q) => q.eq("task", task))
      .take(most),
  );

/**
 * The flows of a workflow in the manual-entry queues of its steps (`manualPlaceOf`), as one range of the places index:
 * every place from `manual:` up to `manual;`, the character after the colon, which holds exactly those.
 */
export const manualQueuesRange = (db: DatabaseReader, workflow: string) =>
  db.query("flows").withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow).gte("place", "manual:").lt("place", "manual;"));

/** Every flow waiting in a manual-entry queue of a workflow. */
export const flowsInManualQueues = (db: DatabaseReader, workflow: string) =>
  everyRow(`the tasks of ${workflow} moved to a step by hand`, (most) => manualQueuesRange(db, workflow).take(most));

/** The flows of an index range by retry time: Convex finds the ones without the field by its missing value, which sorts first. */
const encodeNotBefore = Schema.encodeSync(Schema.Tuple([Schema.Literal("notBefore"), Schema.OptionFromUndefinedOr(Schema.Number)]));

/** How many sub-workflow tasks one read looks at for one that has not ended. */
const ENDED_PAGE = 100;

/** How many of an inputs gate's newest runs are looked at for its last settled turn, before the tasks that settled. */
const GATE_RUNS = 256;

/** How many of the tasks that ended last at each end state are looked at for an inputs gate's last settled turn. */
const SETTLED_TASKS = 256;

/**
 * How many of a workflow's newest scheduled functions `areTimersRunning` looks through for its timers' next ticks. A timer
 * whose tick is not among them starts again, as after a change: one write of the row, and never a second line of ticks,
 * since the new generation stops the old one.
 */
const NEWEST_SCHEDULED = 64;

/** Whether a scheduled function is still to run, or running now. */
const isLive = (job: { readonly state: { readonly kind: string } }): boolean => job.state.kind === "pending" || job.state.kind === "inProgress";

/**
 * Whether a scheduled function is a timer's tick. Convex names it by its canonical path, which gives the module its `.js`
 * (`events.js:timerTick`), and convex-test by the path it was scheduled with (`events:timerTick`).
 */
const TIMER_TICK = getFunctionName(internal.events.timerTick);
const isTimerTick = (name: string): boolean => name.replace(/\.js:/, ":") === TIMER_TICK;

/** The arguments of a timer's tick scheduled since generations were recorded (`events.timerTick`). */
const decodeTick = Schema.decodeUnknownOption(Schema.Tuple([Schema.Struct({ workflow: Schema.String, event: Schema.String, generation: Schema.Number })]));

export class ConvexWorkflowStore implements IWorkflowStore {
  /** Convex fixes the clock for the whole mutation, so every place a task enters in it shares this time. */
  readonly now = Date.now();
  pendingRetryOrder = false;
  /** Per-mutation cache of workflow rows so repeated lookups within one mutation avoid redundant DB reads. */
  private readonly workflowCache = new Map<string, Option.Option<WorkflowRow>>();

  constructor(private readonly ctx: MutationCtx) {}

  private *cachedWorkflow(name: string) {
    const maybeCached = Option.fromUndefinedOr(this.workflowCache.get(name));
    if (Option.isSome(maybeCached)) return maybeCached.value;
    const maybeRow = yield* Effect.promise(() => findWorkflow(this.ctx.db, name));
    this.workflowCache.set(name, maybeRow);
    return maybeRow;
  }

  private *isArrival(workflow: string, startedBy: string) {
    const maybeWorkflow = yield* this.cachedWorkflow(workflow);
    return Option.exists(maybeWorkflow, (row) => isArrivalEvent(row.graph, startedBy));
  }

  private *deleteFailureStreak(flow: Id<"flows">) {
    const maybeRow = yield* found(() =>
      this.ctx.db
        .query("flowFailureStreaks")
        .withIndex("by_flow", (q) => q.eq("flow", flow))
        .unique(),
    );
    if (Option.isSome(maybeRow)) yield* Effect.promise(() => this.ctx.db.delete(maybeRow.value._id));
  }

  /** Reads back a row this transaction just wrote; its absence would be a Convex defect, not an expected error. */
  private reload<Table extends TableNames>(id: Id<Table>, what: string) {
    return pipe(
      found(() => this.ctx.db.get(id)),
      Effect.flatMap(
        Option.match({ onNone: () => Effect.die(new Error(`${what} ${id} vanished inside its own transaction`)), onSome: (row) => Effect.succeed(row) }),
      ),
    );
  }

  *decideReview(run: Id<"stepRuns">, rules: Review, outcome: string) {
    return yield* Effect.promise(() => decide(this.ctx, run, rules, outcome));
  }

  *getWorkflow(name: string) {
    return yield* this.cachedWorkflow(name);
  }

  *insertWorkflow(input: {
    readonly graph: WorkflowGraph;
    readonly maybeReview: Option.Option<Review>;
    readonly maybeHooks: Option.Option<WorkforceHooks>;
    readonly maybePackage: Option.Option<WorkflowPackage>;
  }) {
    const id = yield* Effect.promise(() =>
      writeWorkflowRow(this.ctx.db, {
        kind: "insert",
        row: {
          name: input.graph.name,
          ...optionalField("review", input.maybeReview),
          graph: input.graph,
          budgets: input.graph.budgets,
          timerGeneration: 0,
          version: versionOf(input.graph),
          ...optionalField("hooks", input.maybeHooks),
          ...optionalField("package", input.maybePackage),
        },
      }),
    );
    yield* Effect.promise(() => markPlaceCountsInitialized(this.ctx.db, input.graph.name));
    const inserted = yield* this.reload(id, "workflow");
    this.workflowCache.set(inserted.name, Option.some(inserted));
    return inserted;
  }

  *replaceGraph(input: {
    readonly workflow: WorkflowRow;
    readonly graph: WorkflowGraph;
    readonly maybeReview: Option.Option<Review>;
    readonly maybeHooks: Option.Option<WorkforceHooks>;
    readonly maybePackage: Option.Option<WorkflowPackage>;
    readonly maybePaused: Option.Option<boolean>;
  }) {
    // A workflow registered outside a workforce keeps no hooks, and one whose registration names no package keeps none, never
    // the one an earlier registration named.
    const registered: WorkflowRow = {
      ...Struct.omit(input.workflow, ["review", "hooks", "package"]),
      ...optionalField("review", input.maybeReview),
      graph: input.graph,
      version: versionOf(input.graph),
      ...optionalField("hooks", input.maybeHooks),
      ...optionalField("package", input.maybePackage),
    };
    const updated = Option.match(input.maybePaused, { onNone: () => registered, onSome: (paused) => pausedAs(registered, paused) });
    // A registration that changes nothing writes no row, since a row holds its whole graph.
    const write: WorkflowRowWrite = compareValues(updated, input.workflow) === 0 ? { kind: "kept", row: input.workflow } : { kind: "replace", row: updated };
    yield* Effect.promise(() => writeWorkflowRow(this.ctx.db, write));
    yield* Effect.promise(() => initializePlaceCounts(this.ctx.db, updated));
    this.workflowCache.set(updated.name, Option.some(updated));
    return { workflow: updated, replaced: compareValues(registered, input.workflow) !== 0 };
  }

  *setBudgets(input: { readonly workflow: WorkflowRow; readonly budgets: Budgets }) {
    yield* Effect.promise(() => writeWorkflowRow(this.ctx.db, { kind: "patch", id: input.workflow._id, changes: { budgets: input.budgets } }));
    this.workflowCache.set(input.workflow.name, Option.some({ ...input.workflow, budgets: input.budgets }));
  }

  *setRunLimit(input: { readonly workflow: WorkflowRow; readonly maybeLimit: Option.Option<number> }) {
    const kept = Struct.omit(input.workflow, ["runLimit"]);
    const updated: WorkflowRow = { ...kept, ...optionalField("runLimit", input.maybeLimit) };
    yield* Effect.promise(() => writeWorkflowRow(this.ctx.db, { kind: "replace", row: updated }));
    this.workflowCache.set(input.workflow.name, Option.some(updated));
  }

  *setPaused(input: { readonly workflow: WorkflowRow; readonly paused: boolean }) {
    const updated = pausedAs(input.workflow, input.paused);
    if (compareValues(updated, input.workflow) === 0) return;
    yield* Effect.promise(() => writeWorkflowRow(this.ctx.db, { kind: "replace", row: updated }));
    this.workflowCache.set(input.workflow.name, Option.some(updated));
  }

  *startTimers(input: { readonly workflow: WorkflowRow }) {
    // A new generation: every tick still scheduled under the last one stops when it fires (`Engine.timerFired`).
    const timerGeneration = Math.max(this.now, input.workflow.timerGeneration + 1);
    for (const event of input.workflow.graph.events) {
      if (event.kind !== "timer") continue;
      yield* Effect.promise(() =>
        this.ctx.scheduler.runAfter(event.everyMs, internal.events.timerTick, { workflow: input.workflow.name, event: event.id, generation: timerGeneration }),
      );
    }
    yield* this.cancelPruning(input.workflow);
    const pruning = yield* Effect.promise(() =>
      this.ctx.scheduler.runAfter(PRUNE_EVERY_MS, internal.retention.scheduledPass, { workflow: input.workflow.name }),
    );
    yield* Effect.promise(() => writeWorkflowRow(this.ctx.db, { kind: "patch", id: input.workflow._id, changes: { timerGeneration, pruning } }));
    this.workflowCache.set(input.workflow.name, Option.some({ ...input.workflow, timerGeneration, pruning }));
  }

  *areTimersRunning(input: { readonly workflow: WorkflowRow }) {
    const { workflow } = input;
    const maybePruning = Option.fromUndefinedOr(workflow.pruning);
    if (Option.isNone(maybePruning)) return false;
    const pruning = maybePruning.value;
    if (!Option.exists(yield* found(() => this.ctx.db.system.get(pruning)), isLive)) return false;
    const timers = new Set(workflow.graph.events.flatMap((event) => (event.kind === "timer" ? [event.id] : [])));
    if (timers.size === 0) return true;
    const newest = yield* Effect.promise(() =>
      this.ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").order("desc").take(NEWEST_SCHEDULED),
    );
    // Newest first, a timer's first tick in this generation is the one its line of ticks goes on from: each tick schedules
    // the next as it runs, so one that ended with no later one ended the line.
    const seen = new Set<string>();
    for (const job of newest) {
      if (!isTimerTick(job.name)) continue;
      const maybeTick = Option.filter(
        Option.map(decodeTick(job.args), ([tick]) => tick),
        (tick) => tick.workflow === workflow.name && tick.generation === workflow.timerGeneration && timers.has(tick.event),
      );
      if (Option.isNone(maybeTick) || seen.has(maybeTick.value.event)) continue;
      if (!isLive(job)) return false;
      seen.add(maybeTick.value.event);
    }
    return seen.size === timers.size;
  }

  /** Cancels the workflow's next retention pass, when one is scheduled. */
  private *cancelPruning(workflow: WorkflowRow) {
    const maybePruning = Option.fromUndefinedOr(workflow.pruning);
    if (Option.isSome(maybePruning)) yield* Effect.promise(() => this.ctx.scheduler.cancel(maybePruning.value));
  }

  *findTimer(input: { readonly workflow: string; readonly event: string; readonly maybeGeneration: Option.Option<number> }) {
    const maybeCopy = yield* this.currentTimersCopy(input.workflow);
    const maybeTimers = Option.isSome(maybeCopy) ? maybeCopy : Option.map(yield* this.cachedWorkflow(input.workflow), registrationTimersOf);
    const maybeCurrent = Option.filter(maybeTimers, (timers) => Option.contains(input.maybeGeneration, timers.timerGeneration));
    return Option.flatMap(maybeCurrent, ({ timerGeneration, timers }) =>
      Option.map(
        Arr.findFirst(timers, (timer) => timer.event === input.event),
        (timer): CurrentTimer => ({
          workflow: input.workflow,
          generation: timerGeneration,
          event: timer.event,
          everyMs: timer.everyMs,
          maybeEntry: Option.fromUndefinedOr(timer.entry),
        }),
      ),
    );
  }

  /**
   * The copy of a workflow's timers while it is the row's: while the retention pass it names is still to run. An older
   * release leaves a copy behind only by cancelling that pass or after it ran (`RegistrationTimers`).
   */
  private *currentTimersCopy(workflow: string) {
    const maybeCopy = yield* Effect.promise(() => findRegistrationTimers(this.ctx.db, workflow));
    const maybePruning = Option.flatMap(maybeCopy, (copy) => Option.fromUndefinedOr(copy.pruning));
    if (Option.isNone(maybePruning)) return Option.none<RegistrationTimers>();
    const pruning = maybePruning.value;
    const maybeJob = yield* found(() => this.ctx.db.system.get(pruning));
    const maybeCurrent = Option.filter(maybeCopy, () => Option.exists(maybeJob, (job) => job.state.kind === "pending"));
    return Option.map(maybeCurrent, (copy): RegistrationTimers => Struct.omit(copy, ["_id", "_creationTime", "name"]));
  }

  *getRegistrationSummary(workflow: string) {
    return yield* Effect.promise(() => readRegistrationSummary(this.ctx.db, workflow));
  }

  *rescheduleTimer(input: CurrentTimer) {
    yield* Effect.promise(() =>
      this.ctx.scheduler.runAfter(input.everyMs, internal.events.timerTick, { workflow: input.workflow, event: input.event, generation: input.generation }),
    );
  }

  *scheduleTimerTurn(input: CurrentTimer) {
    yield* Effect.promise(() =>
      this.ctx.scheduler.runAfter(0, internal.events.timerTurn, { workflow: input.workflow, event: input.event, generation: input.generation }),
    );
  }

  private *skippedTurnOf(input: { readonly workflow: string; readonly event: string }) {
    return yield* found(() =>
      this.ctx.db
        .query("skippedTimerTurns")
        .withIndex("by_workflow_event", (q) => q.eq("workflow", input.workflow).eq("event", input.event))
        .unique(),
    );
  }

  *recordSkippedTimerTurn(input: { readonly workflow: string; readonly event: string; readonly reason: string }) {
    const maybeSkipped = yield* this.skippedTurnOf(input);
    const at = Date.now();
    if (Option.isNone(maybeSkipped)) yield* Effect.promise(() => this.ctx.db.insert("skippedTimerTurns", { ...input, at, skipped: 1 }));
    else yield* Effect.promise(() => this.ctx.db.patch(maybeSkipped.value._id, { reason: input.reason, at, skipped: maybeSkipped.value.skipped + 1 }));
  }

  *clearSkippedTimerTurns(input: { readonly workflow: string; readonly event: string }) {
    const maybeSkipped = yield* this.skippedTurnOf(input);
    if (Option.isSome(maybeSkipped)) yield* Effect.promise(() => this.ctx.db.delete(maybeSkipped.value._id));
  }

  *findResourceEventDelivery(input: { readonly workflow: string; readonly event: string; readonly eventId: string }) {
    return yield* found(() =>
      this.ctx.db
        .query("resourceEventDeliveries")
        .withIndex("by_workflow_event_id", (q) => q.eq("workflow", input.workflow).eq("event", input.event).eq("eventId", input.eventId))
        .unique(),
    );
  }

  *recordResourceEventDelivery(input: {
    readonly workflow: string;
    readonly event: string;
    readonly eventId: string;
    readonly taskId: Id<"tasks">;
    readonly maybeOccurredAt: Option.Option<number>;
  }) {
    yield* Effect.promise(() =>
      this.ctx.db.insert("resourceEventDeliveries", {
        workflow: input.workflow,
        event: input.event,
        eventId: input.eventId,
        taskId: input.taskId,
        deliveredAt: this.now,
        ...optionalField("occurredAt", input.maybeOccurredAt),
      }),
    );
  }

  *getTask(id: Id<"tasks">) {
    return yield* found(() => this.ctx.db.get(id));
  }

  *insertTask(input: {
    readonly workflow: string;
    readonly fields: unknown;
    readonly files: ReadonlyArray<TaskFile>;
    readonly maybeParent: Option.Option<ParentRef>;
    readonly maybeListedAs: Option.Option<{ readonly event: string; readonly key: string }>;
    readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  }) {
    const id = yield* Effect.promise(() =>
      this.ctx.db.insert("tasks", {
        workflow: input.workflow,
        fields: input.fields,
        files: [...input.files],
        ...optionalField("parent", input.maybeParent),
        ...optionalField("listedAs", input.maybeListedAs),
        ...optionalField("affinityBranch", input.maybeAffinityBranch),
      }),
    );
    return yield* this.reload(id, "task");
  }

  *setLeftWhileEnded(input: { readonly task: Id<"tasks">; readonly left: boolean }) {
    const maybeListedAs = Option.flatMap(yield* this.getTask(input.task), (task) => Option.fromUndefinedOr(task.listedAs));
    if (Option.isNone(maybeListedAs)) return;
    const { event, key } = maybeListedAs.value;
    yield* Effect.promise(() => this.ctx.db.patch(input.task, { listedAs: { event, key, ...(input.left ? { leftWhileEnded: true } : {}) } }));
  }

  *listedTaskOf(input: { readonly workflow: string; readonly event: string; readonly key: string }) {
    return yield* found(() =>
      this.ctx.db
        .query("tasks")
        .withIndex("by_listed", (q) => q.eq("workflow", input.workflow).eq("listedAs.event", input.event).eq("listedAs.key", input.key))
        .first(),
    );
  }

  *listedTasksAfter(input: { readonly workflow: string; readonly event: string; readonly afterKey: string; readonly limit: number }) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("tasks")
        .withIndex("by_listed", (q) => q.eq("workflow", input.workflow).eq("listedAs.event", input.event).gt("listedAs.key", input.afterKey))
        .take(input.limit),
    );
  }

  *listedTasksOf(input: { readonly workflow: string; readonly event: string }) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("tasks")
        .withIndex("by_listed", (q) => q.eq("workflow", input.workflow).eq("listedAs.event", input.event))
        .take(2048),
    );
  }

  *setTaskData(input: { readonly task: Id<"tasks">; readonly fields: unknown; readonly files: ReadonlyArray<TaskFile> }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.task, { fields: input.fields, files: [...input.files] }));
  }

  *markTaskEnded(input: { readonly task: Id<"tasks">; readonly endState: string }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.task, { endedAs: input.endState }));
  }

  *markTaskWithdrawn(input: { readonly task: Id<"tasks">; readonly endState: string; readonly note: string }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.task, { withdrawn: { endState: input.endState, at: this.now, note: input.note } }));
  }

  *markTaskResumed(task: Id<"tasks">) {
    const kept = Struct.omit(yield* this.reload(task, "task"), ["endedAs"]);
    yield* Effect.promise(() => this.ctx.db.replace(task, kept));
  }

  *scheduleListSync(input: {
    readonly workflow: string;
    readonly event: string;
    readonly step: string;
    readonly task: Id<"tasks">;
    readonly listed: ReadonlyArray<unknown>;
    readonly from: number;
    readonly maybeAfterKey: Option.Option<string>;
  }) {
    yield* Effect.promise(() =>
      this.ctx.scheduler.runAfter(0, internal.tasks.continueListSync, {
        workflow: input.workflow,
        event: input.event,
        step: input.step,
        task: input.task,
        listed: [...input.listed],
        from: input.from,
        ...optionalField("afterKey", input.maybeAfterKey),
      }),
    );
  }

  *scheduleSubWorkflowEntries(input: { readonly flow: Id<"flows">; readonly from: number }) {
    yield* Effect.promise(() => this.ctx.scheduler.runAfter(0, internal.tasks.continueSubWorkflowEntries, input));
  }

  *insertSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly workflow: string }) {
    yield* Effect.promise(() => this.ctx.db.insert("subWorkflowTasks", input));
  }

  *findSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number }) {
    return yield* found(() =>
      this.ctx.db
        .query("subWorkflowTasks")
        .withIndex("by_flow_entry", (q) => q.eq("flow", input.flow).eq("entryIndex", input.entryIndex))
        .unique(),
    );
  }

  private *subWorkflowTaskFor(input: { readonly flow: Id<"flows">; readonly entryIndex: number }) {
    const maybeRow = yield* this.findSubWorkflowTask(input);
    if (Option.isNone(maybeRow)) return yield* Effect.die(new Error(`flow ${input.flow} waits on no sub-workflow task for entry ${input.entryIndex}`));
    return maybeRow.value;
  }

  *setSubWorkflowTask(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly task: string }) {
    const row = yield* this.subWorkflowTaskFor(input);
    yield* Effect.promise(() => this.ctx.db.patch(row._id, { task: input.task }));
  }

  *markSubWorkflowTaskEnded(input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly endState: string }) {
    const row = yield* this.subWorkflowTaskFor(input);
    yield* Effect.promise(() => this.ctx.db.patch(row._id, { endedAs: input.endState }));
  }

  *recordedEntries(input: { readonly flow: Id<"flows">; readonly from: number; readonly until: number }) {
    const rows = yield* Effect.promise(() =>
      this.ctx.db
        .query("subWorkflowTasks")
        .withIndex("by_flow_entry", (q) => q.eq("flow", input.flow).gte("entryIndex", input.from).lt("entryIndex", input.until))
        .take(input.until - input.from),
    );
    return new Set(rows.map((row) => row.entryIndex));
  }

  *countOnceAllEnded(flow: Id<"flows">) {
    return yield* Effect.promise(async (): Promise<Option.Option<number>> => {
      let ended = 0;
      let before = Number.MAX_SAFE_INTEGER;
      // The last entry first: tasks are taken in the order they were made, so while any is open one of the last is, and
      // the first page almost always answers. Every record is read once, when all have ended.
      for (;;) {
        const page = await this.ctx.db
          .query("subWorkflowTasks")
          .withIndex("by_flow_entry", (q) => q.eq("flow", flow).lt("entryIndex", before))
          .order("desc")
          .take(ENDED_PAGE);
        if (page.some((row) => Option.isNone(Option.fromUndefinedOr(row.endedAs)))) return Option.none();
        ended += page.length;
        if (page.length < ENDED_PAGE) return Option.some(ended);
        before = page.reduce((lowest, row) => Math.min(lowest, row.entryIndex), before);
      }
    });
  }

  *subWorkflowTasksOf(flow: Id<"flows">) {
    return yield* Effect.promise(() =>
      everyRow(`the sub-workflow tasks of flow ${flow}`, (most) =>
        this.ctx.db
          .query("subWorkflowTasks")
          .withIndex("by_flow_entry", (q) => q.eq("flow", flow))
          .take(most),
      ),
    );
  }

  *clearSubWorkflowTasks(flow: Id<"flows">) {
    for (;;) {
      const rows = yield* Effect.promise(() =>
        this.ctx.db
          .query("subWorkflowTasks")
          .withIndex("by_flow_entry", (q) => q.eq("flow", flow))
          .take(256),
      );
      if (rows.length === 0) break;
      for (const row of rows) yield* Effect.promise(() => this.ctx.db.delete(row._id));
    }
  }

  *scheduleHook(input: { readonly hook: string; readonly args: Record<string, unknown> }) {
    const { hook, args } = input;
    yield* Effect.promise(() => this.ctx.scheduler.runAfter(0, mutationHookReference(hook), args));
  }

  *scheduleActionHook(input: { readonly hook: string; readonly args: Record<string, unknown> }) {
    const { hook, args } = input;
    yield* Effect.promise(() => this.ctx.scheduler.runAfter(0, actionHookReference(hook), args));
  }

  *insertFlow(input: { readonly workflow: string; readonly task: Id<"tasks">; readonly startedBy: string; readonly place: string }) {
    const id = yield* Effect.promise(() => this.ctx.db.insert("flows", { ...input, enteredAt: this.now, admittedAt: this.now }));
    const arrival = yield* this.isArrival(input.workflow, input.startedBy);
    yield* Effect.promise(() => recordFlowInserted(this.ctx.db, { workflow: input.workflow, place: input.place, isArrival: arrival }));
    return yield* this.reload(id, "flow");
  }

  *getFlow(id: Id<"flows">) {
    return yield* found(() => this.ctx.db.get(id));
  }

  *moveFlow(input: FlowMove) {
    const existing = yield* this.reload(input.flow, "flow");
    const previousPlace = existing.place;
    const flow = Struct.omit(existing, ["resumeFrom", "notBefore"]);
    const counted = Option.match(input.maybeTravelled, {
      onNone: () => flow,
      onSome: (travelled) => ({ ...Struct.omit(flow, ["priorFailures"]), travelled: [...travelled] }),
    });
    // A flow in a step's manual-entry queue is bound to that step, as an interrupted one is, so every take finds it there.
    const maybeBound = Option.map(manualStepOfPlace(input.place), (step) => ({ step, place: input.place }));
    const moved: FlowRow = {
      ...counted,
      place: input.place,
      enteredAt: input.enteredAt,
      ...optionalField("notBefore", input.maybeNotBefore),
      ...optionalField("resumeFrom", maybeBound),
    };
    yield* Effect.promise(() => this.ctx.db.replace(input.flow, moved));
    if (previousPlace !== input.place) {
      const arrival = yield* this.isArrival(existing.workflow, existing.startedBy);
      yield* Effect.promise(() =>
        recordFlowMoved(this.ctx.db, { workflow: existing.workflow, fromPlace: previousPlace, toPlace: input.place, isArrival: arrival }),
      );
    }
    if (Option.isSome(input.maybeTravelled) || input.place.startsWith("end:")) {
      yield* this.deleteFailureStreak(input.flow);
    }
    return moved;
  }

  /** Restore due retries to the ready index without changing their original position in the queue. */
  *releaseDueRetries(input: { readonly workflow: string; readonly upTo: number }) {
    return yield* Effect.promise(async () => {
      const page = await this.ctx.db
        .query("flows")
        .withIndex("by_workflow_retry", (q) =>
          q
            .eq("workflow", input.workflow)
            .gt(...encodeNotBefore(["notBefore", Option.none()]))
            .lte("notBefore", this.now),
        )
        .take(input.upTo + 1);
      for (const flow of page.slice(0, input.upTo)) await this.ctx.db.replace(flow._id, Struct.omit(flow, ["notBefore"]));
      return page.length > input.upTo;
    });
  }

  *interruptedAt(input: { readonly workflow: string; readonly step: string }) {
    return yield* Effect.promise(async (): Promise<Option.Option<FlowRow>> => {
      const queue = await this.ctx.db
        .query("flows")
        .withIndex("by_resume", (q) => q.eq("workflow", input.workflow).eq("resumeFrom.step", input.step))
        .take(256);
      for (const candidate of queue) if (this.mayBeTaken(candidate)) return Option.some(candidate);
      return Option.none();
    });
  }

  *boundHeadsOf(input: { readonly workflow: string; readonly step: string; readonly upTo: number }) {
    return yield* Effect.promise(async () => {
      const bound = await this.ctx.db
        .query("flows")
        .withIndex("by_resume", (q) => q.eq("workflow", input.workflow).eq("resumeFrom.step", input.step))
        .take(256);
      return bound.filter((flow) => this.mayBeTaken(flow)).slice(0, input.upTo);
    });
  }

  *flowsInManualQueues(workflow: string) {
    return yield* Effect.promise(() => flowsInManualQueues(this.ctx.db, workflow));
  }

  /** Whether a worker may take a flow now: it waits for no retry time, or its retry time has come. */
  private mayBeTaken(flow: FlowRow) {
    return Option.match(Option.fromUndefinedOr(flow.notBefore), { onNone: () => true, onSome: (notBefore) => notBefore <= this.now });
  }

  *headOf(input: { readonly workflow: string; readonly place: string }) {
    return Arr.head(yield* this.headsOf({ ...input, upTo: 1, retriesReleased: false }));
  }

  *headsOf(input: { readonly workflow: string; readonly place: string; readonly upTo: number; readonly retriesReleased: boolean }) {
    return yield* Effect.promise(async () => {
      const ready = await this.ctx.db
        .query("flows")
        .withIndex("by_workflow_place_retry", (q) =>
          q
            .eq("workflow", input.workflow)
            .eq("place", input.place)
            .eq(...encodeNotBefore(["notBefore", Option.none()])),
        )
        .take(input.upTo);
      if (input.retriesReleased) return ready;
      // Retry time and queue order are independent. Merge a small backlog directly.
      const due = await this.ctx.db
        .query("flows")
        .withIndex("by_workflow_place_retry", (q) =>
          q
            .eq("workflow", input.workflow)
            .eq("place", input.place)
            .gt(...encodeNotBefore(["notBefore", Option.none()]))
            .lte("notBefore", this.now),
        )
        .take(MACHINE_BATCH + 1);
      if (!due.length) return ready;
      if (due.length <= MACHINE_BATCH) {
        return ready
          .concat(due)
          .sort((a, b) => a.enteredAt - b.enteredAt || a._creationTime - b._creationTime)
          .slice(0, input.upTo);
      }
      // A large due queue normally has a complete, immediately usable prefix.
      const prefix = await this.ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place))
        .take(input.upTo + MACHINE_BATCH);
      const eligible = prefix.filter((flow) => this.mayBeTaken(flow));
      if (eligible.length >= input.upTo || prefix.length < input.upTo + MACHINE_BATCH) return eligible.slice(0, input.upTo);
      // A long mix of future and due rows can hide the true oldest task. Reindex
      // in durable pages before choosing across steps, even on managed-only hosts.
      if (!this.pendingRetryOrder) await this.ctx.scheduler.runAfter(0, internal.worker.releaseRetries, { workflow: input.workflow });
      this.pendingRetryOrder = true;
      return [];
    });
  }

  *firstAt(input: { readonly workflow: string; readonly place: string }) {
    return yield* found(() =>
      this.ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place))
        .first(),
    );
  }

  *isWaitingStartedBy(input: { readonly workflow: string; readonly place: string; readonly startedBy: string }) {
    return yield* Effect.promise(async () => {
      const queue = rowsUntilFound({
        what: `the tasks of ${input.workflow} at ${input.place}`,
        usual: 512,
        take: (most) =>
          this.ctx.db
            .query("flows")
            .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place))
            .take(most),
      });
      for await (const flow of queue) if (flow.startedBy === input.startedBy) return true;
      return false;
    });
  }

  *flowsAt(input: { readonly workflow: string; readonly place: string }) {
    return yield* Effect.promise(() =>
      everyRow(`the tasks of ${input.workflow} at ${input.place}`, (most) =>
        this.ctx.db
          .query("flows")
          .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", input.place))
          .take(most),
      ),
    );
  }

  *flowsOfTaskStartedBy(input: { readonly task: Id<"tasks">; readonly startedBy: string }) {
    return yield* Effect.promise(() =>
      everyRow(`the flows ${input.startedBy} started for task ${input.task}`, (most) =>
        this.ctx.db
          .query("flows")
          .withIndex("by_task_started_by", (q) => q.eq("task", input.task).eq("startedBy", input.startedBy))
          .take(most),
      ),
    );
  }

  *flowsOfTask(task: Id<"tasks">) {
    return yield* Effect.promise(() => everyFlowOf(this.ctx.db, task));
  }

  *flowsOfWorkflow(workflow: string) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow))
        .take(4096),
    );
  }

  *workerBusy(input: { readonly workflow: string; readonly worker: string }) {
    return Option.isSome(
      yield* found(() =>
        this.ctx.db
          .query("stepRuns")
          .withIndex("by_workflow_worker_status", (q) => q.eq("workflow", input.workflow).eq("worker", input.worker).eq("status", "running"))
          .first(),
      ),
    );
  }

  *runningInBudget(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", input.workflow).eq("budget", input.budget).eq("status", "running"))
        .take(input.upTo),
    );
  }

  *countRunning(input: { readonly workflow: string; readonly budget: BudgetName; readonly upTo: number }) {
    const running = yield* Effect.promise(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", input.workflow).eq("budget", input.budget).eq("status", "running"))
        .take(input.upTo),
    );
    return running.length;
  }

  *insertStepRun(input: NewStepRun) {
    const place = Option.match(Option.fromUndefinedOr(input.flow.resumeFrom), { onNone: () => input.flow.place, onSome: (resumeFrom) => resumeFrom.place });
    const maybeLatest = yield* found(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_task_step", (q) => q.eq("task", input.flow.task).eq("step", input.step))
        .order("desc")
        .first(),
    );
    const maybeRetrySince = Option.flatMap(maybeLatest, (latest) =>
      latest.flow === input.flow._id && latest.status === "failed" && latest.takenFrom.enteredAt === input.flow.enteredAt
        ? Option.fromUndefinedOr(latest.endedAt)
        : Option.none(),
    );
    const id = yield* Effect.promise(() =>
      this.ctx.db.insert("stepRuns", {
        workflow: input.flow.workflow,
        task: input.flow.task,
        flow: input.flow._id,
        step: input.step,
        budget: input.budget,
        status: "running",
        startedAt: this.now,
        takenFrom: { place, enteredAt: input.flow.enteredAt },
        version: input.version,
        call: Option.match(maybeLatest, { onNone: () => 1, onSome: (latest) => latest.call + 1 }),
        spend: noSpend,
        used: nothingUsed,
        files: [],
        transcripts: [],
        ...optionalField("worker", input.maybeWorker),
        ...optionalField("modelChoice", input.maybeModelChoice),
      }),
    );
    if (Option.isSome(input.maybeLeaseMs)) {
      const expiresAt = this.now + input.maybeLeaseMs.value;
      yield* Effect.promise(() => this.ctx.db.insert("leases", { run: id, expiresAt, heartbeatAt: this.now }));
    }
    return { run: yield* this.reload(id, "step run"), maybeRetrySince };
  }

  *getStepRun(id: Id<"stepRuns">) {
    return yield* found(() => this.ctx.db.get(id));
  }

  *runningStepRunOf(flow: Id<"flows">) {
    return yield* found(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_flow_status", (q) => q.eq("flow", flow).eq("status", "running"))
        .unique(),
    );
  }

  *recordSkippedOthers(input: { readonly run: Id<"stepRuns">; readonly skipped: ReadonlyArray<SkippedOther> }) {
    yield* Effect.promise(() => this.ctx.db.patch(input.run, { skippedOthers: [...input.skipped] }));
  }

  *finishStepRun(input: FinishedStepRun) {
    yield* Effect.promise(() =>
      this.ctx.db.patch(input.run, {
        status: input.status,
        endedAt: this.now,
        ...optionalField("endState", input.maybeEndState),
        ...optionalField("error", Option.map(input.maybeError, errorKept)),
        ...optionalField("note", input.maybeNote),
        ...optionalField("outside", input.maybeOutside),
        ...Option.match(input.maybeMeasurements, {
          onNone: () => ({}),
          onSome: (measurements) => ({
            spend: measurements.spend,
            metered: true,
            ...(Option.contains(Option.fromUndefinedOr(measurements.usageIncomplete), true) ? { usageIncomplete: true } : {}),
            ...optionalField("usage", Option.fromUndefinedOr(measurements.usage)),
            ...optionalField("reported", Option.fromUndefinedOr(measurements.reported)),
            used: measurements.used,
            files: measurements.files,
            transcripts: measurements.transcripts,
            ...optionalField("fingerprint", Option.fromUndefinedOr(measurements.fingerprint)),
            ...optionalField("agent", Option.fromUndefinedOr(measurements.agent)),
          }),
        }),
      }),
    );
    yield* this.deleteLease(input.run);
  }

  private *deleteLease(run: Id<"stepRuns">) {
    const maybeLease = yield* this.leaseOf(run);
    if (Option.isSome(maybeLease)) yield* Effect.promise(() => this.ctx.db.delete(maybeLease.value._id));
  }

  private *leaseOf(run: Id<"stepRuns">) {
    return yield* found(() =>
      this.ctx.db
        .query("leases")
        .withIndex("by_run", (q) => q.eq("run", run))
        .unique(),
    );
  }

  *leaseExpiryOf(run: Id<"stepRuns">) {
    return Option.map(yield* this.leaseOf(run), (lease) => lease.expiresAt);
  }

  *extendLeaseAndFindWithdrawal(input: { readonly run: Id<"stepRuns">; readonly leaseMs: number }) {
    const maybeLease = yield* this.leaseOf(input.run);
    if (Option.isNone(maybeLease)) return Option.none<string>();
    const lease = maybeLease.value;
    yield* Effect.promise(() => this.ctx.db.patch(lease._id, { expiresAt: this.now + input.leaseMs, heartbeatAt: this.now }));
    return Option.fromUndefinedOr(lease.withdrawnTo);
  }

  *markLeaseWithdrawn(input: { readonly run: Id<"stepRuns">; readonly endState: string }) {
    const maybeLease = yield* this.leaseOf(input.run);
    if (Option.isSome(maybeLease)) yield* Effect.promise(() => this.ctx.db.patch(maybeLease.value._id, { withdrawnTo: input.endState }));
  }

  *scheduleLeaseCheck(input: { readonly run: Id<"stepRuns">; readonly at: number }) {
    yield* Effect.promise(() => this.ctx.scheduler.runAt(input.at, internal.worker.expireLease, { run: input.run }));
  }

  *scheduleRetryRelease(input: { readonly workflow: string; readonly at: number }) {
    yield* Effect.promise(() => this.ctx.scheduler.runAt(input.at, internal.worker.releaseRetries, { workflow: input.workflow }));
  }

  *stepRunsOfTask(task: Id<"tasks">) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_task", (q) => q.eq("task", task))
        .take(1024),
    );
  }

  *recentStepRunsOfFlowStep(input: { readonly flow: Id<"flows">; readonly step: string; readonly upTo: number }) {
    return yield* Effect.promise(() =>
      this.ctx.db
        .query("stepRuns")
        .withIndex("by_flow_step_started", (q) => q.eq("flow", input.flow).eq("step", input.step))
        .order("desc")
        .take(input.upTo),
    );
  }

  *getFailureStreak(flow: Id<"flows">) {
    return Option.map(
      yield* found(() =>
        this.ctx.db
          .query("flowFailureStreaks")
          .withIndex("by_flow", (q) => q.eq("flow", flow))
          .unique(),
      ),
      ({ step, own, outside }): FailureStreak => ({ step, own, outside }),
    );
  }

  *setFailureStreak(input: { readonly workflow: string; readonly flow: Id<"flows">; readonly step: string; readonly own: number; readonly outside: number }) {
    const maybeExisting = yield* found(() =>
      this.ctx.db
        .query("flowFailureStreaks")
        .withIndex("by_flow", (q) => q.eq("flow", input.flow))
        .unique(),
    );
    if (Option.isNone(maybeExisting)) yield* Effect.promise(() => this.ctx.db.insert("flowFailureStreaks", input));
    else yield* Effect.promise(() => this.ctx.db.patch(maybeExisting.value._id, { step: input.step, own: input.own, outside: input.outside }));
  }

  *insertTaskNote(input: { readonly task: Id<"tasks">; readonly note: string }) {
    yield* Effect.promise(() => this.ctx.db.insert("taskNotes", { task: input.task, note: input.note, at: this.now }));
  }

  *insertTaskNoteBy(input: { readonly task: Id<"tasks">; readonly note: string; readonly by: NoteWriter }) {
    yield* Effect.promise(() => this.ctx.db.insert("taskNotes", { task: input.task, note: input.note, at: this.now, by: input.by }));
  }

  *lastFingerprintOf(input: { readonly workflow: string; readonly step: string; readonly settledBy: ReadonlyArray<string> }) {
    return yield* Effect.promise(async (): Promise<Option.Option<string>> => {
      const runs = await this.ctx.db
        .query("stepRuns")
        .withIndex("by_workflow_step_status_started", (q) => q.eq("workflow", input.workflow).eq("step", input.step).eq("status", "ended"))
        .order("desc")
        .take(GATE_RUNS);
      for (const run of runs) {
        const maybeFingerprint = Option.fromUndefinedOr(run.fingerprint);
        if (Option.isNone(maybeFingerprint)) continue;
        const maybeEndedAs = Option.flatMap(Option.fromNullOr(await this.ctx.db.get(run.task)), (task) => Option.fromUndefinedOr(task.endedAs));
        if (Option.exists(maybeEndedAs, (endedAs) => input.settledBy.includes(endedAs))) return maybeFingerprint;
      }
      // A gate that has found nothing changed for longer than those runs: its last settled turn is among the tasks that
      // ended last where a settled turn ends.
      return runs.length < GATE_RUNS ? Option.none() : await this.fingerprintOfLastSettledTask(input);
    });
  }

  private async fingerprintOfLastSettledTask(input: {
    readonly workflow: string;
    readonly step: string;
    readonly settledBy: ReadonlyArray<string>;
  }): Promise<Option.Option<string>> {
    let newest = Number.NEGATIVE_INFINITY;
    let maybeLast = Option.none<string>();
    for (const endState of input.settledBy) {
      const settled = await this.ctx.db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", input.workflow).eq("place", `end:${endState}`))
        .order("desc")
        .take(SETTLED_TASKS);
      for (const { _id, task } of settled) {
        const runs = await this.ctx.db
          .query("stepRuns")
          .withIndex("by_flow_step_started", (q) => q.eq("flow", _id).eq("step", input.step))
          .order("desc")
          .take(16);
        const maybeRun = Arr.findFirst(runs, (run) => run.status === "ended" && Option.isSome(Option.fromUndefinedOr(run.fingerprint)));
        if (Option.isNone(maybeRun) || maybeRun.value.startedAt <= newest) continue;
        const maybeEndedAs = Option.flatMap(Option.fromNullOr(await this.ctx.db.get(task)), (row) => Option.fromUndefinedOr(row.endedAs));
        if (!Option.contains(maybeEndedAs, endState)) continue;
        newest = maybeRun.value.startedAt;
        maybeLast = Option.fromUndefinedOr(maybeRun.value.fingerprint);
      }
    }
    return maybeLast;
  }

  *notesOfTask(task: TaskRow) {
    return yield* Effect.promise(() => notesOfTask(this.ctx.db, task));
  }

  *deleteWorkflow(workflow: WorkflowRow) {
    yield* this.cancelPruning(workflow);
    const name = workflow.name;
    this.workflowCache.delete(name);
    yield* Effect.promise(() => deleteWorkflowPlaceCounts(this.ctx.db, name));
    yield* Effect.promise(() => deleteKeyClaimsOfWorkflow(this.ctx.db, name));
    const released: Array<DeletedRun> = [];
    for (;;) {
      const streaks = yield* Effect.promise(() =>
        this.ctx.db
          .query("flowFailureStreaks")
          .withIndex("by_workflow", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (streaks.length === 0) break;
      for (const streak of streaks) yield* Effect.promise(() => this.ctx.db.delete(streak._id));
    }
    for (;;) {
      const runs = yield* Effect.promise(() =>
        this.ctx.db
          .query("stepRuns")
          .withIndex("by_workflow_budget_status", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (runs.length === 0) break;
      for (const run of runs) {
        yield* Effect.promise(() => deleteReview(this.ctx, run._id));
        yield* this.deleteLease(run._id);
        yield* Effect.promise(() => this.ctx.db.delete(run._id));
        released.push({ run: run._id, task: run.task, transcripts: run.transcripts });
      }
    }
    for (;;) {
      const flows = yield* Effect.promise(() =>
        this.ctx.db
          .query("flows")
          .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (flows.length === 0) break;
      for (const flow of flows) {
        yield* this.clearSubWorkflowTasks(flow._id);
        yield* Effect.promise(() => this.ctx.db.delete(flow._id));
      }
    }
    for (;;) {
      const tasks = yield* Effect.promise(() =>
        this.ctx.db
          .query("tasks")
          .withIndex("by_workflow", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (tasks.length === 0) break;
      for (const task of tasks) {
        for (;;) {
          const notes = yield* Effect.promise(() =>
            this.ctx.db
              .query("taskNotes")
              .withIndex("by_task", (q) => q.eq("task", task._id))
              .take(256),
          );
          if (notes.length === 0) break;
          for (const note of notes) yield* Effect.promise(() => this.ctx.db.delete(note._id));
        }
        yield* Effect.promise(() => this.ctx.db.delete(task._id));
      }
    }
    for (;;) {
      const imports = yield* Effect.promise(() =>
        this.ctx.db
          .query("taskImports")
          .withIndex("by_key", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (imports.length === 0) break;
      for (const row of imports) yield* Effect.promise(() => this.ctx.db.delete(row._id));
    }
    for (;;) {
      const sources = yield* Effect.promise(() =>
        this.ctx.db
          .query("importSources")
          .withIndex("by_source", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (sources.length === 0) break;
      for (const row of sources) yield* Effect.promise(() => this.ctx.db.delete(row._id));
    }
    for (;;) {
      const skipped = yield* Effect.promise(() =>
        this.ctx.db
          .query("skippedTimerTurns")
          .withIndex("by_workflow_event", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (skipped.length === 0) break;
      for (const row of skipped) yield* Effect.promise(() => this.ctx.db.delete(row._id));
    }
    for (;;) {
      const deliveries = yield* Effect.promise(() =>
        this.ctx.db
          .query("resourceEventDeliveries")
          .withIndex("by_workflow_event_id", (q) => q.eq("workflow", name))
          .take(256),
      );
      if (deliveries.length === 0) break;
      for (const row of deliveries) yield* Effect.promise(() => this.ctx.db.delete(row._id));
    }
    yield* Effect.promise(() => releaseTranscripts(this.ctx, { workflow: name, runs: released, findHook: () => Promise.resolve(releaseHookOf(workflow)) }));
    yield* Effect.promise(() => writeWorkflowRow(this.ctx.db, { kind: "delete", row: workflow }));
  }
}
