import { compareValues, type Value } from "convex/values";
import { Array as Arr, Effect, Option, Predicate, Record } from "effect";
import { affinityBranchProblems, resolveAffinityBranch, type AffinityBranch } from "../src/affinity-branch";
import { MACHINE_BATCH } from "../src/compute/machine";
import { acceptsModel, type SelectedModel } from "../src/model-selection";
import { optionalField } from "../src/optional-field";
import { type TimerEntry, timerEntryOf } from "../src/registration-summary";
import {
  actsOutsidePlatform,
  budgetOfStepKind,
  type Budgets,
  createsTasks,
  computeResourcesOf,
  everySubWorkflowTaskEnded,
  endStateOfPlace,
  findEntryStep,
  type GraphEvent,
  type GraphLine,
  type GraphStep,
  inputPlacesOf,
  lineFrom,
  lineOutOfStep,
  type LineStart,
  manualPlaceOf,
  moveDestinationOf,
  type NoteWriter,
  type OutsideFailure,
  placeAtEndOf,
  placeAtStartOf,
  problemsOf,
  resumableEndsOf,
  stepOfPlace,
  type SkippedOther,
  type StepMeasurements,
  type TaskFile,
  type TaskNote,
  type ReviewSettings,
  type SubWorkflow,
  warmKeepingOf,
  type WorkflowGraph,
} from "../src/graph";
import type { Id } from "./_generated/dataModel";
import {
  EndStateNotFinal,
  type EngineError,
  InvalidAffinityBranch,
  InvalidGraph,
  InvalidResourceEvent,
  InvalidTaskFields,
  StepNotFound,
  StepRunNotRunning,
  TaskInProgress,
  TaskNotFound,
  TaskWithdrawn,
  UnknownEndState,
  UnknownEvent,
  UnknownStep,
  WorkflowNotRegistered,
} from "./errors";
import { AT_ONCE, type FlowRow, type StepRunRow, type TaskRow, type WorkflowRow, WorkflowStore } from "./store";
import type { ParentRef, WorkforceHooks, WorkflowPackage } from "../src/graph";
import type { StepTelemetryEvent } from "../src/workflows/telemetry";
import { admissionPlaces, inProgressTasks, runLimitsOf } from "./admission";

/**
 * The workflow engine: every decision about where a task goes next. Code and agent steps are run by workers, which
 * take a task through `take` and report through `complete` or `fail`; sub-workflow steps run here, inside Convex.
 */

type Run<A> = Effect.fn.Return<A, EngineError, WorkflowStore>;

/** A task's attribute fields, as its workflow's task schema encoded them. */
type Fields = Readonly<Record<string, unknown>>;

/** What an operation says of a step that ends without a worker's report: nothing measured, and nothing to note. */
const UNREPORTED = { maybeMeasurements: Option.none<StepMeasurements>(), maybeNote: Option.none<string>() } as const;

const countOf = (counts: ReadonlyMap<string, number>, key: string): number => Option.getOrElse(Option.fromUndefinedOr(counts.get(key)), () => 0);

export const stepPlace = (step: string) => `step:${step}`;

const isHumanStep = (step: GraphStep): boolean =>
  Option.exists(Option.fromUndefinedOr(step.activity), (activity) => Option.contains(Option.fromUndefinedOr(activity.kind), "human"));

const stepModelOf = (maybeModelChoice: Option.Option<{ readonly model: string }>, maybeMeasurements: Option.Option<StepMeasurements>): Option.Option<string> =>
  Option.orElse(
    Option.map(maybeModelChoice, ({ model }) => model),
    () => Option.flatMap(maybeMeasurements, (measurements) => Option.fromUndefinedOr(measurements.agent)),
  );

const emitTelemetry = function* (workflow: WorkflowRow, event: StepTelemetryEvent): Run<void> {
  const maybeHook = Option.flatMap(Option.fromUndefinedOr(workflow.hooks), (hooks) => Option.fromUndefinedOr(hooks.emitStepTelemetry));
  if (Option.isNone(maybeHook)) return;
  const store = yield* WorkflowStore;
  yield* store.scheduleActionHook({ hook: maybeHook.value, args: { event } });
};

const waitEventForStart = (input: {
  readonly workflow: string;
  readonly step: GraphStep;
  readonly enteredAt: number;
  readonly startedAt: number;
  readonly maybeRetrySince: Option.Option<number>;
  readonly maybeWorker: Option.Option<string>;
  readonly maybeModel: Option.Option<string>;
}): StepTelemetryEvent => {
  const waitKind = Option.isSome(input.maybeRetrySince) ? "retry" : isHumanStep(input.step) ? "input" : "queue";
  const waitStart = Option.match(input.maybeRetrySince, {
    onNone: () => input.enteredAt,
    onSome: (retrySince) => Math.max(retrySince, input.enteredAt),
  });
  return {
    kind: "wait",
    workflow: input.workflow,
    stepId: input.step.id,
    stepKind: input.step.kind,
    waitKind,
    outcome: "started",
    timestamp: input.startedAt,
    waitMs: Math.max(0, input.startedAt - waitStart),
    ...optionalField("worker", input.maybeWorker),
    ...optionalField("model", input.maybeModel),
  };
};

const workflowNamed = function* (name: string): Run<WorkflowRow> {
  const store = yield* WorkflowStore;
  const maybeWorkflow = yield* store.getWorkflow(name);
  if (Option.isNone(maybeWorkflow)) return yield* Effect.fail(new WorkflowNotRegistered({ workflow: name }));
  return maybeWorkflow.value;
};

const stepNamed = function* (input: { readonly workflow: WorkflowRow; readonly step: string }): Run<GraphStep> {
  const maybeStep = Arr.findFirst(input.workflow.graph.steps, (candidate) => candidate.id === input.step);
  if (Option.isNone(maybeStep)) return yield* Effect.fail(new StepNotFound({ workflow: input.workflow.name, step: input.step }));
  return maybeStep.value;
};

const taskWithId = function* (id: Id<"tasks">): Run<TaskRow> {
  const store = yield* WorkflowStore;
  const maybeTask = yield* store.getTask(id);
  if (Option.isNone(maybeTask)) return yield* Effect.fail(new TaskNotFound({ task: id }));
  return maybeTask.value;
};

const flowWithId = function* (id: Id<"flows">): Run<FlowRow> {
  const store = yield* WorkflowStore;
  const maybeFlow = yield* store.getFlow(id);
  if (Option.isNone(maybeFlow)) return yield* Effect.die(new Error(`flow ${id} is referenced but missing`));
  return maybeFlow.value;
};

const lineOutOf = function* (input: { readonly workflow: WorkflowRow; readonly start: LineStart }): Run<GraphLine> {
  const maybeLine = lineFrom(input.workflow.graph, input.start);
  if (Option.isNone(maybeLine)) {
    return yield* Effect.fail(new InvalidGraph({ workflow: input.workflow.name, problems: [`no line leaves ${JSON.stringify(input.start)}`] }));
  }
  return maybeLine.value;
};

/** How deep a step looks past tasks its workflow's in-progress limit holds back for the first it may start. */
const ADMISSION_DEPTH = 50;

// Only the machine planner reserves admissions, in memory for a single claim. A worker still takes its own lease.
type AdmitFlow = (flow: FlowRow, reserve: boolean) => Run<boolean>;

interface AdmissionCheck {
  readonly admits: AdmitFlow;
  /** True when the workflow-wide cap is already full, so no arrival queue candidate can be admitted. */
  readonly atWorkflowLimit: boolean;
}

/**
 * Which flows waiting in front of a step may go in, by the workflow's in-progress limit (`inProgress` in `graph.ts`): a
 * flow on a line an event started may start its task only while fewer than `limit` tasks (of its `per` value) are past
 * such a line and not ended. Any other flow's task is in progress already. Absent a limit, every flow may.
 */
const admissionCheckOf = function* (workflow: WorkflowRow): Run<Option.Option<AdmissionCheck>> {
  const store = yield* WorkflowStore;
  const { maybeLimit, maybePer } = runLimitsOf(workflow);
  if (Option.isNone(maybeLimit) && Option.isNone(maybePer)) return Option.none();
  const places = admissionPlaces(workflow.graph);
  const flows: FlowRow[] = [];
  for (const place of places.progressPlaces) flows.push(...(yield* store.flowsAt({ workflow: workflow.name, place })));
  flows.push(...(yield* store.flowsInManualQueues(workflow.name)));
  const active = inProgressTasks(places, flows);
  const atWorkflowLimit = Option.exists(maybeLimit, (limit) => active.size >= limit);
  // Every task without the field shares one key, which no value's JSON is.
  const keyOf = function* (task: Id<"tasks">, field: string): Run<string> {
    const fields: unknown = (yield* taskWithId(task)).fields;
    return Predicate.hasProperty(fields, field) ? JSON.stringify(fields[field]) : "no value";
  };
  const counts = new Map<string, number>();
  if (Option.isSome(maybePer) && !atWorkflowLimit)
    for (const task of active) {
      const key = yield* keyOf(task, maybePer.value.field);
      counts.set(key, countOf(counts, key) + 1);
    }
  const admits: AdmitFlow = function* (flow: FlowRow, reserve: boolean) {
    if (!places.arrivalPlaces.has(flow.place)) return true;
    if (Option.isSome(maybeLimit) && active.size >= maybeLimit.value) return false;
    if (Option.isSome(maybePer)) {
      const key = yield* keyOf(flow.task, maybePer.value.field);
      const count = countOf(counts, key);
      if (count >= maybePer.value.limit) return false;
      if (reserve) counts.set(key, count + 1);
    }
    if (reserve) active.add(flow.task);
    return true;
  };
  return Option.some({ admits, atWorkflowLimit });
};

const admissionOf = function* (workflow: WorkflowRow): Run<Option.Option<AdmitFlow>> {
  return Option.map(yield* admissionCheckOf(workflow), ({ admits }) => admits);
};

/**
 * The head of the queue in front of a step: the task that has waited longest across every line into it, among those
 * its workflow's in-progress limit lets start.
 */
const headInFrontOf = function* (input: {
  readonly workflow: WorkflowRow;
  readonly step: string;
  readonly drainOnly: boolean;
  readonly maybeLoadAdmission: Option.Option<() => Run<Option.Option<AdmissionCheck>>>;
}): Run<Option.Option<FlowRow>> {
  const store = yield* WorkflowStore;
  const { maybeLimit, maybePer } = runLimitsOf(input.workflow);
  const hasRunLimit = Option.isSome(maybeLimit) || Option.isSome(maybePer);
  const arrivalPlaces = hasRunLimit ? admissionPlaces(input.workflow.graph).arrivalPlaces : new Set<string>();
  let maybeLoaded = Option.none<Option.Option<AdmissionCheck>>();
  const loadAdmission = function* (): Run<Option.Option<AdmissionCheck>> {
    if (Option.isSome(maybeLoaded)) return maybeLoaded.value;
    const maybeNext = Option.isSome(input.maybeLoadAdmission) ? yield* input.maybeLoadAdmission.value() : yield* admissionCheckOf(input.workflow);
    maybeLoaded = Option.some(maybeNext);
    return maybeNext;
  };
  let maybeOldest = yield* store.interruptedAt({ workflow: input.workflow.name, step: input.step });
  // During a package upgrade the previous worker can resume interrupted work and drain downstream queues only.
  const skippedPlaces = new Set(input.drainOnly ? input.workflow.graph.lines.filter((line) => "event" in line.from).map(placeAtEndOf) : []);
  for (const place of inputPlacesOf(input.workflow.graph, input.step)) {
    if (skippedPlaces.has(place)) continue;
    let maybeHead: Option.Option<FlowRow> = Option.none();
    if (!hasRunLimit || !arrivalPlaces.has(place)) {
      maybeHead = yield* store.headOf({ workflow: input.workflow.name, place });
    } else {
      // Check the queue head first so an empty arrival queue skips scanning progress places altogether.
      const maybeFirst = yield* store.headOf({ workflow: input.workflow.name, place });
      if (Option.isSome(maybeFirst)) {
        const maybeCheck = yield* loadAdmission();
        if (Option.isNone(maybeCheck)) {
          maybeHead = maybeFirst;
        } else if (!maybeCheck.value.atWorkflowLimit) {
          if (yield* maybeCheck.value.admits(maybeFirst.value, false)) {
            maybeHead = maybeFirst;
          } else if (Option.isSome(maybePer)) {
            for (const candidate of yield* store.headsOf({ workflow: input.workflow.name, place, upTo: ADMISSION_DEPTH, retriesReleased: false })) {
              if (!(yield* maybeCheck.value.admits(candidate, false))) continue;
              maybeHead = Option.some(candidate);
              break;
            }
          }
        }
      }
    }
    if (Option.isNone(maybeHead)) continue;
    const head = maybeHead.value;
    if (
      Option.isNone(maybeOldest) ||
      head.enteredAt < maybeOldest.value.enteredAt ||
      (head.enteredAt === maybeOldest.value.enteredAt && head._creationTime < maybeOldest.value._creationTime)
    ) {
      maybeOldest = maybeHead;
    }
  }
  return maybeOldest;
};

const startFlow = function* (input: { readonly workflow: WorkflowRow; readonly task: TaskRow; readonly event: string }): Run<void> {
  const store = yield* WorkflowStore;
  const line = yield* lineOutOf({ workflow: input.workflow, start: { event: input.event } });
  const flow = yield* store.insertFlow({ workflow: input.workflow.name, task: input.task._id, startedBy: input.event, place: placeAtEndOf(line) });
  yield* afterArriving({ workflow: input.workflow, flow });
};

/**
 * A flow that reached an end state no step consumes has ended. When it is the flow that brought its task in and the
 * task belongs to a parent's sub-workflow step, the parent hears of it.
 */
const afterArriving = function* (input: { readonly workflow: WorkflowRow; readonly flow: FlowRow }): Run<void> {
  const store = yield* WorkflowStore;
  const maybeEndState = endStateOfPlace(input.flow.place);
  if (Option.isNone(maybeEndState)) return;
  const endState = maybeEndState.value;
  if (Option.isSome(lineFrom(input.workflow.graph, { end: endState }))) return;
  if (!input.workflow.graph.events.some((event) => event.id === input.flow.startedBy && createsTasks(event))) return;
  yield* store.markTaskEnded({ task: input.flow.task, endState });
  const task = yield* taskWithId(input.flow.task);
  const maybeParent = Option.fromUndefinedOr(task.parent);
  if (Option.isNone(maybeParent)) return;
  const hooks = yield* workforceHooksOf(input.workflow);
  yield* store.scheduleHook({
    hook: hooks.subWorkflowTaskEnded,
    args: { parent: maybeParent.value, task: task._id, workflow: input.workflow.name, endState, fields: task.fields },
  });
};

/** The workforce mutations that carry tasks between workflows; a workflow gets them when a workforce registers it. */
const workforceHooksOf = function* (workflow: WorkflowRow): Run<WorkforceHooks> {
  const maybeHooks = Option.fromUndefinedOr(workflow.hooks);
  if (Option.isNone(maybeHooks)) {
    return yield* Effect.fail(new InvalidGraph({ workflow: workflow.name, problems: ["it has sub-workflow tasks but was not registered by a workforce"] }));
  }
  return maybeHooks.value;
};

/**
 * A task this workflow's sub-workflow step created in another workflow has ended there (the workforce relays it). Its
 * fields are collected when the step asks for them; once every such task of the step has ended, the step ends.
 */
export const subWorkflowTaskEnded = function* (input: {
  readonly flow: Id<"flows">;
  readonly entryIndex: number;
  readonly endState: string;
  readonly fields: unknown;
  /** The sub-workflow task that ended, and its workflow. */
  readonly task: string;
  readonly workflow: string;
}): Run<void> {
  const store = yield* WorkflowStore;
  const maybeParentFlow = yield* store.getFlow(input.flow);
  // A child re-opened after its parent's step took its end, such as one requeued after it matched, is no longer that
  // step's: its parent has moved on (a send-back requeues the parent instead), so its end is kept on the parent as a note.
  const maybeEntry = yield* store.findSubWorkflowTask({ flow: input.flow, entryIndex: input.entryIndex });
  if (Option.isNone(maybeParentFlow) || !Option.exists(maybeEntry, (row) => Option.contains(Option.fromUndefinedOr(row.task), input.task))) {
    const maybeParentTask = Option.isNone(maybeParentFlow) ? Option.none() : yield* store.getTask(maybeParentFlow.value.task);
    if (Option.isSome(maybeParentTask)) {
      yield* store.insertTaskNote({
        task: maybeParentTask.value._id,
        note: `${input.workflow} task ${input.task} ended again, "${input.endState}", after this task had moved on`,
      });
    }
    return;
  }
  const parentFlow = maybeParentFlow.value;
  const parentWorkflow = yield* workflowNamed(parentFlow.workflow);
  const maybeStep = stepOfPlace(parentFlow.place);
  if (Option.isNone(maybeStep)) return yield* Effect.die(new Error(`flow ${parentFlow._id} waits on sub-workflow tasks but is at ${parentFlow.place}`));
  const step = yield* stepNamed({ workflow: parentWorkflow, step: maybeStep.value });
  const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
  if (Option.isNone(maybeSubWorkflow)) return yield* Effect.die(new Error(`step ${step.id} has sub-workflow tasks but no sub-workflow`));
  const subWorkflow = maybeSubWorkflow.value;
  yield* store.markSubWorkflowTaskEnded({ flow: parentFlow._id, entryIndex: input.entryIndex, endState: input.endState });

  const maybeCollect = Option.filter(Option.fromUndefinedOr(subWorkflow.collect), (collect) => collect.endState === input.endState);
  if (Option.isSome(maybeCollect)) {
    const parentTask = yield* taskWithId(parentFlow.task);
    const parentFields = yield* fieldsOf({ task: parentTask, fields: parentTask.fields });
    const { into } = maybeCollect.value;
    const collected = Option.getOrElse(Option.filter(Record.get(parentFields, into), Array.isArray), () => []);
    yield* changeTask({
      workflow: parentWorkflow,
      task: parentTask,
      fields: { ...parentFields, [into]: [...collected, input.fields] },
      files: parentTask.files,
    });
  }

  const maybeEnded = yield* store.countOnceAllEnded(parentFlow._id);
  if (Option.isNone(maybeEnded)) return;
  const ended = maybeEnded.value;
  // Entries are started in batches (`fanOut`): the step ends only once every one has been started and has ended.
  const maybeStarted = entriesOf({ subWorkflow, task: yield* taskWithId(parentFlow.task) });
  if (Option.exists(maybeStarted, (started) => ended < started.length)) return;
  // The child's fields its parent asked for come back onto the parent as the step ends, starting its change events.
  const isEach = Option.isSome(Option.fromUndefinedOr(subWorkflow.each));
  const returns = Option.getOrElse(Option.fromUndefinedOr(subWorkflow.returns), () => []);
  if (!isEach && returns.length > 0 && Predicate.isObjectOrArray(input.fields)) {
    const childFields = input.fields;
    const returned = returns.flatMap((field) => (Predicate.hasProperty(childFields, field) ? [[field, childFields[field]] as const] : []));
    const parentTask = yield* taskWithId(parentFlow.task);
    const fields = { ...(yield* fieldsOf({ task: parentTask, fields: parentTask.fields })), ...Object.fromEntries(returned) };
    yield* changeTask({ workflow: parentWorkflow, task: parentTask, fields, files: parentTask.files });
  }
  yield* leaveStep({ workflow: parentWorkflow, flow: parentFlow, step, endState: isEach ? everySubWorkflowTaskEnded : input.endState, ...UNREPORTED });
  yield* advance(parentWorkflow.name);
};

/** The workforce created the sub-workflow task for one entry; recorded so the parent can show its sub-workflow tasks. */
export const recordSubWorkflowTask = function* (input: { readonly flow: Id<"flows">; readonly entryIndex: number; readonly task: string }): Run<void> {
  const store = yield* WorkflowStore;
  yield* store.setSubWorkflowTask(input);
};

const leaveStep = function* (input: {
  readonly workflow: WorkflowRow;
  readonly flow: FlowRow;
  readonly step: GraphStep;
  readonly endState: string;
  readonly maybeMeasurements: Option.Option<StepMeasurements>;
  /** What the step said about the task, kept on its run. */
  readonly maybeNote: Option.Option<string>;
}): Run<void> {
  const store = yield* WorkflowStore;
  if (!input.step.endStates.includes(input.endState)) {
    return yield* Effect.fail(new UnknownEndState({ workflow: input.workflow.name, step: input.step.id, endState: input.endState }));
  }
  const maybeRun = yield* store.runningStepRunOf(input.flow._id);
  const maybeReview = Option.filter(Option.fromUndefinedOr(input.workflow.review), (review) => review.step === input.step.id);
  const endState =
    Option.isSome(maybeReview) && Option.isSome(maybeRun) ? yield* store.decideReview(maybeRun.value._id, maybeReview.value, input.endState) : input.endState;
  // A limited line the flow has travelled as often as it may sends it out through the limit's giveUp instead.
  const travelled = Option.getOrElse(Option.fromUndefinedOr(input.flow.travelled), () => []);
  const maybeRoute = lineOutOfStep({ graph: input.workflow.graph, step: input.step.id, endState, travelled });
  if (Option.isNone(maybeRoute)) {
    return yield* Effect.fail(
      new InvalidGraph({
        workflow: input.workflow.name,
        problems: [`no line leaves end state ${input.endState} of step ${input.step.id}, or its limit's giveUp`],
      }),
    );
  }
  const route = maybeRoute.value;
  const maybeLimit = Option.flatMap(route.limitReached, (line) => Option.fromUndefinedOr(line.limit));
  if (Option.isSome(maybeLimit)) {
    yield* store.insertTaskNote({
      task: input.flow.task,
      note: `${input.step.id} ended "${input.endState}" after the line out of it was travelled ${maybeLimit.value.times} times, its limit, so it left through "${route.endState}"`,
    });
  }
  if (Option.isSome(maybeRun)) {
    yield* store.finishStepRun({
      run: maybeRun.value._id,
      status: "ended",
      maybeEndState: Option.some(route.endState),
      maybeError: Option.none(),
      maybeMeasurements: input.maybeMeasurements,
      maybeNote: input.maybeNote,
      maybeOutside: Option.none(),
    });
  }
  if (Option.isSome(Option.fromUndefinedOr(input.step.workflow))) yield* store.clearSubWorkflowTasks(input.flow._id);
  const withdrawn = yield* endedIfWithdrawn({ workflow: input.workflow, flow: input.flow._id, task: input.flow.task });
  if (Option.isSome(maybeRun)) {
    const run = maybeRun.value;
    yield* emitTelemetry(input.workflow, {
      kind: "execution",
      workflow: input.workflow.name,
      stepId: input.step.id,
      stepKind: input.step.kind,
      outcome: withdrawn ? "withdrawn" : "completed",
      timestamp: store.now,
      durationMs: Math.max(0, store.now - run.startedAt),
      call: run.call,
      ...(withdrawn ? {} : { endState: route.endState }),
      ...optionalField("worker", Option.fromUndefinedOr(run.worker)),
      ...optionalField("model", stepModelOf(Option.fromUndefinedOr(run.modelChoice), input.maybeMeasurements)),
    });
  }
  if (withdrawn) return;
  const moved = yield* store.moveFlow({
    flow: input.flow._id,
    place: placeAtEndOf(route.line),
    enteredAt: store.now,
    ...AT_ONCE,
    maybeTravelled: Option.some(route.travelled),
  });
  yield* afterArriving({ workflow: input.workflow, flow: moved });
};

/** A task's fields, which every workflow's task schema encodes to an object. */
const fieldsOf = function* (input: { readonly task: TaskRow; readonly fields: unknown }): Run<Fields> {
  if (!Predicate.isObject(input.fields)) return yield* Effect.fail(new InvalidTaskFields({ task: input.task._id, problem: "they are no object" }));
  return input.fields;
};

/** Convex compares only values it can hold, which everything read from it or sent to it is. */
const isConvexObject = (fields: Fields): fields is Record<string, Value> =>
  Object.values(fields).every((value) => ["string", "number", "bigint", "boolean", "object"].includes(typeof value));

/** Whether a field holds another value than before, or is there in only one of the two. */
const differs = (field: string, before: Fields, after: Fields): boolean => {
  const alone = (fields: Fields): Fields => optionalField(field, Option.fromUndefinedOr(fields[field]));
  const [old, changed] = [alone(before), alone(after)];
  return !isConvexObject(old) || !isConvexObject(changed) || compareValues(old, changed) !== 0;
};

/**
 * Writes a task's fields and files, then starts a flow from every change event watching a field that changed. A change
 * event already waiting on its first line for this task is not started twice: that flow will see the latest fields. A
 * change event that resumes an end state moves the task's flows waiting there onto its line instead, and starts none
 * when no flow waits there.
 */
const changeTask = function* (input: {
  readonly workflow: WorkflowRow;
  readonly task: TaskRow;
  readonly fields: unknown;
  readonly files: ReadonlyArray<TaskFile>;
}): Run<void> {
  const store = yield* WorkflowStore;
  const before = yield* fieldsOf({ task: input.task, fields: input.task.fields });
  const after = yield* fieldsOf(input);
  const changed = new Set([...new Set([...Object.keys(before), ...Object.keys(after)])].filter((field) => differs(field, before, after)));
  yield* store.setTaskData({ task: input.task._id, fields: input.fields, files: input.files });
  // A withdrawn task keeps what is written to it, but no change starts work on it again.
  if (Option.isSome(Option.fromUndefinedOr(input.task.withdrawn))) return;
  const task: TaskRow = { ...input.task, fields: input.fields, files: [...input.files] };
  for (const event of input.workflow.graph.events) {
    if (event.kind !== "change" || !changed.has(event.field)) continue;
    const maybeResumes = Option.fromUndefinedOr(event.resumes);
    if (Option.isSome(maybeResumes)) {
      const waiting = (yield* store.flowsOfTask(task._id)).filter((flow) => flow.place === `end:${maybeResumes.value}`);
      if (waiting.length === 0) continue;
      const line = yield* lineOutOf({ workflow: input.workflow, start: { event: event.id } });
      const maybeEntry = findEntryStep(input.workflow.graph, event.id);
      yield* store.markTaskResumed(task._id);
      for (const flow of waiting) {
        const waitMs = Math.max(0, store.now - flow.enteredAt);
        // A resumed flow starts its limited lines' counts over: what it waited for has changed.
        const moved = yield* store.moveFlow({ flow: flow._id, place: placeAtEndOf(line), enteredAt: store.now, ...AT_ONCE, maybeTravelled: Option.some([]) });
        yield* afterArriving({ workflow: input.workflow, flow: moved });
        yield* emitTelemetry(input.workflow, {
          kind: "wait",
          workflow: input.workflow.name,
          stepId: Option.match(maybeEntry, { onNone: () => maybeResumes.value, onSome: ({ id }) => id }),
          ...optionalField(
            "stepKind",
            Option.map(maybeEntry, ({ kind }) => kind),
          ),
          waitKind: "input",
          outcome: "resumed",
          timestamp: store.now,
          waitMs,
          inputEvent: event.id,
        });
      }
      continue;
    }
    const flows = yield* store.flowsOfTaskStartedBy({ task: task._id, startedBy: event.id });
    if (flows.some((flow) => flow.place.startsWith("line:"))) continue;
    yield* startFlow({ workflow: input.workflow, task, event: event.id });
  }
};

/** Whether the organization holds the workflow. Registrations made before pause was supported say nothing, and run. */
const isPaused = (workflow: WorkflowRow): boolean => Option.contains(Option.fromUndefinedOr(workflow.paused), true);

/** The optional workforce hook that admits runnable bound steps into the first-party worker pool. */
const admitPoolWorkHookOf = (workflow: WorkflowRow): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(workflow.hooks), (hooks) => Option.fromUndefinedOr(hooks.admitPoolWork));

/** Schedules host pool admission right after this transaction commits when the workflow is active and bound to a pool. */
const schedulePoolAdmission = function* (workflow: WorkflowRow): Run<void> {
  if (isPaused(workflow)) return;
  const maybeHook = admitPoolWorkHookOf(workflow);
  if (Option.isNone(maybeHook)) return;
  const store = yield* WorkflowStore;
  yield* store.scheduleHook({ hook: maybeHook.value, args: { workflow: workflow.name } });
};

/** Moves every task waiting in front of a sub-workflow step into it, creating its sub-workflow tasks. */
export const advance = function* (workflowName: string): Run<void> {
  const workflow = yield* workflowNamed(workflowName);
  if (isPaused(workflow)) return;
  for (const step of workflow.graph.steps) {
    const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
    if (Option.isNone(maybeSubWorkflow)) continue;
    while (true) {
      const maybeHead = yield* headInFrontOf({ workflow, step: step.id, drainOnly: false, maybeLoadAdmission: Option.none() });
      if (Option.isNone(maybeHead)) break;
      yield* enterSubWorkflowStep({ workflow, step, subWorkflow: maybeSubWorkflow.value, flow: maybeHead.value });
    }
  }
  yield* schedulePoolAdmission(workflow);
};

const enterSubWorkflowStep = function* (input: {
  readonly workflow: WorkflowRow;
  readonly step: GraphStep;
  readonly subWorkflow: SubWorkflow;
  readonly flow: FlowRow;
}): Run<void> {
  const store = yield* WorkflowStore;
  const { workflow, step, subWorkflow } = input;
  const { run, maybeRetrySince } = yield* store.insertStepRun({
    flow: input.flow,
    step: step.id,
    version: workflow.version,
    budget: "none",
    maybeWorker: Option.none(),
    maybeLeaseMs: Option.none(),
    maybeModelChoice: Option.none(),
  });
  const flow = yield* store.moveFlow({ flow: input.flow._id, place: stepPlace(step.id), enteredAt: store.now, ...AT_ONCE });
  yield* emitTelemetry(
    workflow,
    waitEventForStart({
      workflow: workflow.name,
      step,
      enteredAt: input.flow.enteredAt,
      startedAt: run.startedAt,
      maybeRetrySince,
      maybeWorker: Option.none(),
      maybeModel: Option.none(),
    }),
  );
  const task = yield* taskWithId(flow.task);

  const maybeEntries = entriesOf({ subWorkflow, task });
  if (Option.isNone(maybeEntries)) {
    return yield* Effect.fail(
      new InvalidTaskFields({ task: task._id, problem: `field ${Option.getOrElse(Option.fromUndefinedOr(subWorkflow.each), () => "")} is not a list` }),
    );
  }
  if (maybeEntries.value.length === 0) return yield* leaveStep({ workflow, flow, step, endState: everySubWorkflowTaskEnded, ...UNREPORTED });
  yield* fanOut({ workflow, step, subWorkflow, flow, task, entries: maybeEntries.value, from: 0 });
};

/**
 * How many sub-workflow tasks one transaction starts: a parent listing every function of a game (2,779 on 2026-11-29)
 * would pass Convex's one-second limit writing them all in one.
 */
export const SUB_WORKFLOW_ENTRIES_PER_TRANSACTION = 25;

interface Entry {
  readonly fields: unknown;
  readonly files: ReadonlyArray<TaskFile>;
}

/** The entries a sub-workflow step starts tasks for: each item of its list field, or the task itself; none when that field is no list. Pure. */
const entriesOf = (input: { readonly subWorkflow: SubWorkflow; readonly task: TaskRow }): Option.Option<ReadonlyArray<Entry>> => {
  const fields: unknown = input.task.fields;
  return Option.match(Option.fromUndefinedOr(input.subWorkflow.each), {
    onNone: () => Option.some([{ fields, files: input.task.files }]),
    onSome: (each) =>
      Predicate.hasProperty(fields, each) && Array.isArray(fields[each])
        ? Option.some(fields[each].map((entry: unknown) => ({ fields: entry, files: [] })))
        : Option.none(),
  });
};

/**
 * Records and starts the sub-workflow tasks of entries `from` to `from + SUB_WORKFLOW_ENTRIES_PER_TRANSACTION`, each
 * batch scheduling the workforce's hook for exactly its own entries, so an entry's record exists before its task is
 * reported, and the next batch as a mutation of its own. An entry already recorded is skipped, so a batch run twice
 * starts nothing twice.
 */
const fanOut = function* (input: {
  readonly workflow: WorkflowRow;
  readonly step: GraphStep;
  readonly subWorkflow: SubWorkflow;
  readonly flow: FlowRow;
  readonly task: TaskRow;
  readonly entries: ReadonlyArray<Entry>;
  readonly from: number;
}): Run<void> {
  const store = yield* WorkflowStore;
  const hooks = yield* workforceHooksOf(input.workflow);
  const until = Math.min(input.entries.length, input.from + SUB_WORKFLOW_ENTRIES_PER_TRANSACTION);
  const recorded = yield* store.recordedEntries({ flow: input.flow._id, from: input.from, until });
  const batch: Array<{ entryIndex: number; fields: unknown; files: Array<TaskFile> }> = [];
  for (const [offset, entry] of input.entries.slice(input.from, until).entries()) {
    const entryIndex = input.from + offset;
    if (recorded.has(entryIndex)) continue;
    yield* store.insertSubWorkflowTask({ flow: input.flow._id, entryIndex, workflow: input.subWorkflow.name });
    batch.push({ entryIndex, fields: entry.fields, files: [...entry.files] });
  }
  if (batch.length > 0) {
    yield* store.scheduleHook({
      hook: hooks.startSubWorkflowTasks,
      args: {
        parent: { workflow: input.workflow.name, step: input.step.id, task: input.task._id, flow: input.flow._id },
        workflow: input.subWorkflow.name,
        entries: batch,
      },
    });
  }
  if (until < input.entries.length) yield* store.scheduleSubWorkflowEntries({ flow: input.flow._id, from: until });
};

/** The next batch of a sub-workflow step's entries (`fanOut`), unless the flow has left the step since. */
export const continueSubWorkflowEntries = function* (input: { readonly flow: Id<"flows">; readonly from: number }): Run<void> {
  const store = yield* WorkflowStore;
  const maybeFlow = yield* store.getFlow(input.flow);
  if (Option.isNone(maybeFlow)) return;
  const flow = maybeFlow.value;
  const maybeStep = stepOfPlace(flow.place);
  if (Option.isNone(maybeStep)) return;
  const workflow = yield* workflowNamed(flow.workflow);
  const step = yield* stepNamed({ workflow, step: maybeStep.value });
  const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
  if (Option.isNone(maybeSubWorkflow)) return;
  const subWorkflow = maybeSubWorkflow.value;
  const task = yield* taskWithId(flow.task);
  const maybeEntries = entriesOf({ subWorkflow, task });
  if (Option.isNone(maybeEntries)) return;
  yield* fanOut({ workflow, step, subWorkflow, flow, task, entries: maybeEntries.value, from: input.from });
};

/** What one sweep of a workflow's sub-workflow steps sent again. */
export interface SubWorkflowSweep {
  /** Entries whose workforce hook was scheduled but never made their task, scheduled again. */
  readonly restarted: number;
  /** Flows whose next batch of entries was never recorded, their fan-out continued from the first missing entry. */
  readonly continued: number;
}

/**
 * THE SWEEPER of sub-workflow steps. A scheduled mutation over its time limit is not retried, so a workforce hook that
 * timed out never makes its entries' tasks, and a lost next batch never records the entries after it: the parent waits
 * in the step for ever (354 of 2,779 children lost on a bench under load, 2026-11-30). For every flow that has waited in
 * a sub-workflow step at least `olderThanMs`, this schedules the hook again for each recorded entry with no task that
 * old, and continues the fan-out where no entry was recorded for that long. Nothing is made twice: the workforce makes
 * an entry's task only while its record still has none, in the same transaction that records it, so a hook scheduled
 * again while the first is still queued makes nothing the second time. At most `upTo` entries per sweep.
 */
export const sweepSubWorkflowSteps = function* (input: {
  readonly workflow: string;
  readonly olderThanMs: number;
  readonly upTo: number;
}): Run<SubWorkflowSweep> {
  const store = yield* WorkflowStore;
  const workflow = yield* workflowNamed(input.workflow);
  const before = store.now - input.olderThanMs;
  let restarted = 0;
  let continued = 0;
  for (const step of workflow.graph.steps) {
    const maybeSubWorkflow = Option.fromUndefinedOr(step.workflow);
    if (Option.isNone(maybeSubWorkflow)) continue;
    const subWorkflow = maybeSubWorkflow.value;
    for (const flow of yield* store.flowsAt({ workflow: workflow.name, place: stepPlace(step.id) })) {
      if (restarted >= input.upTo) return { restarted, continued };
      if (flow.enteredAt > before) continue;
      const task = yield* taskWithId(flow.task);
      const maybeEntries = entriesOf({ subWorkflow, task });
      if (Option.isNone(maybeEntries)) continue;
      const entries = maybeEntries.value;
      const rows = yield* store.subWorkflowTasksOf(flow._id);
      const stuck = rows.filter((row) => Option.isNone(Option.fromUndefinedOr(row.task)) && row._creationTime <= before).slice(0, input.upTo - restarted);
      const hooks = yield* workforceHooksOf(workflow);
      for (let from = 0; from < stuck.length; from += SUB_WORKFLOW_ENTRIES_PER_TRANSACTION) {
        const batch = stuck
          .slice(from, from + SUB_WORKFLOW_ENTRIES_PER_TRANSACTION)
          .flatMap(({ entryIndex }) =>
            Option.toArray(Option.map(Arr.get(entries, entryIndex), ({ fields, files }) => ({ entryIndex, fields, files: [...files] }))),
          );
        if (batch.length === 0) continue;
        yield* store.scheduleHook({
          hook: hooks.startSubWorkflowTasks,
          args: { parent: { workflow: workflow.name, step: step.id, task: task._id, flow: flow._id }, workflow: subWorkflow.name, entries: batch },
        });
        restarted += batch.length;
      }
      // The fan-out records entries in order, a batch at a time, so the entries after the last recorded one wait on a
      // batch that is either queued (a record made within the window) or lost.
      const recorded = new Set(rows.map((row) => row.entryIndex));
      const firstMissing = entries.findIndex((_, entryIndex) => !recorded.has(entryIndex));
      const newest = rows.reduce((latest, row) => Math.max(latest, row._creationTime), flow.enteredAt);
      if (firstMissing !== -1 && newest <= before) {
        yield* store.scheduleSubWorkflowEntries({ flow: flow._id, from: firstMissing });
        continued += 1;
      }
    }
  }
  return { restarted, continued };
};

// Check only places whose contract would change. An indexed firstAt also sees delayed retries.
// A worker may fail back to its input queue, or finish through any previously declared outcome.
const checkReplacement = function* (previous: WorkflowGraph, graph: WorkflowGraph): Run<void> {
  const store = yield* WorkflowStore;
  const workflow = graph.name;
  for (const event of previous.events) {
    if (graph.events.some((next) => next.id === event.id && createsTasks(next) === createsTasks(event))) continue;
    for (const step of previous.steps) {
      for (const place of [stepPlace(step.id), ...inputPlacesOf(previous, step.id)]) {
        if (yield* store.isWaitingStartedBy({ workflow, place, startedBy: event.id })) {
          return yield* Effect.fail(new InvalidGraph({ workflow, problems: [`event ${event.id} still owns work at ${place}`] }));
        }
      }
    }
  }
  for (const step of previous.steps) {
    const maybeNext = Arr.findFirst(graph.steps, (candidate) => candidate.id === step.id);
    const inputs = new Set(inputPlacesOf(graph, step.id));
    const oldInputs = inputPlacesOf(previous, step.id);
    const removed = oldInputs.filter((place) => !inputs.has(place));
    for (const place of removed) {
      if (Option.isSome(yield* store.firstAt({ workflow, place }))) {
        return yield* Effect.fail(new InvalidGraph({ workflow, problems: [`step ${step.id} still has queued work at ${place}`] }));
      }
    }
    const subWorkflowOf = (one: GraphStep) => JSON.stringify(Option.fromUndefinedOr(one.workflow));
    const incompatible = !Option.exists(
      maybeNext,
      (next) => next.kind === step.kind && step.endStates.every((outcome) => next.endStates.includes(outcome)) && subWorkflowOf(next) === subWorkflowOf(step),
    );
    const place = stepPlace(step.id);
    if (incompatible && Option.isSome(yield* store.firstAt({ workflow, place }))) {
      return yield* Effect.fail(new InvalidGraph({ workflow, problems: [`step ${step.id} still has running work`] }));
    }
    // A task moved to a step by hand waits for that step whatever its lines are, so only the step's removal strands it.
    const manual = manualPlaceOf(step.id);
    if (Option.isNone(maybeNext) && Option.isSome(yield* store.firstAt({ workflow, place: manual }))) {
      return yield* Effect.fail(new InvalidGraph({ workflow, problems: [`step ${step.id} still has queued work at ${manual}`] }));
    }
    // A retained run can retry into the same step's sole new queue. Never guess between multiple queues.
    if (inputs.size !== 1 && (removed.length > 0 || inputs.size !== oldInputs.length)) {
      for (const flow of yield* store.flowsAt({ workflow, place })) {
        const maybeRetry = Option.orElse(
          Option.map(yield* store.runningStepRunOf(flow._id), (run) => run.takenFrom.place),
          () => Option.map(Option.fromUndefinedOr(flow.resumeFrom), (resumeFrom) => resumeFrom.place),
        );
        // A step's manual-entry queue is no line, so it is there whatever lines the new graph has.
        if (Option.isSome(maybeRetry) && !inputs.has(maybeRetry.value) && maybeRetry.value !== manualPlaceOf(step.id)) {
          return yield* Effect.fail(new InvalidGraph({ workflow, problems: [`step ${step.id} can still retry at ${maybeRetry.value}`] }));
        }
      }
    }
  }
};

export const register = function* (input: {
  readonly maybeReview: Option.Option<ReviewSettings>;
  readonly graph: WorkflowGraph;
  /** Whether the organization holds the workflow; none leaves it as it was. */
  readonly maybePaused: Option.Option<boolean>;
  readonly maybeHooks: Option.Option<WorkforceHooks>;
  readonly maybePackage: Option.Option<WorkflowPackage>;
}): Run<void> {
  const store = yield* WorkflowStore;
  const { graph, maybeReview, maybePaused, maybeHooks, maybePackage } = input;
  const problems = [...problemsOf(graph)];
  if (Option.isSome(maybeReview)) {
    const { step, ...roles } = maybeReview.value;
    const outcomes = new Set(Object.values(roles));
    if (
      !graph.steps.some(
        (target) =>
          target.id === step &&
          target.kind !== "workflow" &&
          outcomes.size === 4 &&
          target.endStates.length === 4 &&
          target.endStates.every((outcome) => outcomes.has(outcome)),
      )
    ) {
      problems.push(`review step ${step} must have exactly the four configured outcomes`);
    }
  }
  if (problems.length > 0) return yield* Effect.fail(new InvalidGraph({ workflow: graph.name, problems }));
  const maybeExisting = yield* store.getWorkflow(graph.name);
  if (Option.isNone(maybeExisting)) {
    const workflow = yield* store.insertWorkflow({ graph, maybeReview, maybeHooks, maybePackage });
    if (Option.isSome(maybePaused)) yield* store.setPaused({ workflow, paused: maybePaused.value });
    yield* store.startTimers({ workflow });
  } else {
    yield* checkReplacement(maybeExisting.value.graph, graph);
    const { workflow, replaced } = yield* store.replaceGraph({ workflow: maybeExisting.value, graph, maybeReview, maybeHooks, maybePackage, maybePaused });
    // A deploy registers every workflow again. Timers start again with a new registration, and where one stopped (a tick or
    // a retention pass that failed); a registration that changes nothing leaves running timers to run, writing no row.
    if (replaced || !(yield* store.areTimersRunning({ workflow }))) yield* store.startTimers({ workflow });
  }
  yield* advance(graph.name);
};

export const setBudgets = function* (input: { readonly workflow: string; readonly budgets: Budgets }): Run<void> {
  const store = yield* WorkflowStore;
  const workflow = yield* workflowNamed(input.workflow);
  yield* store.setBudgets({ workflow, budgets: input.budgets });
  yield* schedulePoolAdmission({ ...workflow, budgets: input.budgets });
};

export const setRunLimit = function* (input: { readonly workflow: string; readonly maybeLimit: Option.Option<number> }): Run<void> {
  const store = yield* WorkflowStore;
  const workflow = yield* workflowNamed(input.workflow);
  yield* store.setRunLimit({ workflow, maybeLimit: input.maybeLimit });
  yield* advance(input.workflow);
};

type NewTask = {
  readonly fields: unknown;
  readonly files: ReadonlyArray<TaskFile>;
  /** Set when a sub-workflow step of another workflow made this task. */
  readonly maybeParent: Option.Option<ParentRef>;
  /** Optional git repository and branch affinity declared on the task. */
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
};

const startTaskAtEvent = function* (input: NewTask & { readonly workflow: WorkflowRow; readonly event: string }): Run<Id<"tasks">> {
  const store = yield* WorkflowStore;
  const { maybeAffinityBranch } = input;
  if (Option.isSome(maybeAffinityBranch)) {
    const problems = affinityBranchProblems(maybeAffinityBranch.value);
    if (problems.length > 0) return yield* Effect.fail(new InvalidAffinityBranch({ workflow: input.workflow.name, problems }));
  }
  const task = yield* store.insertTask({
    workflow: input.workflow.name,
    fields: input.fields,
    files: input.files,
    maybeParent: input.maybeParent,
    maybeListedAs: Option.none(),
    maybeAffinityBranch,
  });
  yield* startFlow({ workflow: input.workflow, task, event: input.event });
  yield* advance(input.workflow.name);
  return task._id;
};

export const createTask = function* (
  input: NewTask & {
    readonly workflow: string;
    /** The event it arrives through; none is the workflow's task event. */
    readonly maybeEvent: Option.Option<string>;
  },
): Run<Id<"tasks">> {
  const { maybeEvent, fields, files, maybeParent, maybeAffinityBranch } = input;
  const workflow = yield* workflowNamed(input.workflow);
  const maybeFound = Arr.findFirst(workflow.graph.events, (candidate) =>
    Option.match(maybeEvent, { onNone: () => candidate.kind === "task", onSome: (id) => candidate.id === id && createsTasks(candidate) }),
  );
  if (Option.isNone(maybeFound) || maybeFound.value.kind === "list") {
    return yield* Effect.fail(new UnknownEvent({ workflow: input.workflow, event: Option.getOrElse(maybeEvent, () => "task") }));
  }
  return yield* startTaskAtEvent({
    fields,
    files,
    maybeParent,
    maybeAffinityBranch,
    workflow,
    event: maybeFound.value.id,
  });
};

export type ResourceEventDeliveryResult =
  { readonly status: "started"; readonly taskId: Id<"tasks"> } | { readonly status: "duplicate"; readonly taskId: Id<"tasks"> };

/**
 * Starts a task on a workflow's sourced `task` or `request` start event with atomic idempotent deduplication on
 * `(workflow, event, eventId)` inside the same Convex mutation.
 */
export const deliverResourceEvent = function* (input: {
  readonly workflow: string;
  readonly event: string;
  readonly eventId: string;
  readonly fields: unknown;
  readonly files: ReadonlyArray<TaskFile>;
  readonly maybeOccurredAt: Option.Option<number>;
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
}): Run<ResourceEventDeliveryResult> {
  const store = yield* WorkflowStore;
  if (input.eventId.trim().length === 0) {
    return yield* Effect.fail(new InvalidResourceEvent({ workflow: input.workflow, reason: "eventId must be a non-empty string" }));
  }
  if (Option.exists(input.maybeOccurredAt, (occurredAt) => !Number.isFinite(occurredAt))) {
    return yield* Effect.fail(new InvalidResourceEvent({ workflow: input.workflow, reason: "occurredAt must be a finite timestamp" }));
  }
  const workflow = yield* workflowNamed(input.workflow);
  const maybeFound = Arr.findFirst(
    workflow.graph.events,
    (candidate): candidate is Extract<GraphEvent, { readonly kind: "task" | "request" }> =>
      candidate.id === input.event && (candidate.kind === "task" || candidate.kind === "request"),
  );
  if (Option.isNone(maybeFound)) {
    return yield* Effect.fail(new UnknownEvent({ workflow: input.workflow, event: input.event }));
  }
  const event = maybeFound.value;
  if (Option.isNone(Option.fromUndefinedOr(event.source))) {
    return yield* Effect.fail(new InvalidResourceEvent({ workflow: input.workflow, reason: `event ${input.event} has no resource event source` }));
  }
  const maybeExisting = yield* store.findResourceEventDelivery({
    workflow: workflow.name,
    event: event.id,
    eventId: input.eventId,
  });
  if (Option.isSome(maybeExisting)) {
    return { status: "duplicate", taskId: maybeExisting.value.taskId };
  }
  const taskId = yield* startTaskAtEvent({
    workflow,
    event: event.id,
    fields: input.fields,
    files: input.files,
    maybeParent: Option.none(),
    maybeAffinityBranch: input.maybeAffinityBranch,
  });
  yield* store.recordResourceEventDelivery({
    workflow: workflow.name,
    event: event.id,
    eventId: input.eventId,
    taskId,
    maybeOccurredAt: input.maybeOccurredAt,
  });
  return { status: "started", taskId };
};

export const timerFired = function* (input: TimerTurn): Run<void> {
  const store = yield* WorkflowStore;
  // A tick of a workflow since removed, or of a registration since replaced, ends its line of ticks here. It reads the
  // copy of the registration's timers, never the row with its graph (`IWorkflowStore.findTimer`).
  const maybeTimer = yield* store.findTimer(input);
  if (Option.isNone(maybeTimer)) return;
  // The next tick and this turn in two mutations: a turn over its time limit was rolled back with the next tick in it,
  // and the timer never fired again (2026-11-29, every 15-minute timer of the live system after a backend restart).
  yield* store.rescheduleTimer(maybeTimer.value);
  yield* store.scheduleTimerTurn(maybeTimer.value);
};

/** A timer's tick or turn; one scheduled before generations were recorded names none, and is of no registration now. */
export interface TimerTurn {
  readonly workflow: string;
  readonly event: string;
  readonly maybeGeneration: Option.Option<number>;
}

interface Timer {
  readonly workflow: WorkflowRow;
  readonly event: Extract<GraphEvent, { kind: "timer" }>;
}
const isTimer = (event: GraphEvent): event is Timer["event"] => event.kind === "timer";

/** The workflow and timer event of a turn, unless the workflow was removed or its registration replaced since. */
const currentTimer = function* (input: TimerTurn): Run<Option.Option<Timer>> {
  const store = yield* WorkflowStore;
  const maybeWorkflow = Option.filter(yield* store.getWorkflow(input.workflow), (workflow) => Option.contains(input.maybeGeneration, workflow.timerGeneration));
  return Option.flatMap(maybeWorkflow, (workflow) =>
    Option.map(
      Arr.findFirst(workflow.graph.events.filter(isTimer), (event) => event.id === input.event),
      (event) => ({ workflow, event }),
    ),
  );
};

/**
 * Why a timer turn could make no progress now: its workflow is paused, an earlier turn of the same timer still waits to
 * be taken (a turn's task is the same every time, so a second one waiting behind it would only repeat its work), or its
 * first step would have to wait for its workflow budget.
 */
const whyTimerTurnCannotProgress = function* (input: TurnGate): Run<Option.Option<string>> {
  const store = yield* WorkflowStore;
  if (input.paused) return Option.some("new work is stopped by the organization");
  if (Option.isNone(input.maybeEntry)) return Option.none();
  const entry = input.maybeEntry.value;
  const maybePlace = Option.fromUndefinedOr(entry.waitsAt);
  if (Option.isSome(maybePlace)) {
    if (yield* store.isWaitingStartedBy({ workflow: input.workflow, place: maybePlace.value, startedBy: input.event })) {
      return Option.some(`an earlier turn still waits to be taken by ${entry.step}`);
    }
  }
  const budget = entry.budget;
  if (budget === "none") return Option.none();
  const limit = input.budgets[budget];
  const running = limit === 0 ? 0 : yield* store.countRunning({ workflow: input.workflow, budget, upTo: limit });
  return running < limit ? Option.none() : Option.some(`${entry.step} uses ${running} of its ${budget} budget of ${limit}`);
};

/**
 * All that decides whether a timer's turn can progress (`whyTimerTurnCannotProgress`), none of it the graph: whether the
 * organization holds the workflow, its budgets, and where the turn enters it (`timerEntryOf`).
 */
interface TurnGate {
  readonly workflow: string;
  readonly event: string;
  readonly paused: boolean;
  readonly budgets: Budgets;
  readonly maybeEntry: Option.Option<TimerEntry>;
}

/** What a workflow's row says of whether a timer's turn can progress. */
const turnGateOfRow = ({ workflow, event }: Timer): TurnGate => ({
  workflow: workflow.name,
  event: event.id,
  paused: isPaused(workflow),
  budgets: workflow.budgets,
  maybeEntry: timerEntryOf(workflow.graph, event.id),
});

/** Starts a timer's turn task with the event's fields, and clears the event's skipped turns. */
const startTimerTask = function* ({ workflow, event }: Timer): Run<void> {
  const store = yield* WorkflowStore;
  yield* store.clearSkippedTimerTurns({ workflow: workflow.name, event: event.id });
  yield* startTaskAtEvent({ workflow, event: event.id, fields: event.fields, files: [], maybeParent: Option.none(), maybeAffinityBranch: Option.none() });
};

/**
 * A timer's turn (`timerFired`), unless its registration was replaced since. A RUN STARTS ONLY WHEN IT CAN MAKE PROGRESS:
 * a turn no step could take now, by the workflow's budgets, starts no task and is kept as skipped, with why. Otherwise
 * a workflow its workforce registered asks the workforce first (`timerTurnDue`), which starts the task through
 * `startTimerTurn` or refuses it through `refuseTimerTurn`; the workforce, which sees every workflow, refuses one whose
 * first step is a sub-workflow step while the newest turn there still has its first sub-workflow task to be taken. A
 * standalone timer can start when it declares no resources.
 */
export const timerTurn = function* (input: TimerTurn): Run<void> {
  const store = yield* WorkflowStore;
  // Whether the turn can progress is decided from the copies of the registration (`IWorkflowStore.findTimer`,
  // `readRegistrationSummary`), so a turn that can't reads no graph.
  const maybeCurrent = yield* store.findTimer(input);
  if (Option.isNone(maybeCurrent)) return;
  const maybeSummary = yield* store.getRegistrationSummary(input.workflow);
  if (Option.isNone(maybeSummary)) return;
  const { paused, budgets } = maybeSummary.value;
  const gate = { workflow: input.workflow, event: input.event, paused, budgets, maybeEntry: maybeCurrent.value.maybeEntry };
  const maybeBlocked = yield* whyTimerTurnCannotProgress(gate);
  if (Option.isSome(maybeBlocked)) return yield* store.recordSkippedTimerTurn({ workflow: input.workflow, event: input.event, reason: maybeBlocked.value });
  // A turn that can progress reads the row: its hooks, its resources, and the fields its task starts with.
  const maybeTimer = yield* currentTimer(input);
  if (Option.isNone(maybeTimer)) return;
  const timer = maybeTimer.value;
  const { workflow, event } = timer;
  const maybeDue = timerTurnDueOf(workflow);
  if (Option.isSome(maybeDue)) {
    return yield* store.scheduleHook({ hook: maybeDue.value, args: { workflow: workflow.name, event: event.id, generation: workflow.timerGeneration } });
  }
  if (Option.exists(Option.fromUndefinedOr(workflow.graph.resources), (resources) => Object.keys(resources).length > 0)) {
    return yield* store.recordSkippedTimerTurn({
      workflow: input.workflow,
      event: input.event,
      reason: "register the workflow with its organization to check its resource bindings",
    });
  }
  yield* startTimerTask(timer);
};

/** The workforce's hook that decides on this workflow's timer turns, when it registered one. */
const timerTurnDueOf = (workflow: WorkflowRow): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(workflow.hooks), (hooks) => Option.fromUndefinedOr(hooks.timerTurnDue));

/** The workforce admitted a timer's turn (`timerTurnDue`): its task starts, unless its registration was replaced since. */
export const startTimerTurn = function* (input: TimerTurn): Run<void> {
  const store = yield* WorkflowStore;
  const maybeTimer = yield* currentTimer(input);
  if (Option.isNone(maybeTimer) || Option.isNone(timerTurnDueOf(maybeTimer.value.workflow))) return;
  const timer = maybeTimer.value;
  // The budget may have filled between the turn scheduling the hook and the hook admitting it.
  const maybeBlocked = yield* whyTimerTurnCannotProgress(turnGateOfRow(timer));
  if (Option.isSome(maybeBlocked)) return yield* store.recordSkippedTimerTurn({ workflow: input.workflow, event: input.event, reason: maybeBlocked.value });
  yield* startTimerTask(timer);
};

/** The workforce refused a timer's turn (`timerTurnDue`): it starts no task, and is kept as skipped with `reason`. */
export const refuseTimerTurn = function* (input: TimerTurn & { readonly reason: string }): Run<void> {
  const store = yield* WorkflowStore;
  const maybeTimer = yield* currentTimer(input);
  if (Option.isSome(maybeTimer)) yield* store.recordSkippedTimerTurn({ workflow: input.workflow, event: input.event, reason: input.reason });
};

export const setTaskFields = function* (input: {
  readonly task: Id<"tasks">;
  readonly fields: unknown;
  readonly maybeFiles: Option.Option<ReadonlyArray<TaskFile>>;
}): Run<void> {
  const task = yield* taskWithId(input.task);
  const workflow = yield* workflowNamed(task.workflow);
  yield* changeTask({ workflow, task, fields: input.fields, files: Option.getOrElse(input.maybeFiles, () => task.files) });
  yield* advance(workflow.name);
};

/**
 * Sends a task back through one of its workflow's task or request events: the task's flow that ended at an end state
 * moves onto that event's line, with `fields` when given and `note` kept as why. A task still waiting on a line keeps its
 * place and gets the fields and the note. A task in a step now is refused, so no step's run is overtaken.
 */
export const requeue = function* (input: {
  readonly task: Id<"tasks">;
  readonly event: string;
  readonly maybeFields: Option.Option<unknown>;
  readonly note: string;
}): Run<void> {
  const store = yield* WorkflowStore;
  const task = yield* taskWithId(input.task);
  const maybeWithdrawn = Option.fromUndefinedOr(task.withdrawn);
  if (Option.isSome(maybeWithdrawn)) return yield* Effect.fail(new TaskWithdrawn({ task: task._id, endState: maybeWithdrawn.value.endState }));
  const workflow = yield* workflowNamed(task.workflow);
  if (!workflow.graph.events.some((candidate) => candidate.id === input.event && createsTasks(candidate)))
    return yield* Effect.fail(new UnknownEvent({ workflow: workflow.name, event: input.event }));
  const arrivals = (yield* store.flowsOfTask(task._id)).filter((flow) =>
    workflow.graph.events.some((candidate) => candidate.id === flow.startedBy && createsTasks(candidate)),
  );
  const maybeStep = Arr.findFirst(arrivals, (flow) => stepOfPlace(flow.place));
  if (Option.isSome(maybeStep)) return yield* Effect.fail(new TaskInProgress({ task: task._id, step: maybeStep.value }));
  yield* store.insertTaskNote({ task: task._id, note: input.note });
  if (Option.isSome(input.maybeFields)) yield* changeTask({ workflow, task, fields: input.maybeFields.value, files: task.files });
  yield* sendBack({ workflow, task: task._id, event: input.event, arrivals });
  yield* advance(workflow.name);
};

/**
 * Moves a task's arrival flows that ended at an end state onto `event`'s line, so the task is taken again from there;
 * one still waiting on a line keeps its place. The caller has checked that no flow of it is in a step.
 */
const sendBack = function* (input: {
  readonly workflow: WorkflowRow;
  readonly task: Id<"tasks">;
  readonly event: string;
  readonly arrivals: ReadonlyArray<FlowRow>;
}): Run<void> {
  const store = yield* WorkflowStore;
  const ended = (yield* store.flowsOfTask(input.task)).filter(
    (flow) => input.arrivals.some((arrival) => arrival._id === flow._id) && Option.isSome(endStateOfPlace(flow.place)),
  );
  if (ended.length === 0) return;
  const line = yield* lineOutOf({ workflow: input.workflow, start: { event: input.event } });
  yield* store.markTaskResumed(input.task);
  for (const flow of ended) {
    const moved = yield* store.moveFlow({ flow: flow._id, place: placeAtEndOf(line), enteredAt: store.now, ...AT_ONCE, maybeTravelled: Option.some([]) });
    yield* afterArriving({ workflow: input.workflow, flow: moved });
  }
};

/**
 * THE ESCAPE HATCH: moves tasks waiting in a queue to its front, in the order given, ahead of every task moved before,
 * with `note` kept on each as why. A task's flow waiting on a line, or at an end state a step consumes, moves; a retry
 * delay it was waiting out is dropped, since a person asked for it now. A task in a step or ended is named as not waiting,
 * and so is an id that is no task of this workflow.
 */
export const moveToFront = function* (input: {
  readonly workflow: string;
  readonly tasks: ReadonlyArray<{ readonly id: string; readonly maybeTask: Option.Option<Id<"tasks">> }>;
  readonly note: string;
}): Run<{ readonly moved: ReadonlyArray<string>; readonly notWaiting: ReadonlyArray<string> }> {
  const store = yield* WorkflowStore;
  const workflow = yield* workflowNamed(input.workflow);
  const queues = new Set([
    ...workflow.graph.lines.filter((line) => "step" in line.to && !("end" in line.from)).map((line) => `line:${line.id}`),
    ...workflow.graph.endStates.filter((end) => Option.isSome(lineFrom(workflow.graph, { end }))).map((end) => `end:${end}`),
    ...workflow.graph.steps.map((step) => manualPlaceOf(step.id)),
  ]);
  const waiting: Array<{ readonly id: string; readonly task: Id<"tasks">; readonly flows: ReadonlyArray<FlowRow> }> = [];
  const notWaiting: Array<string> = [];
  for (const entry of input.tasks) {
    const maybeTask = Option.isNone(entry.maybeTask) ? Option.none() : yield* store.getTask(entry.maybeTask.value);
    if (Option.isNone(maybeTask) || maybeTask.value.workflow !== workflow.name) {
      notWaiting.push(entry.id);
      continue;
    }
    const task = maybeTask.value._id;
    const flows = (yield* store.flowsOfTask(task)).filter((flow) => queues.has(flow.place));
    if (flows.length === 0) notWaiting.push(entry.id);
    else waiting.push({ id: entry.id, task, flows });
  }
  // Ahead of the oldest flow now waiting at any of these places, the first named first.
  let front = Number.POSITIVE_INFINITY;
  for (const place of new Set(waiting.flatMap((entry) => entry.flows.map((flow) => flow.place)))) {
    const maybeFirst = yield* store.firstAt({ workflow: workflow.name, place });
    if (Option.isSome(maybeFirst)) front = Math.min(front, maybeFirst.value.enteredAt);
  }
  for (const [index, entry] of waiting.entries()) {
    for (const flow of entry.flows) yield* store.moveFlow({ flow: flow._id, place: flow.place, enteredAt: front - (waiting.length - index), ...AT_ONCE });
    yield* store.insertTaskNote({ task: entry.task, note: `moved to the front of its queue: ${input.note}` });
  }
  yield* advance(workflow.name);
  return { moved: waiting.map((entry) => entry.id), notWaiting };
};

/** What `moveTaskTo` did, as the operator who asked is told it. */
export type TaskMove =
  | { readonly status: "moved"; readonly step: string }
  | { readonly status: "running"; readonly step: string }
  | { readonly status: "notFound" }
  | { readonly status: "refused"; readonly reason: string };

/**
 * AN OPERATOR'S MOVE: sets the next step of a task of `workflow`, without an event. In one transaction it reads every flow
 * of the task, and a task in a step now (a run going, a run interrupted, or a sub-workflow step waiting on its tasks)
 * is answered `running` with that step and left exactly as it was. Otherwise the flow that brought it in goes to the
 * queue in front of `step`: its one line's, or its manual-entry queue when it has several (`moveDestinationOf`), at the
 * back, taken in queue order with every line into the step. It goes there as it would arrive anew: its counts of
 * limited lines start over, a retry delay it waited out and its failures in a row are dropped, and an end it had
 * reached is left. A manual-entry queue counts the task in progress but never holds it for the in-progress limit. Its
 * other flows, which change events started, stay where they are. A withdrawn task, a sub-workflow's task whose parent
 * was told it ended, and a task with no flow that brought it in are refused, each with why. A task of another workflow
 * is `notFound`, as a task that doesn't exist is. A task already waiting in front of `step` stays where it is.
 */
export const moveTaskTo = function* (input: {
  readonly workflow: string;
  readonly maybeTask: Option.Option<Id<"tasks">>;
  readonly step: string;
}): Run<TaskMove> {
  const store = yield* WorkflowStore;
  const workflow = yield* workflowNamed(input.workflow);
  if (!workflow.graph.steps.some((candidate) => candidate.id === input.step)) {
    return yield* Effect.fail(new UnknownStep({ workflow: workflow.name, step: input.step, steps: workflow.graph.steps.map(({ id }) => id) }));
  }
  const maybeTask = Option.isNone(input.maybeTask) ? Option.none() : yield* store.getTask(input.maybeTask.value);
  if (Option.isNone(maybeTask) || maybeTask.value.workflow !== workflow.name) return { status: "notFound" };
  const task = maybeTask.value;
  const flows = yield* store.flowsOfTask(task._id);
  const maybeRunning = Arr.findFirst(flows, (flow) => stepOfPlace(flow.place));
  if (Option.isSome(maybeRunning)) return { status: "running", step: maybeRunning.value };
  const maybeWithdrawn = Option.fromUndefinedOr(task.withdrawn);
  if (Option.isSome(maybeWithdrawn)) {
    return { status: "refused", reason: `it was withdrawn to ${maybeWithdrawn.value.endState}, and no step starts for a withdrawn task again` };
  }
  const maybeParent = Option.fromUndefinedOr(task.parent);
  const maybeEndedAs = Option.fromUndefinedOr(task.endedAs);
  if (Option.isSome(maybeParent) && Option.isSome(maybeEndedAs)) {
    const { workflow: parent, step } = maybeParent.value;
    return {
      status: "refused",
      reason: `it is a task of step ${step} of ${parent}, which was told it ended ${maybeEndedAs.value}, so no step waits for what it would do now`,
    };
  }
  const arrivals = flows.filter((flow) => workflow.graph.events.some((event) => event.id === flow.startedBy && createsTasks(event)));
  const maybeArrival = Option.filter(Arr.head(arrivals), () => arrivals.length === 1);
  if (Option.isNone(maybeArrival)) {
    return { status: "refused", reason: `it has ${arrivals.length} flows that brought it in, and a move takes the one it has` };
  }
  const arrival = maybeArrival.value;
  const destination = moveDestinationOf(workflow.graph, input.step);
  if ([...inputPlacesOf(workflow.graph, input.step), manualPlaceOf(input.step)].includes(arrival.place)) return { status: "moved", step: input.step };
  if (Option.isSome(maybeEndedAs)) yield* store.markTaskResumed(task._id);
  yield* store.insertTaskNote({ task: task._id, note: `moved by hand to step ${input.step}, from ${arrival.place}` });
  const moved = yield* store.moveFlow({ flow: arrival._id, place: destination, enteredAt: store.now, ...AT_ONCE, maybeTravelled: Option.some([]) });
  yield* afterArriving({ workflow, flow: moved });
  yield* advance(workflow.name);
  return { status: "moved", step: input.step };
};

/** Moves a flow to a withdrawn task's end state, which marks the task ended there when it is the task's arrival flow. */
const endWithdrawn = function* (input: { readonly workflow: WorkflowRow; readonly flow: Id<"flows">; readonly endState: string }): Run<void> {
  const store = yield* WorkflowStore;
  const moved = yield* store.moveFlow({ flow: input.flow, place: `end:${input.endState}`, enteredAt: store.now, ...AT_ONCE });
  yield* afterArriving({ workflow: input.workflow, flow: moved });
};

/**
 * When a run of a withdrawn task ends, however it ends (`leaveStep`, `fail`), its flow goes to the withdrawal's end
 * instead of anywhere the run would send it. Whether the task was withdrawn, so the caller stops there.
 */
const endedIfWithdrawn = function* (input: { readonly workflow: WorkflowRow; readonly flow: Id<"flows">; readonly task: Id<"tasks"> }): Run<boolean> {
  const maybeWithdrawn = Option.fromUndefinedOr((yield* taskWithId(input.task)).withdrawn);
  if (Option.isNone(maybeWithdrawn)) return false;
  yield* endWithdrawn({ workflow: input.workflow, flow: input.flow, endState: maybeWithdrawn.value.endState });
  return true;
};

/** An end state a withdrawn task can stay at: no line leaves it and no change event resumes it. Pure. */
const isFinalEnd = (graph: WorkflowGraph, endState: string): boolean =>
  graph.endStates.includes(endState) && Option.isNone(lineFrom(graph, { end: endState })) && !resumableEndsOf(graph).has(endState);

/** What `withdraw` did: ended the task now, recorded it for when its step's run ends, or found it withdrawn already. */
export type Withdrawal =
  | { readonly outcome: "withdrawn" }
  | { readonly outcome: "whenStepEnds"; readonly step: string }
  | { readonly outcome: "alreadyWithdrawn"; readonly at: number; readonly maybeStep: Option.Option<string> };

/**
 * Withdraws a task: no step starts for it again, and it ends at `endState`, one of its workflow's final end states, with
 * `note` kept as why. A task waiting in a queue or ended elsewhere goes there now. A task in a step whose run acts only
 * on the platform goes there when that run ends, whatever the run reports, so the step after it never starts. A task in a
 * step that acts on something outside the platform (`actsOutsidePlatform`), running or interrupted, or in a sub-workflow step, is refused until that step
 * ends, since its run can't be cut short half way. A withdrawn task is never sent back (`requeue`, `writeOther`, list
 * sync) and no change event starts work on it.
 */
export const withdraw = function* (input: { readonly task: Id<"tasks">; readonly endState: string; readonly note: string }): Run<Withdrawal> {
  const store = yield* WorkflowStore;
  const task = yield* taskWithId(input.task);
  const workflow = yield* workflowNamed(task.workflow);
  const flows = yield* store.flowsOfTask(task._id);
  // Each flow in a step, with the run that has it now: an interrupted flow waits in its step with no run yet.
  const inSteps: Array<{ readonly flow: FlowRow; readonly step: GraphStep; readonly maybeRun: Option.Option<StepRunRow> }> = [];
  for (const flow of flows) {
    const maybeStep = stepOfPlace(flow.place);
    if (Option.isNone(maybeStep)) continue;
    const step = yield* stepNamed({ workflow, step: maybeStep.value });
    inSteps.push({ flow, step, maybeRun: yield* store.runningStepRunOf(flow._id) });
  }
  // What waits for its step to end: a running run, and a sub-workflow step, which waits on its children.
  const running = inSteps.filter(({ step, maybeRun }) => Option.isSome(maybeRun) || step.kind === "workflow");
  const maybeRunning = Arr.head(running);
  // A task withdrawn before says so whatever end it is asked for, even one a later version of its workflow lacks.
  const maybeWithdrawn = Option.fromUndefinedOr(task.withdrawn);
  if (Option.isSome(maybeWithdrawn)) {
    return { outcome: "alreadyWithdrawn", at: maybeWithdrawn.value.at, maybeStep: Option.map(maybeRunning, (one) => one.step.id) };
  }
  if (!isFinalEnd(workflow.graph, input.endState)) return yield* Effect.fail(new EndStateNotFinal({ workflow: workflow.name, endState: input.endState }));
  // A step that acts outside the platform is refused whether its run is going or was interrupted part way.
  const maybeRefused = Arr.findFirst(inSteps, (one) => one.step.kind === "workflow" || actsOutsidePlatform(one.step));
  if (Option.isSome(maybeRefused)) return yield* Effect.fail(new TaskInProgress({ task: task._id, step: maybeRefused.value.step.id }));
  yield* store.markTaskWithdrawn({ task: task._id, endState: input.endState, note: input.note });
  yield* store.insertTaskNote({ task: task._id, note: `withdrawn: ${input.note}` });
  // Each running run's heartbeat tells its worker, which stops the step: its result would change nothing that follows.
  for (const run of Arr.getSomes(inSteps.map(({ maybeRun }) => maybeRun))) yield* store.markLeaseWithdrawn({ run: run._id, endState: input.endState });
  for (const flow of flows) {
    if (running.some((one) => one.flow._id === flow._id)) continue;
    const waitMs = Math.max(0, store.now - flow.enteredAt);
    const maybeWaitingLine = Arr.findFirst(workflow.graph.lines, (line) => "step" in line.to && placeAtStartOf(line) === flow.place);
    const maybeResumingEvent = Option.flatMap(endStateOfPlace(flow.place), (endState) =>
      Arr.findFirst(workflow.graph.events, (event) => event.kind === "change" && Option.contains(Option.fromUndefinedOr(event.resumes), endState)),
    );
    yield* endWithdrawn({ workflow, flow: flow._id, endState: input.endState });
    if (Option.isSome(maybeWaitingLine) && "step" in maybeWaitingLine.value.to) {
      const targetStepId = maybeWaitingLine.value.to.step;
      const maybeTargetStep = Arr.findFirst(workflow.graph.steps, (candidate) => candidate.id === targetStepId);
      yield* emitTelemetry(workflow, {
        kind: "wait",
        workflow: workflow.name,
        stepId: targetStepId,
        ...optionalField(
          "stepKind",
          Option.map(maybeTargetStep, ({ kind }) => kind),
        ),
        waitKind: Option.exists(maybeTargetStep, isHumanStep) ? "input" : "queue",
        outcome: "withdrawn",
        timestamp: store.now,
        waitMs,
      });
    } else if (Option.isSome(maybeResumingEvent)) {
      const resumingEvent = maybeResumingEvent.value;
      const maybeEntry = findEntryStep(workflow.graph, resumingEvent.id);
      const fallbackStepId = Option.getOrElse(endStateOfPlace(flow.place), () => resumingEvent.id);
      yield* emitTelemetry(workflow, {
        kind: "wait",
        workflow: workflow.name,
        stepId: Option.match(maybeEntry, { onNone: () => fallbackStepId, onSome: ({ id }) => id }),
        ...optionalField(
          "stepKind",
          Option.map(maybeEntry, ({ kind }) => kind),
        ),
        waitKind: "input",
        outcome: "withdrawn",
        timestamp: store.now,
        waitMs,
        inputEvent: resumingEvent.id,
      });
    }
  }
  if (Option.isSome(maybeRunning)) return { outcome: "whenStepEnds", step: maybeRunning.value.step.id };
  yield* schedulePoolAdmission(workflow);
  return { outcome: "withdrawn" };
};

export interface TakenStep {
  readonly maybeModelChoice: Option.Option<SelectedModel>;
  readonly maybeAffinityBranch: Option.Option<AffinityBranch>;
  readonly run: Id<"stepRuns">;
  readonly workflow: string;
  readonly step: string;
  /** The task with everything said about it so far, oldest first. */
  readonly task: { readonly id: Id<"tasks">; readonly fields: unknown; readonly files: Array<TaskFile>; readonly notes: Array<TaskNote> };
  /** For an inputs gate: the fingerprint its last settled turn recorded, none when none has. */
  readonly maybeLastFingerprint: Option.Option<string>;
}

/**
 * Gives a worker the task that has waited longest in front of any step it can run whose workflow budget has a unit
 * free. One transaction reads the queue head and the budget and moves the task, so no two workers take the same task.
 */
export const take = function* (input: {
  readonly worker: string;
  readonly steps: ReadonlyArray<OfferedStep>;
  readonly leaseMs: number;
}): Run<Option.Option<TakenStep>> {
  const store = yield* WorkflowStore;
  const maybeChoice = yield* nextTakeable({ steps: input.steps, claim: true });
  if (Option.isNone(maybeChoice)) return Option.none();
  const choice = maybeChoice.value;
  const { run, maybeRetrySince } = yield* store.insertStepRun({
    flow: choice.flow,
    step: choice.step.id,
    version: choice.workflow.version,
    budget: choice.budget,
    maybeWorker: Option.some(input.worker),
    maybeLeaseMs: Option.some(input.leaseMs),
    maybeModelChoice: choice.maybeModelChoice,
  });
  yield* store.moveFlow({ flow: choice.flow._id, place: stepPlace(choice.step.id), enteredAt: store.now, ...AT_ONCE });
  yield* store.scheduleLeaseCheck({ run: run._id, at: store.now + input.leaseMs });
  yield* emitTelemetry(
    choice.workflow,
    waitEventForStart({
      workflow: choice.workflow.name,
      step: choice.step,
      enteredAt: choice.flow.enteredAt,
      startedAt: run.startedAt,
      maybeRetrySince,
      maybeWorker: Option.some(input.worker),
      maybeModel: Option.map(Option.fromUndefinedOr(run.modelChoice), ({ model }) => model),
    }),
  );
  const task = yield* taskWithId(choice.flow.task);
  const fields: unknown = task.fields;
  const notes = yield* store.notesOfTask(task);
  const maybeSettledBy = Option.fromUndefinedOr(choice.step.inputsSettledBy);
  const maybeLastFingerprint = Option.isNone(maybeSettledBy)
    ? Option.none()
    : yield* store.lastFingerprintOf({ workflow: choice.workflow.name, step: choice.step.id, settledBy: maybeSettledBy.value });
  const maybeAffinityBranch = resolveAffinityBranch({
    maybeTaskAffinityBranch: Option.fromUndefinedOr(task.affinityBranch),
    maybeStepAffinityBranch: Option.fromUndefinedOr(choice.step.affinityBranch),
  });
  return Option.some({
    run: run._id,
    workflow: choice.workflow.name,
    maybeModelChoice: Option.fromUndefinedOr(run.modelChoice),
    maybeAffinityBranch,
    step: choice.step.id,
    task: { id: task._id, fields, files: [...task.files], notes: [...notes] },
    maybeLastFingerprint,
  });
};

/**
 * When the task `take` would give for these steps entered its queue, so a workforce running several workflow
 * components can take from whichever has waited longest. Read in the same transaction as the `take` that follows.
 */
export const oldestTakeable = function* (input: { readonly steps: ReadonlyArray<Omit<OfferedStep, "maybeModelChoice">> }): Run<Option.Option<number>> {
  const maybeChoice = yield* nextTakeable({ steps: input.steps.map((step) => ({ ...step, maybeModelChoice: Option.none() })), claim: false });
  return Option.map(maybeChoice, (choice) => choice.flow.enteredAt);
};

export interface OfferedStep {
  readonly workflow: string;
  readonly step: string;
  readonly drainOnly: boolean;
  readonly maybeModelChoice: Option.Option<SelectedModel>;
}

interface Takeable {
  readonly workflow: WorkflowRow;
  readonly step: GraphStep;
  readonly budget: keyof Budgets;
  readonly flow: FlowRow;
  readonly maybeModelChoice: Option.Option<SelectedModel>;
}

const nextTakeable = function* ({ steps, claim }: { steps: ReadonlyArray<OfferedStep>; claim: boolean }): Run<Option.Option<Takeable>> {
  const store = yield* WorkflowStore;
  let maybeChoice = Option.none<Takeable>();
  const budgetRoom = new Map<string, boolean>();
  const admissions = new Map<string, Option.Option<AdmissionCheck>>();
  for (const wanted of steps) {
    const workflow = yield* workflowNamed(wanted.workflow);
    if (isPaused(workflow)) continue;
    const step = yield* stepNamed({ workflow, step: wanted.step });
    // The organization probes queue heads before checking account capacity in the same transaction.
    if (claim && !acceptsModel({ graph: workflow.graph, step, maybeChoice: wanted.maybeModelChoice })) continue;
    const budget = budgetOfStepKind(step.kind);
    if (budget === "none") continue;
    const limit = workflow.budgets[budget];
    if (limit <= 0) continue;
    const budgetKey = `${workflow.name}\0${budget}`;
    const maybeRoom = Option.fromUndefinedOr(budgetRoom.get(budgetKey));
    let hasRoom: boolean;
    if (Option.isSome(maybeRoom)) {
      hasRoom = maybeRoom.value;
    } else {
      const running = yield* store.countRunning({ workflow: workflow.name, budget, upTo: limit });
      hasRoom = running < limit;
      budgetRoom.set(budgetKey, hasRoom);
    }
    if (!hasRoom) continue;
    const loadAdmission = function* (): Run<Option.Option<AdmissionCheck>> {
      const maybeCached = Option.fromUndefinedOr(admissions.get(workflow.name));
      if (Option.isSome(maybeCached)) return maybeCached.value;
      const maybeLoaded = yield* admissionCheckOf(workflow);
      admissions.set(workflow.name, maybeLoaded);
      return maybeLoaded;
    };
    const maybeHead = yield* headInFrontOf({ workflow, step: step.id, drainOnly: wanted.drainOnly, maybeLoadAdmission: Option.some(loadAdmission) });
    if (store.pendingRetryOrder) return Option.none();
    if (Option.isNone(maybeHead)) continue;
    const head = maybeHead.value;
    if (
      Option.isNone(maybeChoice) ||
      head.enteredAt < maybeChoice.value.flow.enteredAt ||
      (head.enteredAt === maybeChoice.value.flow.enteredAt && head._creationTime < maybeChoice.value.flow._creationTime)
    ) {
      maybeChoice = Option.some({ workflow, step, budget, flow: head, maybeModelChoice: wanted.maybeModelChoice });
    }
  }
  return maybeChoice;
};

export const releaseRetries = function* (workflow: string): Run<boolean> {
  const store = yield* WorkflowStore;
  return yield* store.releaseDueRetries({ workflow, upTo: MACHINE_BATCH });
};

/** A machine the launcher has reserved. One from before steps were assigned names none. */
export interface Reservation {
  readonly worker: string;
  readonly resource: string;
  readonly maybeStep: Option.Option<string>;
  readonly draining: boolean;
  readonly proposed: boolean;
}

/** A compute worker resource and the steps it can start machines for now; `maybeMost` is its own cap, over the budgets. */
export interface Capacity {
  readonly resource: string;
  readonly maybeMost: Option.Option<number>;
  readonly steps: ReadonlyArray<string>;
}

const listOf = (lists: ReadonlyMap<string, string[]>, key: string): string[] => Option.getOrElse(Option.fromUndefinedOr(lists.get(key)), () => []);

/**
 * Reserve capacity for machines in queue order without taking a lease before the worker boots.
 * The caller writes the corresponding launch rows in this same transaction. A later take still
 * has to pass the ordinary admission checks, including any budget change since launch.
 */
export const machineDemand = function* (input: {
  readonly workflow: string;
  readonly live: ReadonlyArray<Reservation>;
  /** Replay admission for this reservation immediately before provider dispatch. */
  readonly maybeConfirm: Option.Option<string>;
  readonly available: ReadonlyArray<Capacity>;
  readonly refreshOnly: boolean;
}): Run<{ start: string[]; drain: string[]; more: boolean }> {
  const store = yield* WorkflowStore;
  const workflow = yield* workflowNamed(input.workflow);
  const resources = computeResourcesOf(workflow.graph);
  if (!input.refreshOnly && input.available.length > 0 && (yield* store.releaseDueRetries({ workflow: workflow.name, upTo: MACHINE_BATCH }))) {
    return { start: [], drain: [], more: true };
  }
  const room = { ...workflow.budgets };
  const busy = new Set<string>();
  let incomplete = input.refreshOnly;
  if (!input.refreshOnly) {
    for (const budget of ["cpu", "agents"] as const) {
      const upTo = Math.max(1, room[budget]);
      const runs = yield* store.runningInBudget({ workflow: workflow.name, budget, upTo });
      room[budget] -= runs.length;
      if (runs.length === upTo) incomplete = true;
      for (const worker of Arr.getSomes(runs.map((run) => Option.fromUndefinedOr(run.worker)))) busy.add(worker);
    }
  }
  const maybeAdmits = input.refreshOnly ? Option.none<AdmitFlow>() : yield* admissionOf(workflow);
  const candidates: Array<{ step: string; resource: string; flow: FlowRow; budget: keyof Budgets }> = [];
  const slots = new Map(input.available.map(({ resource, maybeMost }) => [resource, Option.getOrElse(maybeMost, () => Infinity)]));
  // Count every reservation until cleanup, but match idle workers only to
  // admissible queue entries left after acquired runs.
  const idleRoom = { ...room };
  const idleSlots = new Map(slots);
  for (const { resource, steps } of resources) {
    const available = Option.match(
      Arr.findFirst(input.available, (one) => one.resource === resource),
      { onNone: (): ReadonlyArray<string> => [], onSome: (one) => one.steps },
    );
    for (const step of steps) {
      const budget = budgetOfStepKind((yield* stepNamed({ workflow, step })).kind);
      if (budget === "none") continue;
      for (const place of inputPlacesOf(workflow.graph, step)) {
        if (input.refreshOnly || isPaused(workflow) || !available.includes(step) || room[budget] <= 0) continue;
        const pending = input.live.filter((row) => Option.contains(row.maybeStep, step) && !row.draining && !busy.has(`compute:${row.worker}`)).length;
        const upTo = Option.isSome(maybeAdmits) ? pending + ADMISSION_DEPTH : Math.min(room[budget], pending + MACHINE_BATCH + 1);
        for (const flow of yield* store.headsOf({ workflow: workflow.name, place, upTo, retriesReleased: true }))
          candidates.push({ step, resource, flow, budget });
      }
      // A task interrupted in the step, or moved to it by hand, waits outside its lines and needs a machine as much.
      if (!input.refreshOnly && !isPaused(workflow) && available.includes(step) && room[budget] > 0) {
        const pending = input.live.filter((row) => Option.contains(row.maybeStep, step) && !row.draining && !busy.has(`compute:${row.worker}`)).length;
        const upTo = Option.isSome(maybeAdmits) ? pending + ADMISSION_DEPTH : Math.min(room[budget], pending + MACHINE_BATCH + 1);
        for (const flow of yield* store.boundHeadsOf({ workflow: workflow.name, step, upTo })) candidates.push({ step, resource, flow, budget });
      }
    }
  }
  candidates.sort((a, b) => a.flow.enteredAt - b.flow.enteredAt || a.flow._creationTime - b.flow._creationTime);
  const drain: string[] = [];
  const pending = new Map<string, string[]>();
  // Already dispatched machines have first claim on capacity. Replay the remaining
  // reservations in queue order, oldest reservation first within the same step.
  const proposals = new Map<string, string[]>();
  for (const row of input.live) {
    if (Option.isSome(input.maybeConfirm) && row.proposed && Option.isSome(row.maybeStep) && !row.draining) {
      proposals.set(row.maybeStep.value, [...listOf(proposals, row.maybeStep.value), row.worker]);
      continue;
    }
    slots.set(row.resource, countOf(slots, row.resource) - 1);
    const worker = `compute:${row.worker}`;
    if (busy.has(worker) || (incomplete && (yield* store.workerBusy({ workflow: workflow.name, worker })))) {
      idleSlots.set(row.resource, countOf(idleSlots, row.resource) - 1);
      continue;
    }
    const steps = resources.filter((one) => one.resource === row.resource).flatMap((one) => one.steps);
    const serves = Option.match(row.maybeStep, { onNone: () => steps, onSome: (step) => [step] });
    if (Option.isNone(row.maybeStep) || row.draining) drain.push(row.worker);
    else if (!input.refreshOnly) pending.set(row.maybeStep.value, [...listOf(pending, row.maybeStep.value), row.worker]);
    // A legacy machine has no step assignment. Reserve all budgets it could have used until cleanup.
    const kinds = new Set(workflow.graph.steps.filter((step) => serves.includes(step.id)).map((step) => budgetOfStepKind(step.kind)));
    for (const kind of kinds) if (kind !== "none") room[kind]--;
  }
  const start: string[] = [];
  // A partial refresh has no global queue view. The full admission pass after
  // the last page makes the surplus decision across all workers.
  const covered = new Set<FlowRow>();
  const maybeKeeping = warmKeepingOf(workflow.graph);
  const runnable = new Set(input.available.flatMap(({ steps }) => steps));
  const rowOf = new Map(input.live.map((row) => [row.worker, row]));
  const kindsOf = (row: Reservation): ReadonlyArray<keyof Budgets> =>
    Arr.dedupe(
      workflow.graph.steps
        .filter((one) => Option.contains(row.maybeStep, one.id))
        .map((one) => budgetOfStepKind(one.kind))
        .filter((kind): kind is keyof Budgets => kind !== "none"),
    );
  /** Idle machines of a warm workflow that stay for its next tasks instead of being drained as surplus. */
  let warm: Array<Reservation> = [];
  /** Drains a machine kept warm, for room another step's task needs or a limit lowered below what is live. */
  const drainWarm = (fits: (row: Reservation) => boolean): boolean => {
    const maybeRow = Arr.findFirst(warm, fits);
    if (Option.isNone(maybeRow)) return false;
    warm = warm.filter((row) => row !== maybeRow.value);
    drain.push(maybeRow.value.worker);
    return true;
  };
  for (const existing of [true, false]) {
    for (const { step, resource, flow, budget } of candidates) {
      if (covered.has(flow)) continue;
      const slot = countOf(slots, resource);
      const workers = listOf(pending, step);
      const idleSlot = countOf(idleSlots, resource);
      if (!existing && Option.isNone(input.maybeConfirm) && (room[budget] <= 0 || slot <= 0)) {
        // A machine kept warm never holds back another step's waiting task: it is drained, and the task's machine starts
        // once it is gone, since a reservation counts until cleanup.
        const frees = (row: Reservation) =>
          !Option.contains(row.maybeStep, step) && (room[budget] > 0 || kindsOf(row).includes(budget)) && (slot > 0 || row.resource === resource);
        if (warm.some(frees) && !(Option.isSome(maybeAdmits) && !(yield* maybeAdmits.value(flow, false))) && drainWarm(frees)) covered.add(flow);
        continue;
      }
      if (existing ? workers.length === 0 || idleRoom[budget] <= 0 || idleSlot <= 0 : room[budget] <= 0 || slot <= 0) continue;
      const proposed = listOf(proposals, step);
      if (!existing && Option.isSome(input.maybeConfirm) && proposed.length === 0) continue;
      if (Option.isSome(maybeAdmits) && !(yield* maybeAdmits.value(flow, true))) continue;
      covered.add(flow);
      if (existing) {
        workers.pop();
        idleRoom[budget]--;
        idleSlots.set(resource, idleSlot - 1);
      } else {
        if (Option.isSome(input.maybeConfirm)) {
          if (Option.contains(Option.fromUndefinedOr(proposed.shift()), input.maybeConfirm.value)) return { start: [step], drain: [], more: false };
        } else {
          if (start.length === MACHINE_BATCH) return { start, drain, more: true };
          start.push(step);
        }
        room[budget]--;
        slots.set(resource, slot - 1);
      }
    }
    if (existing) {
      for (const [step, workers] of pending) {
        // A warm workflow keeps a step's idle machines while the step could run a task now; `always` keeps one of them.
        const keeps = Option.isSome(maybeKeeping) && !isPaused(workflow) && runnable.has(step);
        const kept = !keeps ? [] : Option.exists(maybeKeeping, ({ kind }) => kind === "always") ? workers.slice(0, 1) : workers;
        drain.push(...workers.filter((worker) => !kept.includes(worker)));
        warm.push(...Arr.getSomes(kept.map((worker) => Option.fromUndefinedOr(rowOf.get(worker)))));
      }
      // A budget or machine limit lowered below what is live drains machines kept warm until it holds again.
      for (const budget of ["cpu", "agents"] as const) {
        for (let over = -room[budget]; over > 0 && drainWarm((row) => kindsOf(row).includes(budget)); over--);
      }
      for (const resource of new Set(input.live.map((row) => row.resource))) {
        for (let over = -countOf(slots, resource); over > 0 && drainWarm((row) => row.resource === resource); over--);
      }
    }
  }
  if (Option.exists(maybeKeeping, ({ kind }) => kind === "always") && !isPaused(workflow)) {
    // `always` keeps one machine of each step that declares one, started with no task waiting, from the room waiting tasks left.
    const leaving = new Set(drain);
    for (const { resource, steps } of resources) {
      for (const step of steps) {
        const budget = budgetOfStepKind((yield* stepNamed({ workflow, step })).kind);
        if (budget === "none" || !runnable.has(step)) continue;
        const kept = input.live.filter(
          (row) => Option.contains(row.maybeStep, step) && !row.draining && !leaving.has(row.worker) && !(Option.isSome(input.maybeConfirm) && row.proposed),
        );
        if (kept.length + start.filter((one) => one === step).length > 0) continue;
        const slot = countOf(slots, resource);
        if (room[budget] <= 0 || slot <= 0) continue;
        if (Option.isSome(input.maybeConfirm)) {
          if (Option.contains(Arr.head(listOf(proposals, step)), input.maybeConfirm.value)) return { start: [step], drain: [], more: false };
          continue;
        }
        if (start.length === MACHINE_BATCH) return { start, drain, more: true };
        start.push(step);
        room[budget]--;
        slots.set(resource, slot - 1);
      }
    }
  }
  return { start, drain, more: false };
};

const runningRun = function* (run: Id<"stepRuns">) {
  const store = yield* WorkflowStore;
  const maybeRun = yield* store.getStepRun(run);
  if (Option.isNone(maybeRun)) return yield* Effect.fail(new StepRunNotRunning({ run, status: "missing" }));
  if (maybeRun.value.status !== "running") return yield* Effect.fail(new StepRunNotRunning({ run, status: maybeRun.value.status }));
  return maybeRun.value;
};

/**
 * `workflow` is the one the worker checked the fields against; a run of another workflow is refused. Answers the end state
 * the run's task was withdrawn to while it ran, so the worker logs the run as withdrawn: what it reported is kept on the
 * task, but its flow goes to that end, not on.
 */
export const complete = function* (input: {
  readonly run: Id<"stepRuns">;
  readonly workflow: string;
  readonly endState: string;
  readonly maybeFields: Option.Option<unknown>;
  readonly maybeFiles: Option.Option<ReadonlyArray<TaskFile>>;
  readonly maybeMeasurements: Option.Option<StepMeasurements>;
  readonly maybeNote: Option.Option<string>;
  /** From a step that syncs a declared item list: every item on it, each as its task's encoded fields. */
  readonly maybeListed: Option.Option<ReadonlyArray<unknown>>;
  /** Writes to other tasks the workforce could not apply, each with why; kept on the run. */
  readonly skippedOthers: ReadonlyArray<SkippedOther>;
}): Run<Option.Option<string>> {
  const store = yield* WorkflowStore;
  const run = yield* runningRun(input.run);
  if (run.workflow !== input.workflow) {
    return yield* Effect.fail(
      new InvalidTaskFields({ task: run.task, problem: `checked against workflow ${input.workflow}, but the run is in ${run.workflow}` }),
    );
  }
  const workflow = yield* workflowNamed(run.workflow);
  const step = yield* stepNamed({ workflow, step: run.step });
  if (!step.endStates.includes(input.endState)) {
    return yield* Effect.fail(new UnknownEndState({ workflow: workflow.name, step: step.id, endState: input.endState }));
  }
  const maybeSyncs = Option.fromUndefinedOr(step.syncs);
  if (Option.isSome(maybeSyncs) !== Option.isSome(input.maybeListed)) {
    const problem = Option.isSome(maybeSyncs) ? `step ${step.id} syncs a list but reported none` : `step ${step.id} reported a list but syncs none`;
    return yield* Effect.fail(new InvalidTaskFields({ task: run.task, problem }));
  }
  const maybeSynced =
    Option.isSome(maybeSyncs) && Option.isSome(input.maybeListed)
      ? Option.some(yield* syncList({ workflow, event: maybeSyncs.value, step: step.id, task: run.task, listed: input.maybeListed.value }))
      : Option.none<string>();
  const task = yield* taskWithId(run.task);
  yield* changeTaskWhereGiven({ workflow, task, maybeFields: input.maybeFields, maybeFiles: input.maybeFiles });
  if (input.skippedOthers.length > 0) yield* store.recordSkippedOthers({ run: run._id, skipped: input.skippedOthers });
  const flow = yield* flowWithId(run.flow);
  yield* leaveStep({
    workflow,
    flow,
    step,
    endState: input.endState,
    maybeMeasurements: input.maybeMeasurements,
    maybeNote: Option.orElse(input.maybeNote, () => maybeSynced),
  });
  yield* advance(workflow.name);
  return Option.map(Option.fromUndefinedOr(task.withdrawn), ({ endState }) => endState);
};

/** Writes the fields and files a run reported, each only when it reported any (`changeTask`). */
const changeTaskWhereGiven = function* (input: {
  readonly workflow: WorkflowRow;
  readonly task: TaskRow;
  readonly maybeFields: Option.Option<unknown>;
  readonly maybeFiles: Option.Option<ReadonlyArray<TaskFile>>;
}): Run<void> {
  const { workflow, task, maybeFields, maybeFiles } = input;
  if (Option.isNone(maybeFields) && Option.isNone(maybeFiles)) return;
  yield* changeTask({ workflow, task, fields: Option.getOrElse(maybeFields, () => task.fields), files: Option.getOrElse(maybeFiles, () => task.files) });
};

/**
 * Another task's run writes to this task (`StepOutcome.others`), in the transaction that completes that run: the note,
 * with whose run wrote it as its `by`, then the fields and files, which start this task's change events as any change does. A task
 * in a step now is left alone, so no step's run is overtaken; the reason is returned for the writing run to record.
 */
export const writeOther = function* (input: {
  readonly task: Id<"tasks">;
  readonly maybeFields: Option.Option<unknown>;
  readonly maybeFiles: Option.Option<ReadonlyArray<TaskFile>>;
  readonly note: string;
  /** The run that wrote it: its workflow, step and task, kept on the note. */
  readonly by: NoteWriter;
  /** A task or request event of the task's workflow to send it back through once written, as `requeue` does. */
  readonly maybeRequeue: Option.Option<string>;
}): Run<Option.Option<string>> {
  const store = yield* WorkflowStore;
  const task = yield* taskWithId(input.task);
  const workflow = yield* workflowNamed(task.workflow);
  const maybeStep = Arr.findFirst(yield* store.flowsOfTask(task._id), (flow) => stepOfPlace(flow.place));
  if (Option.isSome(maybeStep)) return Option.some(`it was in step ${maybeStep.value} when the run ended`);
  const maybeEvent = input.maybeRequeue;
  if (Option.isSome(maybeEvent) && Option.isSome(Option.fromUndefinedOr(task.withdrawn))) return Option.some("it was withdrawn, so it is never sent back");
  if (Option.isSome(maybeEvent) && !workflow.graph.events.some((candidate) => candidate.id === maybeEvent.value && createsTasks(candidate))) {
    return Option.some(`${workflow.name} has no task or request event ${maybeEvent.value} to send it back through`);
  }
  const arrivals = (yield* store.flowsOfTask(task._id)).filter((flow) =>
    workflow.graph.events.some((candidate) => candidate.id === flow.startedBy && createsTasks(candidate)),
  );
  yield* store.insertTaskNoteBy({ task: task._id, note: input.note, by: input.by });
  yield* changeTaskWhereGiven({ workflow, task, maybeFields: input.maybeFields, maybeFiles: input.maybeFiles });
  if (Option.isSome(maybeEvent)) yield* sendBack({ workflow, task: task._id, event: maybeEvent.value, arrivals });
  yield* advance(workflow.name);
  return Option.none();
};

/**
 * How many list positions one transaction syncs: a list of every function of a game (2,779 on 2026-11-29) would pass
 * Convex's one-second limit making all its tasks, or reading every task's flows, in one.
 */
export const LIST_POSITIONS_PER_TRANSACTION = 50;

/**
 * Keeps a list event's tasks in step with the list a sync step read: an item with no task gets one, arriving on the
 * event's line; a task whose item left the list before it ended ends in the event's `leftAs`, with a note saying so.
 * An ended task whose item left the list and comes back is requeued onto the event's line, with a note: a list holds
 * what needs work, so an item back on it needs work again. A task that ended and stayed listed stays as it ended. A task in a step now is left to its step, and the next sync ends it if its item is still gone.
 * It works `LIST_POSITIONS_PER_TRANSACTION` positions at a time: the listed items, then the tasks already listed, the
 * rest in mutations of their own (`continueListSync`). An item already listed is never listed twice, so a batch run
 * twice changes nothing twice. Returns what changed, in words, for the sync step's run.
 */
const syncList = function* (input: {
  readonly workflow: WorkflowRow;
  readonly event: string;
  readonly step: string;
  readonly task: Id<"tasks">;
  readonly listed: ReadonlyArray<unknown>;
}): Run<string> {
  const event = yield* listEventOf(input);
  for (const fields of input.listed) {
    if (Option.isNone(listKeyOf(event, fields))) {
      return yield* Effect.fail(new InvalidTaskFields({ task: input.task, problem: ` listed an item of list ${event.id} has no string field ${event.key}` }));
    }
  }
  // Every batch is a mutation of its own: the sync step's completion, which does other work too, only starts them.
  const store = yield* WorkflowStore;
  yield* store.scheduleListSync({
    workflow: input.workflow.name,
    event: event.id,
    step: input.step,
    task: input.task,
    listed: input.listed,
    from: 0,
    maybeAfterKey: Option.none(),
  });
  return `${input.listed.length} listed, synced in batches of ${LIST_POSITIONS_PER_TRANSACTION}`;
};

type ListEvent = Extract<GraphEvent, { kind: "list" }>;
const isListEvent = (event: GraphEvent): event is ListEvent => event.kind === "list";

const listEventOf = function* (input: { readonly workflow: WorkflowRow; readonly event: string }): Run<ListEvent> {
  const maybeEvent = Arr.findFirst(input.workflow.graph.events.filter(isListEvent), (candidate) => candidate.id === input.event);
  if (Option.isNone(maybeEvent)) return yield* Effect.fail(new UnknownEvent({ workflow: input.workflow.name, event: input.event }));
  return maybeEvent.value;
};

/** The key a listed item's task is kept under: the string in the field its event names. */
const listKeyOf = (event: ListEvent, item: unknown): Option.Option<string> =>
  Predicate.hasProperty(item, event.key) ? Option.liftPredicate(item[event.key], Predicate.isString) : Option.none();

/** Where a list sync has got to: listed items from `from`, then, with `maybeAfterKey`, the tasks listed after that key. */
interface ListSyncPosition {
  readonly from: number;
  /** Set once every listed item has a task: the tasks already listed are gone through in key order, after this key. */
  readonly maybeAfterKey: Option.Option<string>;
}

/** The next positions of a list sync (`syncList`), scheduled by the batch before. */
export const continueListSync = function* (
  input: {
    readonly workflow: string;
    readonly event: string;
    readonly step: string;
    readonly task: Id<"tasks">;
    readonly listed: ReadonlyArray<unknown>;
  } & ListSyncPosition,
): Run<void> {
  const workflow = yield* workflowNamed(input.workflow);
  yield* syncListFrom({ ...input, workflow });
};

/**
 * One batch of a list sync: up to `LIST_POSITIONS_PER_TRANSACTION` listed items, each looked up by its key, then, once
 * every item has a task, as many of the tasks already listed, in key order. Every read is one by key or a page of the
 * index, so a batch costs the same however long the list. A batch lost (over its time limit, or a restart) is made up by
 * the next sync, which lists every item again.
 */
const syncListFrom = function* (
  input: {
    readonly workflow: WorkflowRow;
    readonly event: string;
    readonly step: string;
    readonly task: Id<"tasks">;
    readonly listed: ReadonlyArray<unknown>;
  } & ListSyncPosition,
): Run<string> {
  const store = yield* WorkflowStore;
  const event = yield* listEventOf(input);
  // `syncList` refused a list with an item that has no key before it scheduled this.
  const listed = new Map<string, unknown>();
  for (const fields of input.listed) for (const key of Option.toArray(listKeyOf(event, fields))) listed.set(key, fields);
  const next = (position: ListSyncPosition) =>
    store.scheduleListSync({ workflow: input.workflow.name, event: event.id, step: input.step, task: input.task, listed: input.listed, ...position });

  if (Option.isNone(input.maybeAfterKey)) {
    const items = [...listed];
    const until = Math.min(items.length, input.from + LIST_POSITIONS_PER_TRANSACTION);
    let made = 0;
    for (const [key, fields] of items.slice(input.from, until)) {
      if (Option.isSome(yield* store.listedTaskOf({ workflow: input.workflow.name, event: event.id, key }))) continue;
      const task = yield* store.insertTask({
        workflow: input.workflow.name,
        fields,
        files: [],
        maybeParent: Option.none(),
        maybeListedAs: Option.some({ event: event.id, key }),
        maybeAffinityBranch: Option.none(),
      });
      yield* startFlow({ workflow: input.workflow, task, event: event.id });
      made += 1;
    }
    if (made > 0) yield* schedulePoolAdmission(input.workflow);
    // The empty key comes before every other, so the tasks already listed are gone through from the first.
    yield* next(until < items.length ? { from: until, maybeAfterKey: Option.none() } : { from: items.length, maybeAfterKey: Option.some("") });
    return `${listed.size} listed: ${made} new in its first batch; the rest sync in batches of ${LIST_POSITIONS_PER_TRANSACTION}`;
  }

  const page = yield* store.listedTasksAfter({
    workflow: input.workflow.name,
    event: event.id,
    afterKey: input.maybeAfterKey.value,
    limit: LIST_POSITIONS_PER_TRANSACTION,
  });
  const listedTasks = page.flatMap((task) => Option.toArray(Option.map(Option.fromUndefinedOr(task.listedAs), (listedAs) => ({ task, listedAs }))));
  for (const { task, listedAs } of listedTasks) {
    const { key } = listedAs;
    const maybeEndedAs = Option.fromUndefinedOr(task.endedAs);
    const arrivals = (yield* store.flowsOfTask(task._id)).filter((flow) => flow.startedBy === event.id);
    const leftWhileEnded = Option.contains(Option.fromUndefinedOr(listedAs.leftWhileEnded), true);
    if (listed.has(key)) {
      if (Option.isNone(maybeEndedAs) || (maybeEndedAs.value !== event.leftAs && !leftWhileEnded)) continue;
      if (Option.isSome(Option.fromUndefinedOr(task.withdrawn))) continue;
      // Back on a list of work to do: it needs work again (a function that regressed), however it ended.
      if (leftWhileEnded) yield* store.setLeftWhileEnded({ task: task._id, left: false });
      yield* requeue({
        task: task._id,
        event: event.id,
        maybeFields: Option.none(),
        note: `${input.step} found ${key} on list ${event.id} again, so it needs work again`,
      });
      continue;
    }
    if (Option.isSome(maybeEndedAs)) {
      if (maybeEndedAs.value !== event.leftAs && !leftWhileEnded) yield* store.setLeftWhileEnded({ task: task._id, left: true });
      continue;
    }
    // A task in a step now is left to its step, and the next sync ends it if its item is still gone.
    if (arrivals.some((flow) => Option.isSome(stepOfPlace(flow.place)))) continue;
    yield* store.insertTaskNote({ task: task._id, note: `${input.step} no longer found ${key} on list ${event.id}` });
    for (const flow of arrivals) {
      const moved = yield* store.moveFlow({ flow: flow._id, place: `end:${event.leftAs}`, enteredAt: store.now, ...AT_ONCE });
      yield* afterArriving({ workflow: input.workflow, flow: moved });
    }
  }
  const maybeLast = Arr.last(listedTasks);
  if (page.length === LIST_POSITIONS_PER_TRANSACTION && Option.isSome(maybeLast))
    yield* next({ from: input.from, maybeAfterKey: Option.some(maybeLast.value.listedAs.key) });
  return `${listed.size} listed`;
};

/**
 * How long a task waits after its step failed, when the step names no `retries`: a minute after its first failure in a
 * row, doubling with each one after, up to half an hour. A failure puts the task back at the front of its queue, so
 * without a wait a step failing every time is taken again at once, as often as a worker can take it: Verification
 * sources' inputs gate failed 125 times in 17 minutes on 2026-11-29. Pure.
 */
export const failureDelayMs = (failuresInARow: number): number => Math.min(60_000 * 2 ** Math.max(0, failuresInARow - 1), 30 * 60_000);

/** How many of `runs`, newest first, are in a row from the newest that `counts`. Pure. */
const inARow = <R>(runs: ReadonlyArray<R>, counts: (run: R) => boolean): number => {
  const first = runs.findIndex((run) => !counts(run));
  return first === -1 ? runs.length : first;
};

/** Maximum recent `stepRuns` inspected once to seed a flow's failure streak if no maintained streak exists yet. */
const FAILURE_STREAK_SEED_MIN = 64;

/**
 * Records the failure and puts the task back at the place it held in the queue it was taken from, to be taken again:
 * after the step's `retries.delayMs`, or, with no `retries`, after `failureDelayMs`. At the step's `retries.limit` of
 * failed runs in a row it leaves through `retries.giveUp` instead. A run an outside service failed (`outside`) is no
 * try: it is skipped when failed runs are counted, and its task waits until the service's `retryAt`, or, when the
 * service named none or one already past, `failureDelayMs` of such failures in a row.
 */
export const fail = function* (input: {
  readonly run: Id<"stepRuns">;
  readonly error: string;
  readonly maybeMeasurements: Option.Option<StepMeasurements>;
  readonly maybeOutside: Option.Option<OutsideFailure>;
}): Run<void> {
  yield* failRun({ ...input, leaseExpired: false });
};

const failRun = function* (input: {
  readonly run: Id<"stepRuns">;
  readonly error: string;
  readonly maybeMeasurements: Option.Option<StepMeasurements>;
  readonly maybeOutside: Option.Option<OutsideFailure>;
  readonly leaseExpired: boolean;
}): Run<void> {
  const store = yield* WorkflowStore;
  const run = yield* runningRun(input.run);
  yield* store.finishStepRun({
    run: run._id,
    status: "failed",
    maybeEndState: Option.none(),
    maybeError: Option.some(input.error),
    maybeMeasurements: input.maybeMeasurements,
    maybeNote: Option.none(),
    maybeOutside: input.maybeOutside,
  });
  const workflow = yield* workflowNamed(run.workflow);
  const emitFailure = (step: GraphStep, outcome: "withdrawn" | "lease_expired" | "outside_failed" | "failed") =>
    emitTelemetry(workflow, {
      kind: "execution",
      workflow: workflow.name,
      stepId: step.id,
      stepKind: step.kind,
      outcome,
      timestamp: store.now,
      durationMs: Math.max(0, store.now - run.startedAt),
      call: run.call,
      ...optionalField("worker", Option.fromUndefinedOr(run.worker)),
      ...optionalField("model", stepModelOf(Option.fromUndefinedOr(run.modelChoice), input.maybeMeasurements)),
    });
  // A withdrawn task ends at its withdrawal before its step is looked up: a newer version of the workflow may no longer
  // have that step, and the run must still end. With no such step, there is no step kind to say how it ended.
  if (yield* endedIfWithdrawn({ workflow, flow: run.flow, task: run.task })) {
    const maybeStep = Arr.findFirst(workflow.graph.steps, (candidate) => candidate.id === run.step);
    if (Option.isSome(maybeStep)) yield* emitFailure(maybeStep.value, "withdrawn");
    return yield* advance(run.workflow);
  }
  const step = yield* stepNamed({ workflow, step: run.step });
  yield* emitFailure(step, input.leaseExpired ? "lease_expired" : Option.isSome(input.maybeOutside) ? "outside_failed" : "failed");
  const maybeRetries = Option.fromUndefinedOr(step.retries);
  const maybePriorStreak = Option.filter(yield* store.getFailureStreak(run.flow), (streak) => streak.step === run.step);
  let own: number;
  let outside: number;
  if (Option.isSome(maybePriorStreak)) {
    if (Option.isSome(input.maybeOutside)) {
      own = maybePriorStreak.value.own;
      outside = maybePriorStreak.value.outside + 1;
    } else {
      own = maybePriorStreak.value.own + 1;
      outside = 0;
    }
  } else {
    // First failure on this step (or first after upgrading): seed from a bounded recent slice of this flow's runs in this step.
    const upTo = Math.max(FAILURE_STREAK_SEED_MIN, Option.match(maybeRetries, { onNone: () => 0, onSome: (retries) => retries.limit + 16 }));
    const recent = [...(yield* store.recentStepRunsOfFlowStep({ flow: run.flow, step: run.step, upTo }))].sort(
      (a, b) => b.startedAt - a.startedAt || b._creationTime - a._creationTime,
    );
    const failedOutside = (candidate: (typeof recent)[number]) => Option.isSome(Option.fromUndefinedOr(candidate.outside));
    outside = inARow(recent, (candidate) => candidate.status === "failed" && failedOutside(candidate));
    const ownRuns = recent.filter((candidate) => !failedOutside(candidate));
    const ownFailures = inARow(ownRuns, (candidate) => candidate.status === "failed");
    const flow = yield* flowWithId(run.flow);
    const priorFailures = Option.getOrElse(Option.fromUndefinedOr(flow.priorFailures), () => 0);
    // An imported flow's failures before its import count only while every non-outside run since has failed too.
    own = recent.length < upTo && ownFailures === ownRuns.length ? ownFailures + priorFailures : ownFailures;
  }
  const inputs = inputPlacesOf(workflow.graph, step.id);
  const retryPlace = Option.getOrElse(
    Option.filter(Arr.head(inputs), () => inputs.length === 1),
    () => run.takenFrom.place,
  );
  const backAtItsPlace = function* (notBefore: number) {
    yield* store.moveFlow({ flow: run.flow, place: retryPlace, enteredAt: run.takenFrom.enteredAt, ...AT_ONCE, maybeNotBefore: Option.some(notBefore) });
    if (notBefore > store.now && Option.isSome(admitPoolWorkHookOf(workflow))) {
      yield* store.scheduleRetryRelease({ workflow: workflow.name, at: notBefore });
    }
  };
  if (Option.isSome(input.maybeOutside)) {
    yield* store.setFailureStreak({ workflow: run.workflow, flow: run.flow, step: run.step, own, outside });
    const maybeRetryAt = Option.filter(Option.fromUndefinedOr(input.maybeOutside.value.retryAt), (retryAt) => retryAt > store.now);
    yield* backAtItsPlace(Option.getOrElse(maybeRetryAt, () => store.now + failureDelayMs(outside)));
    return yield* advance(run.workflow);
  }
  if (Option.isNone(maybeRetries)) {
    yield* store.setFailureStreak({ workflow: run.workflow, flow: run.flow, step: run.step, own, outside: 0 });
    yield* backAtItsPlace(store.now + failureDelayMs(own));
    return yield* advance(run.workflow);
  }
  const retries = maybeRetries.value;
  if (own >= retries.limit) {
    const flow = yield* flowWithId(run.flow);
    yield* store.insertTaskNote({ task: run.task, note: `${step.id} gave up after ${own} failed runs in a row; the last: ${input.error.slice(0, 500)}` });
    yield* leaveStep({ workflow, flow, step, endState: retries.giveUp, ...UNREPORTED });
    return yield* advance(run.workflow);
  }
  yield* store.setFailureStreak({ workflow: run.workflow, flow: run.flow, step: run.step, own, outside: 0 });
  yield* backAtItsPlace(store.now + retries.delayMs);
  yield* advance(run.workflow);
};

/**
 * Extends a running run's lease. Answers the end state its task was withdrawn to while it ran, which `withdraw` wrote on
 * the lease this reads anyway, so the worker stops the step: telling it reads no task.
 */
export const heartbeat = function* (input: { readonly run: Id<"stepRuns">; readonly leaseMs: number }): Run<Option.Option<string>> {
  const store = yield* WorkflowStore;
  const run = yield* runningRun(input.run);
  if (Option.isSome(Option.fromUndefinedOr(run.modelChoice))) {
    const maybeExpiry = yield* store.leaseExpiryOf(run._id);
    if (Option.isNone(maybeExpiry) || maybeExpiry.value <= store.now) {
      return yield* Effect.fail(new StepRunNotRunning({ run: run._id, status: "expired" }));
    }
  }
  return yield* store.extendLeaseAndFindWithdrawal({ run: run._id, leaseMs: input.leaseMs });
};

/** A worker that stops heartbeating loses its task: the run fails and the task goes back to the front of its queue. */
export const expireLease = function* (input: { readonly run: Id<"stepRuns"> }): Run<void> {
  const store = yield* WorkflowStore;
  const maybeRun = yield* store.getStepRun(input.run);
  if (Option.isNone(maybeRun) || maybeRun.value.status !== "running") return;
  const run = maybeRun.value;
  const maybeExpiry = yield* store.leaseExpiryOf(run._id);
  if (Option.isNone(maybeExpiry)) return;
  if (maybeExpiry.value > store.now) return yield* store.scheduleLeaseCheck({ run: run._id, at: maybeExpiry.value });
  const worker = Option.getOrElse(Option.fromUndefinedOr(run.worker), () => "unknown");
  yield* failRun({
    run: run._id,
    error: `lease expired: worker ${worker} stopped reporting`,
    maybeMeasurements: Option.none(),
    maybeOutside: Option.none(),
    leaseExpired: true,
  });
};

/** Retires a workflow: it and everything in it are deleted. */
export const remove = function* (input: { readonly workflow: string }): Run<void> {
  const store = yield* WorkflowStore;
  const maybeWorkflow = yield* store.getWorkflow(input.workflow);
  if (Option.isSome(maybeWorkflow)) yield* store.deleteWorkflow(maybeWorkflow.value);
};
