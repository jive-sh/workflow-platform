import { Array as Arr, Cause, Context, Data, Duration, Effect, Equal, Exit, Option, pipe, Predicate, Record, Result, Schedule, Schema } from "effect";
import { AgentRunner } from "../src/definition/agent-runner";
import { NOTHING_USED, type StepReport } from "../src/definition/outcome";
import type { AnyRunnableStep, GitWorkspaceCheckout, StepInput } from "../src/definition/step";
import { isOfThisVersion, needsRebuild } from "../src/definition/step-version";
import { FileStore, type IFileStore } from "../src/definition/file-store";
import { ProgramBuild } from "../src/definition/program-build";
import { Resources } from "../src/definition/resources";
import { Tasks } from "../src/definition/tasks";
import type { AnyWorkflow } from "../src/definition/workflow";
import { WorkflowComments } from "../src/definition/workflow-comments";
import { budgetOfStepKind, generativeResourceNames, nothingUsed, noSpend, type OutsideFailure, type StepMeasurements, type TaskFile } from "../src/graph";
import { declaredResource } from "../src/graph-reads";
import { isModelResource } from "../src/model-groups";
import { optionalField } from "../src/optional-field";
import {
  completeRun,
  type PlatformCallFailed,
  type ReportedOtherWrite,
  type TakenStep,
  type TaskWithdrawal,
  type WorkerModelOffer,
  type WorkflowBudgets,
  WorkflowPlatformClient,
} from "./platform-client";
import { type RunHeartbeats, startThreadedHeartbeats } from "./heartbeats";
import type { GitMirrorWorkspace } from "./git-workspace";
import { gitCheckoutOf } from "./git-mirror-run";
import { StepMeter } from "./step-meter";
import { RunWorkflowComments } from "./run-comments";
import { RunResources } from "./run-resources";
import { type BoundModel, modelCapabilities, scopedResourceNames, selectedModel } from "./model-routing";
import { RunTasks } from "./worker-tasks";

/**
 * What a worker needs around it: the platform to take tasks from, the file store it keeps steps' files in, and the
 * organization's implementations of every service its workflows' steps declare. `Tasks`, `WorkflowComments` and
 * `Resources` it makes itself, per run.
 */
export type WorkerServices<Services = never> = WorkflowPlatformClient | FileStore | Exclude<Services, Tasks | WorkflowComments | Resources>;

/** The services the steps of `Workflows` declare, together. */
export type ServicesOfWorkflows<Workflows extends ReadonlyArray<AnyWorkflow>> = Workflows[number] extends AnyWorkflow<infer Services> ? Services : never;

/** What a worker does, after `...WORKER_DEFAULTS`. */
export interface WorkerOptions<Workflows extends ReadonlyArray<AnyWorkflow> = ReadonlyArray<AnyWorkflow>> {
  /** Local availability for managed workers. The organization still authorizes and reserves the account. */
  readonly maybeModelOffers: Option.Option<(workflow: AnyWorkflow) => Effect.fn.Return<readonly WorkerModelOffer[], unknown>>;
  /** Recorded on every step run this worker takes. */
  readonly worker: string;
  /** Every code and agent step of these workflows is one this worker can run. */
  readonly workflows: Workflows;
  /** How long a taken task stays this worker's without a heartbeat before Convex gives it to another. */
  readonly leaseMs: number;
  /** Only these steps of `workflows` are taken, such as a compute worker's; with none, every code and agent step is. */
  readonly maybeSteps: Option.Option<ReadonlyArray<OfferedStep>>;
  /**
   * The file store of one run, where the organization keeps files per run (its worker routes); with none, every run uses
   * the `FileStore` the worker was given.
   */
  readonly maybeFileStoreOf: Option.Option<(taken: TakenStep) => IFileStore>;
  /**
   * Optional bare-mirror volume manager; when present and a task or step declares an `affinityBranch`, the worker brings
   * the repository's mirror up to the branch, makes the run its own checkout, and deletes it on every exit path. A step
   * whose machine keeps git mirrors (`gitMirrors`) fetches only a repository bound to one of its repository resources.
   */
  readonly maybeGitWorkspace: Option.Option<GitMirrorWorkspace>;
  /**
   * How long one run may take, such as a warm machine's step's `timeoutSeconds`: past it the run is stopped and left
   * unreported, so it ends as a run whose machine passed its deadline does, when its lease expires. With none, a run takes
   * as long as it takes.
   */
  readonly maybeRunTimeout: Option.Option<Duration.Duration>;
}

/**
 * A worker that takes every step of its workflows, offers no model of its own, keeps files in the `FileStore` it is given
 * and lets each run take as long as it takes.
 */
export const WORKER_DEFAULTS = {
  maybeModelOffers: Option.none(),
  maybeSteps: Option.none(),
  maybeFileStoreOf: Option.none(),
  maybeGitWorkspace: Option.none(),
  maybeRunTimeout: Option.none(),
} as const;

/** A worker refuses to start when a step it serves declares a service it was not given. */
export class WorkerLacksService extends Data.TaggedError("WorkerLacksService")<{ readonly workflow: string; readonly step: string; readonly service: string }> {
  override get message() {
    return `this worker cannot run step ${this.step} of ${this.workflow}: the step uses ${this.service}, which the worker was not given`;
  }
}

interface OfferedStep {
  readonly workflow: string;
  readonly step: string;
}
const includesStep = (steps: ReadonlyArray<OfferedStep>, step: OfferedStep): boolean =>
  steps.some((one) => one.workflow === step.workflow && one.step === step.step);
/** Whether a worker narrowed to some steps takes this one; one narrowed to none takes every step. */
const isTaken = (maybeSteps: Option.Option<ReadonlyArray<OfferedStep>>, step: OfferedStep): boolean =>
  Option.match(maybeSteps, { onNone: () => true, onSome: (steps) => includesStep(steps, step) });

/** Whether a step returned what `Workflow.outcome` makes. A step of version 4 returned a plain object, whose note and fields would be lost. */
const isOutcome = (returned: { readonly _tag: string }): boolean => returned._tag === "StepOutcome";

/** A step ready to run: it takes what its workflow's schema decodes, and needs nothing but what the worker grants it for what it declares. */
interface ReadyStep extends AnyRunnableStep<never> {
  readonly run: (input: StepInput<object>) => Effect.fn.Return<StepReport<string, never, unknown>, unknown>;
}
const isReady = (step: AnyRunnableStep): step is ReadyStep => isOfThisVersion(step);

/** A task's fields as a schema decodes or encodes them, which is an object whatever the schema is. */
const objectOf = (fields: unknown) =>
  Predicate.isObject(fields) ? Effect.succeed(fields) : Effect.die(new Error("a task's schema makes an object of its fields"));

/**
 * What one attempt to take a task did. A run is `withdrawn` (6.4.0) when its task was withdrawn while its step ran, which
 * a heartbeat or `complete` answered: its step was stopped, or what it reported moves the task no further.
 */
export type WorkResult =
  { readonly _tag: "Idle" } | { readonly _tag: "Ran"; readonly taken: TakenStep; readonly outcome: "completed" | "failed" | "unreported" | "withdrawn" };

/**
 * Fails with the first step this worker takes (`steps`, or every runnable step of `workflows`) whose declared services
 * `context` lacks. A step it never takes, such as one on another compute resource, is not checked. `WorkflowComments`
 * and `Resources` the worker makes per run, from its platform client's comment and resource calls, so a client without
 * them lacks them.
 */
export const verifyWorkerServices = function* (input: {
  readonly options: WorkerOptions;
  readonly context: Context.Context<WorkflowPlatformClient>;
}): Effect.fn.Return<void, WorkerLacksService> {
  const { workflows, maybeSteps, maybeModelOffers } = input.options;
  const hasModelOffers = Option.isSome(maybeModelOffers);
  const client = Context.get(input.context, WorkflowPlatformClient);
  const hasCommentCalls = Option.isSome(client.commentCalls());
  const hasResourceCalls = Option.isSome(client.resourceCalls());
  const madePerRun = new Map<string, boolean>([
    [WorkflowComments.key, hasCommentCalls],
    [Resources.key, hasResourceCalls],
  ]);
  for (const workflow of workflows) {
    for (const [step, definition] of Object.entries(workflow.runnableSteps)) {
      if (!isTaken(maybeSteps, { workflow: workflow.name, step })) continue;
      for (const service of definition.access.services) {
        const isGiven = Option.getOrElse(Option.fromUndefinedOr(madePerRun.get(service.key)), () => Option.isSome(Context.getOption(input.context, service)));
        if (!isGiven) {
          return yield* Effect.fail(new WorkerLacksService({ workflow: workflow.name, step, service: service.key }));
        }
      }
      const maybeGraphStep = Arr.findFirst(workflow.graph.steps, (candidate) => candidate.id === step);
      const generates = Option.exists(maybeGraphStep, (graphStep) => generativeResourceNames(workflow.graph, graphStep).length > 0);
      if (generates && definition.access.services.some((service) => service.key === AgentRunner.key)) {
        const maybeForResource = Option.flatMap(Context.getOption(input.context, AgentRunner), (runner) => runner.maybeForResource);
        if (Option.isNone(maybeForResource) || (!hasResourceCalls && !hasModelOffers)) {
          return yield* Effect.fail(new WorkerLacksService({ workflow: workflow.name, step, service: "a connector-backed AgentRunner" }));
        }
      }
    }
  }
};

/**
 * Of `steps`, those whose workflow's budget for the step's kind is above 0, so `take` is asked only where it can give
 * a task: each workflow it is asked about costs it a component call. A workflow with no budgets on record (not
 * registered) keeps its steps, so `take` says why; with no budgets read at all, every step is kept. Pure.
 */
export const admittedSteps = (input: {
  readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>;
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  readonly maybeBudgets: Option.Option<WorkflowBudgets>;
}): ReadonlyArray<{ readonly workflow: string; readonly step: string }> => {
  if (Option.isNone(input.maybeBudgets)) return input.steps;
  const limits = new Map(input.maybeBudgets.value.map((row) => [row.workflow, Option.fromNullOr(row.budgets)] as const));
  return input.steps.filter(({ workflow, step }) => {
    const maybeLimits = Option.flatten(Option.fromUndefinedOr(limits.get(workflow)));
    if (Option.isNone(maybeLimits)) return true;
    const maybeStep = Option.flatMap(
      Arr.findFirst(input.workflows, (one) => one.name === workflow),
      ({ graph }) => Arr.findFirst(graph.steps, (one) => one.id === step),
    );
    return Option.exists(maybeStep, ({ kind }) => {
      const budget = budgetOfStepKind(kind);
      return budget !== "none" && maybeLimits.value[budget] > 0;
    });
  });
};

/**
 * Takes one task from Convex, runs its step with only the services the step declares, and reports the end state with
 * the task's changed fields and files and the step's writes to other tasks. A step that fails or dies is reported as
 * failed, and Convex puts its task back at the front of its queue.
 */
export const workOnce = function* <const Workflows extends ReadonlyArray<AnyWorkflow>>(
  options: WorkerOptions<Workflows>,
): Effect.fn.Return<WorkResult, unknown, WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>();
  yield* verifyWorkerServices({ options, context });
  return yield* runOnce({ options, context });
};

const runOnce = function* <Services>(input: {
  readonly options: WorkerOptions;
  readonly context: Context.Context<WorkerServices<Services>>;
}): Effect.fn.Return<WorkResult, unknown, WorkerServices<Services>> {
  const options = input.options;
  const client = yield* WorkflowPlatformClient;
  const all = options.workflows
    .flatMap((workflow) => Object.keys(workflow.runnableSteps).map((step) => ({ workflow: workflow.name, step })))
    .filter((candidate) => isTaken(options.maybeSteps, candidate));
  // A budgets read that fails costs only the saving: every step is asked for, as before it existed.
  const read = yield* Effect.result(Effect.gen(() => client.budgets()));
  if (Result.isFailure(read))
    yield* Effect.logWarning(`worker ${options.worker} could not read the budgets, so it asks for every step: ${read.failure.message}`);
  const steps = admittedSteps({ steps: all, workflows: options.workflows, maybeBudgets: Result.isSuccess(read) ? read.success : Option.none() });
  if (steps.length === 0) return { _tag: "Idle" };
  // A code poll still reports the workflow's writers when their budget is zero. Never poll another workflow or widen the steps we can take.
  const reportingSteps = Option.match(options.maybeModelOffers, {
    onNone: () => steps,
    onSome: () => {
      const polled = new Set(steps.map(({ workflow }) => workflow));
      return all.filter(({ workflow }) => polled.has(workflow));
    },
  });
  const capabilities = yield* modelCapabilities({ options, steps: reportingSteps });
  // Workers racing for one queue head can exhaust Convex's own retries; the loser asks again after a jittered wait,
  // for about 5 seconds in all, since a loaded machine can take a second over each take.
  const maybeTaken = yield* pipe(
    Effect.gen(() => client.takeNext({ worker: options.worker, steps, leaseMs: options.leaseMs, ...capabilities })),
    Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(20))), times: 8 }),
  );
  if (Option.isNone(maybeTaken)) return { _tag: "Idle" };
  const taken = maybeTaken.value;

  const maybeServed = Option.flatMap(
    Arr.findFirst(options.workflows, (candidate) => candidate.name === taken.workflow),
    (workflow) =>
      Option.all({
        workflow: Option.some(workflow),
        step: Record.get(workflow.runnableSteps, taken.step),
        graphStep: Arr.findFirst(workflow.graph.steps, (candidate) => candidate.id === taken.step),
      }),
  );
  if (Option.isNone(maybeServed) || !includesStep(steps, taken)) {
    const reported = yield* reportFailure({
      taken,
      error: `worker ${options.worker} has no code for step ${taken.step} of ${taken.workflow}`,
      measurements: { spend: noSpend, used: nothingUsed, files: [], transcripts: [] },
      maybeOutside: Option.none(),
    });
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" };
  }
  const { workflow, step, graphStep } = maybeServed.value;
  if (!isReady(step)) {
    const reported = yield* reportFailure({
      taken,
      error: needsRebuild(`step ${taken.step} of ${taken.workflow}`, workflow.package),
      measurements: { spend: noSpend, used: nothingUsed, files: [], transcripts: [] },
      maybeOutside: Option.none(),
    });
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" };
  }
  const maybeOwnFileStore = Option.map(options.maybeFileStoreOf, (fileStoreOf) => fileStoreOf(taken));
  const fileStore = Option.isSome(maybeOwnFileStore) ? maybeOwnFileStore.value : yield* FileStore;
  const meter = yield* Effect.sync(() => new StepMeter());

  // The run sees only what its step declared: those services (the agent runner and program build metered), its own
  // `Tasks` when it declared tasks to read or write, and its own `WorkflowComments` and `Resources` when it declared them.
  let granted = Context.pick(...step.access.services)(input.context);
  if (Option.isSome(maybeOwnFileStore) && Option.isSome(Context.getOption(granted, FileStore))) granted = Context.add(granted, FileStore, fileStore);
  const maybeAgentRunner = Context.getOption(granted, AgentRunner);
  const maybeResourceCalls = client.resourceCalls();
  const offers = Option.getOrElse(Option.fromUndefinedOr(capabilities.modelOffers), () => []);
  const selected = selectedModel({ graph: workflow.graph, step: graphStep, taken, offers });
  const usesResources = step.access.services.some((service) => service.key === Resources.key);
  const listed = step.access.resources;
  const isSameGroup = Equal.equals(step.maybeModelGroup, Option.fromUndefinedOr(graphStep.modelGroup));
  /** Whether the step's code can reach the selected model: through a runner bound to it, or through its resource calls. */
  const canReach = ({ resource, binding }: BoundModel): boolean =>
    listed.includes(resource) &&
    (binding.connection === "worker" || (Option.isSome(maybeResourceCalls) && (Option.isSome(maybeAgentRunner) || usesResources))) &&
    (Option.isNone(maybeAgentRunner) || (graphStep.kind === "agent" && Option.isSome(maybeAgentRunner.value.maybeForResource)));
  if (selected === "refused" || !isSameGroup || (selected !== "unselected" && !canReach(selected))) {
    const reported = yield* reportFailure({
      taken,
      error: "the organization and worker do not agree on a bound inference resource for this step",
      measurements: { spend: noSpend, used: nothingUsed, files: [], transcripts: [] },
      maybeOutside: Option.none(),
    });
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" };
  }
  if (Option.isSome(maybeAgentRunner)) {
    const runner = maybeAgentRunner.value;
    const maybeUsable =
      selected === "unselected"
        ? Option.some(runner)
        : Option.map(runner.maybeForResource, (forResource) =>
            forResource({
              ...selected,
              resources: new RunResources(maybeResourceCalls, taken, [selected.resource]),
              maybeModel: Option.map(taken.maybeModelChoice, ({ model }) => model),
            }),
          );
    // The check above refused a runner that can't be bound. Never run a selected model on the organization's unbound one.
    const usable = yield* Option.match(maybeUsable, {
      onNone: () => Effect.die(new Error("the agent runner can't be bound to a resource")),
      onSome: Effect.succeed,
    });
    granted = Context.add(granted, AgentRunner, meter.meteredAgentRunner(usable));
  }
  const maybeProgramBuild = Context.getOption(granted, ProgramBuild);
  if (Option.isSome(maybeProgramBuild)) granted = Context.add(granted, ProgramBuild, meter.meteredProgramBuild(maybeProgramBuild.value));
  if (step.access.tasks.read.length + step.access.tasks.write.length > 0) granted = Context.add(granted, Tasks, new RunTasks(client, taken));
  const maybeCommentCalls = client.commentCalls();
  if (step.access.services.some((service) => service.key === WorkflowComments.key) && Option.isSome(maybeCommentCalls)) {
    granted = Context.add(granted, WorkflowComments, new RunWorkflowComments(maybeCommentCalls.value, taken));
  }
  const names = scopedResourceNames({ graph: workflow.graph, step: graphStep, taken }).filter((name) => listed.includes(name));
  if (usesResources && Option.isSome(maybeResourceCalls)) {
    // A model call the step makes itself is seen by the meter, not measured by it: it leaves the run's usage incomplete.
    const isModel = (resource: string) => Option.exists(declaredResource(workflow.graph, resource), isModelResource);
    granted = Context.add(granted, Resources, meter.meteredResources(new RunResources(maybeResourceCalls, taken, names), isModel));
  }
  const stepContext = granted;

  // The lease taken with the task covers the first interval, so the first heartbeat waits a third of it.
  const heartbeatEvery = Duration.millis(Math.max(1, Math.floor(options.leaseMs / 3)));
  // A heartbeat the backend fails once (a mutation over its time limit on a loaded machine) is tried again before the
  // run is given up: giving it up ends the step, and the task is taken again, so one slow answer cost a whole run
  // (2026-11-29, Convert for browser). Its tries stay well inside the interval the lease still covers.
  const heartbeat = pipe(
    Effect.gen(() => client.heartbeat({ workflow: taken.workflow, run: taken.run, leaseMs: options.leaseMs })),
    Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(250))), times: 5 }),
  );
  // In the heartbeat thread when the client has a deployment behind it, so a step holding this thread can't delay them.
  const heartbeats: RunHeartbeats = yield* Option.match(client.heartbeatTarget(), {
    onNone: () =>
      Effect.succeed({
        withdrawnOrLost: Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(heartbeatEvery);
            const maybeWithdrawal = yield* heartbeat;
            if (Option.isSome(maybeWithdrawal)) return maybeWithdrawal.value;
          }
        }),
        stop: Effect.void,
      }),
    onSome: (target) => startThreadedHeartbeats({ ...target, workflow: taken.workflow, run: taken.run, leaseMs: options.leaseMs }),
  });
  const maybeAffinityBranch = Option.orElse(taken.maybeAffinityBranch, () => step.maybeAffinityBranch);
  const { maybeGitWorkspace } = options;
  const exit = yield* pipe(
    Effect.scoped(
      Effect.gen(function* () {
        const fields = yield* pipe(Schema.decodeUnknownEffect(workflow.task.fields)(taken.task.fields), Effect.flatMap(objectOf));
        const maybeGitCheckout = yield* Option.match(Option.all({ workspace: maybeGitWorkspace, affinityBranch: maybeAffinityBranch }), {
          onNone: () => Effect.succeed(Option.none<GitWorkspaceCheckout>()),
          onSome: ({ workspace, affinityBranch }) =>
            Effect.map(gitCheckoutOf({ workspace, affinityBranch, taken, graph: workflow.graph, graphStep, maybeResourceCalls }), Option.some),
        });
        const outcome = yield* pipe(
          Effect.gen(() =>
            step.run({
              taskId: taken.task.id,
              fields,
              files: taken.task.files,
              notes: taken.task.notes,
              lastFingerprint: taken.maybeLastFingerprint,
              maybeModelChoice: taken.maybeModelChoice,
              resources: Option.match(taken.maybeResources, { onNone: () => ({}), onSome: Record.filter((_binding, name) => names.includes(name)) }),
              maybeAffinityBranch,
              maybeGitCheckout,
            }),
          ),
          Effect.updateContext((_worker: Context.Context<never>) => stepContext),
          Effect.filterOrFail(isOutcome, () => needsRebuild(`what step ${taken.step} of ${taken.workflow} returned`, workflow.package)),
        );
        const encode = Schema.encodeUnknownEffect(workflow.task.fields);
        const maybeEncodedFields = yield* Effect.transposeOption(
          Option.map(outcome.maybeFields, (changed) => pipe(encode({ ...fields, ...changed }), Effect.flatMap(objectOf))),
        );
        const maybeItems = yield* Effect.transposeOption(
          Option.map(
            outcome.maybeListed,
            Effect.forEach((item) => encode(item)),
          ),
        );
        /** Keeps files in the run's store, one after the other. */
        const keep = Effect.forEach((file: Parameters<IFileStore["write"]>[0]) => Effect.gen(() => fileStore.write(file)));
        const written: ReadonlyArray<TaskFile> = yield* keep(outcome.files);
        const writtenToOthers: Array<TaskFile> = [];
        const others: Array<ReportedOtherWrite> = [];
        for (const other of outcome.others) {
          const files = yield* keep(other.files);
          writtenToOthers.push(...files);
          others.push({
            workflow: Option.getOrElse(other.maybeWorkflow, () => taken.workflow),
            task: other.taskId,
            note: other.note,
            ...optionalField("fields", other.maybeFields),
            ...(files.length > 0 ? { files } : {}),
            ...optionalField("requeue", other.maybeRequeue),
          });
        }
        const measurements = yield* meter.measurements({
          files: [...written, ...writtenToOthers].map((file) => file.name),
          reported: outcome.used,
          maybeFingerprint: outcome.maybeFingerprint,
        });
        const keptBefore = taken.task.files.filter((file) => !written.some((newFile) => newFile.name === file.name));
        return {
          endState: outcome.endState,
          measurements,
          ...optionalField("fields", maybeEncodedFields),
          ...(written.length > 0 ? { files: [...keptBefore, ...written] } : {}),
          ...optionalField("note", outcome.maybeNote),
          ...optionalField("listed", maybeItems),
          ...(others.length > 0 ? { others } : {}),
        };
      }),
    ),
    (run) =>
      Option.match(options.maybeRunTimeout, {
        onNone: () => Effect.map(run, Option.some),
        onSome: (limit) => Effect.timeoutOption(run, limit),
      }),
    Effect.map((maybeEnded) => ({ _tag: "Finished" as const, maybeEnded })),
    // A heartbeat that answers the task was withdrawn stops the step: what it would report could move the task no further.
    Effect.raceFirst(Effect.map(heartbeats.withdrawnOrLost, (withdrawal) => ({ _tag: "Withdrawn" as const, withdrawal }))),
    Effect.ensuring(heartbeats.stop),
    Effect.exit,
  );
  if (Exit.isFailure(exit)) {
    const measurements = yield* meter.measurements({ files: [], reported: NOTHING_USED, maybeFingerprint: Option.none() });
    const reported = yield* reportFailure({ taken, error: Cause.pretty(exit.cause), measurements, maybeOutside: outsideFailureOf(exit.cause) });
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" };
  }
  if (exit.value._tag === "Withdrawn") {
    // The run still holds the task until it is reported; failing it ends the task at the withdrawal, and spends no try.
    const measurements = yield* meter.measurements({ files: [], reported: NOTHING_USED, maybeFingerprint: Option.none() });
    yield* reportFailure({ taken, error: stoppedAsWithdrawn(exit.value.withdrawal), measurements, maybeOutside: Option.none() });
    return { _tag: "Ran", taken, outcome: "withdrawn" };
  }
  const { maybeEnded } = exit.value;
  if (Option.isNone(maybeEnded)) {
    // Its heartbeats have stopped, so its lease expires and the run fails as one whose machine passed its deadline does.
    yield* Effect.logWarning(`run ${taken.run} of ${taken.workflow} step ${taken.step} took longer than its limit, so it was stopped and is left to its lease`);
    return { _tag: "Ran", taken, outcome: "unreported" };
  }
  const ended = maybeEnded.value;
  const completed = yield* reportedWithRetries(() => completeRun({ client, report: { run: taken.run, workflow: workflow.name, ...ended } }));
  if (Result.isSuccess(completed)) return { _tag: "Ran", taken, outcome: Option.isSome(completed.success) ? "withdrawn" : "completed" };
  // Convex refused the end state, or never answered: the run fails with why, so its task is tried again.
  const reported = yield* reportFailure({
    taken,
    error: `its end state ${ended.endState} could not be reported: ${completed.failure.message}`,
    measurements: ended.measurements,
    maybeOutside: Option.none(),
  });
  return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" };
};

/** Why a run whose task was withdrawn while its step ran was stopped, as its failure says. Pure. */
const stoppedAsWithdrawn = (withdrawal: TaskWithdrawal): string =>
  `its task was withdrawn to ${withdrawal.endState} while the step ran, so the worker stopped the step`;

/**
 * A report to Convex, tried again a few times: a mutation that timed out was rolled back, so trying it again is safe,
 * and a busy machine can take over a second for one.
 */
const reportedWithRetries = <A>(report: () => Effect.fn.Return<A, PlatformCallFailed>) =>
  pipe(Effect.gen(report), Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(100))), times: 4 }), Effect.result);

/**
 * `OutsideServiceUnavailable` matched by its tag and fields: a step imports the class from the package's bundle, and
 * this worker from its source, so the two are different classes and `instanceof` would miss it.
 */
const OutsideServiceFailure = Schema.Struct({
  _tag: Schema.Literal("OutsideServiceUnavailable"),
  service: Schema.String,
  reason: Schema.String,
  retryAt: Schema.Option(Schema.Finite),
});

/** What the step's run failed with, when it failed with `OutsideServiceUnavailable`, as `fail` takes it. Pure. */
const outsideFailureOf = (cause: Cause.Cause<unknown>): Option.Option<OutsideFailure> =>
  pipe(
    Cause.findErrorOption(cause),
    Option.flatMap((error) => Schema.decodeUnknownOption(OutsideServiceFailure)(error)),
    Option.map((failure) => ({
      service: failure.service,
      reason: failure.reason,
      ...optionalField("retryAt", failure.retryAt),
    })),
  );

/**
 * Reports a failed run, with `maybeOutside` when an outside service failed it, so it is no try. When even that cannot reach
 * Convex, the run is left to its lease, which fails it once this worker stops heartbeating, and the worker carries on
 * with other tasks. Says whether the report got through.
 */
const reportFailure = function* (input: {
  readonly taken: TakenStep;
  readonly error: string;
  readonly measurements: StepMeasurements;
  readonly maybeOutside: Option.Option<OutsideFailure>;
}): Effect.fn.Return<boolean, never, WorkflowPlatformClient> {
  const client = yield* WorkflowPlatformClient;
  const failed = yield* reportedWithRetries(() =>
    client.fail({
      workflow: input.taken.workflow,
      run: input.taken.run,
      error: input.error,
      measurements: input.measurements,
      ...optionalField("outside", input.maybeOutside),
    }),
  );
  if (Result.isSuccess(failed)) return true;
  yield* Effect.logWarning(
    `run ${input.taken.run} of ${input.taken.workflow} step ${input.taken.step} could not be reported, so it is left to its lease: ${failed.failure.message}`,
  );
  return false;
};

/** Works until no step this worker can run has a task it may take, and returns what it ran. */
export const workUntilIdle = function* <const Workflows extends ReadonlyArray<AnyWorkflow>>(
  options: WorkerOptions<Workflows>,
): Effect.fn.Return<ReadonlyArray<WorkResult>, unknown, WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>();
  yield* verifyWorkerServices({ options, context });
  const results: Array<WorkResult> = [];
  while (true) {
    const result = yield* runOnce({ options, context });
    if (result._tag === "Idle") return results;
    results.push(result);
  }
};

/** Works forever, waiting `idleMs` whenever there is nothing to take. It refuses to start without every service its steps declare. */
export const workForever = function* <const Workflows extends ReadonlyArray<AnyWorkflow>>(
  options: WorkerOptions<Workflows> & { readonly idleMs: number },
): Effect.fn.Return<never, unknown, WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>();
  yield* verifyWorkerServices({ options, context });
  while (true) {
    // Convex unreachable even after `take`'s retries: the loop waits and asks again rather than ending.
    const attempt = yield* Effect.result(Effect.gen(() => runOnce({ options, context })));
    if (Result.isFailure(attempt)) yield* Effect.logWarning(`worker ${options.worker} could not take a task: ${String(attempt.failure)}`);
    if (Result.isFailure(attempt) || attempt.success._tag === "Idle") yield* Effect.sleep(Duration.millis(options.idleMs));
  }
};
