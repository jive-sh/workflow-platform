import { Cause, Context, Data, Duration, Effect, Exit, Option, pipe, Result, Schedule, Schema } from "effect"
import { AgentRunner } from "../src/definition/agent-runner"
import { FileStore, type IFileStore } from "../src/definition/file-store"
import { ProgramBuild } from "../src/definition/program-build"
import { Resources } from "../src/definition/resources"
import { Tasks } from "../src/definition/tasks"
import type { WorkflowDefinition } from "../src/definition/workflow"
import { WorkflowComments } from "../src/definition/workflow-comments"
import { budgetOfStepKind, generativeResourceNames, nothingUsed, noSpend, type OutsideFailure, type StepMeasurements, type TaskFile } from "../src/graph"
import { type PlatformCallFailed, type ReportedOtherWrite, type TakenStep, type WorkerModelOffer, type WorkflowBudgets, WorkflowPlatformClient } from "./platform-client"
import { type RunHeartbeats, startThreadedHeartbeats } from "./heartbeats"
import { StepMeter } from "./step-meter"
import { RunWorkflowComments } from "./run-comments"
import { RunResources } from "./run-resources"
import { modelCapabilities, scopedResourceNames, selectedModel } from "./model-routing"
import { RunTasks } from "./worker-tasks"

/**
 * What a worker needs around it: the platform to take tasks from, the file store it keeps steps' files in, and the
 * organization's implementations of every service its workflows' steps declare. `Tasks`, `WorkflowComments` and
 * `Resources` it makes itself, per run.
 */
export type WorkerServices<Services = never> = WorkflowPlatformClient | FileStore | Exclude<Services, Tasks | WorkflowComments | Resources>

/** The services the steps of `Workflows` declare, together. */
export type ServicesOfWorkflows<Workflows extends ReadonlyArray<WorkflowDefinition<any, any, any>>> =
  Workflows[number] extends WorkflowDefinition<any, any, infer Services> ? Services : never

export interface WorkerOptions<Workflows extends ReadonlyArray<WorkflowDefinition<any, any, any>> = ReadonlyArray<WorkflowDefinition<any, any, any>>> {
  /** Local availability for managed workers. The organization still authorizes and reserves the account. */
  readonly modelOffers?: (workflow: WorkflowDefinition<any, any, any>) => Effect.fn.Return<readonly WorkerModelOffer[], unknown>
  /** Recorded on every step run this worker takes. */
  readonly worker: string
  /** Every code and agent step of these workflows is one this worker can run. */
  readonly workflows: Workflows
  /** How long a taken task stays this worker's without a heartbeat before Convex gives it to another. */
  readonly leaseMs: number
  /** Only these steps of `workflows` are taken, such as a compute worker's; absent, every code and agent step is. */
  readonly steps?: ReadonlyArray<{ readonly workflow: string; readonly step: string }>
  /**
   * The file store of one run, where the organization keeps files per run (its worker routes); absent, every run uses
   * the `FileStore` the worker was given.
   */
  readonly fileStoreOf?: (taken: TakenStep) => IFileStore
}

/** A worker refuses to start when a step it serves declares a service it was not given. */
export class WorkerLacksService extends Data.TaggedError("WorkerLacksService")<{ readonly workflow: string; readonly step: string; readonly service: string }> {
  override get message() {
    return `this worker cannot run step ${this.step} of ${this.workflow}: the step uses ${this.service}, which the worker was not given`
  }
}

/** What one attempt to take a task did. */
export type WorkResult = { readonly _tag: "Idle" } | { readonly _tag: "Ran"; readonly taken: TakenStep; readonly outcome: "completed" | "failed" | "unreported" }

/**
 * Fails with the first step this worker takes (`steps`, or every runnable step of `workflows`) whose declared services
 * `context` lacks. A step it never takes, such as one on another compute resource, is not checked. `WorkflowComments`
 * and `Resources` the worker makes per run, from its platform client's comment and resource calls, so a client without
 * them lacks them.
 */
const checkServices = function* (input: {
  readonly hasModelOffers: boolean
  readonly workflows: ReadonlyArray<WorkflowDefinition<any, any, any>>
  readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }> | undefined
  readonly context: Context.Context<WorkflowPlatformClient>
}): Effect.fn.Return<void, WorkerLacksService> {
  const client = Context.get(input.context, WorkflowPlatformClient)
  const hasCommentCalls = Option.isSome(Option.flatten(Option.fromUndefinedOr(client.commentCalls?.())))
  const hasResourceCalls = Option.isSome(Option.flatten(Option.fromUndefinedOr(client.resourceCalls?.())))
  const madePerRun = new Map<string, boolean>([[WorkflowComments.key, hasCommentCalls], [Resources.key, hasResourceCalls]])
  for (const workflow of input.workflows) {
    for (const [step, definition] of Object.entries(workflow.runnableSteps)) {
      if (input.steps !== undefined && !input.steps.some((one) => one.workflow === workflow.name && one.step === step)) continue
      const graphStep = workflow.graph.steps.find((candidate) => candidate.id === step)
      for (const service of definition.access.services) {
        const given = madePerRun.get(service.key) ?? Option.isSome(Context.getOption(input.context, service))
        if (!given) {
          return yield* Effect.fail(new WorkerLacksService({ workflow: workflow.name, step, service: service.key }))
        }
      }
      if (graphStep !== undefined && generativeResourceNames(workflow.graph, graphStep).length > 0 &&
          definition.access.services.some(service => service.key === AgentRunner.key)) {
        const runner = Context.getOption(input.context, AgentRunner)
        if (Option.isNone(runner) || runner.value.forResource === undefined || (!hasResourceCalls && !input.hasModelOffers)) {
          return yield* Effect.fail(new WorkerLacksService({ workflow: workflow.name, step, service: "a connector-backed AgentRunner" }))
        }
      }
    }
  }
}

/**
 * Of `steps`, those whose workflow's budget for the step's kind is above 0, so `take` is asked only where it can give
 * a task: each workflow it is asked about costs it a component call. A workflow with no budgets on record (not
 * registered) keeps its steps, so `take` says why; with no budgets read at all, every step is kept. Pure.
 */
export const admittedSteps = (input: {
  readonly steps: ReadonlyArray<{ readonly workflow: string; readonly step: string }>
  readonly workflows: ReadonlyArray<WorkflowDefinition<any, any, any>>
  readonly budgets: Option.Option<WorkflowBudgets>
}): ReadonlyArray<{ readonly workflow: string; readonly step: string }> => {
  if (Option.isNone(input.budgets)) return input.steps
  const limits = new Map(input.budgets.value.map((row) => [row.workflow, row.budgets]))
  return input.steps.filter(({ workflow, step }) => {
    const budgets = limits.get(workflow)
    if (budgets === undefined || budgets === null) return true
    const kind = input.workflows.find((w) => w.name === workflow)?.graph.steps.find((s) => s.id === step)?.kind
    const budget = kind === undefined ? "none" : budgetOfStepKind(kind)
    return budget !== "none" && budgets[budget] > 0
  })
}

/**
 * Takes one task from Convex, runs its step with only the services the step declares, and reports the end state with
 * the task's changed fields and files and the step's writes to other tasks. A step that fails or dies is reported as
 * failed, and Convex puts its task back at the front of its queue.
 */
export const workOnce = function* <const Workflows extends ReadonlyArray<WorkflowDefinition<any, any, any>>>(
  options: WorkerOptions<Workflows>,
): Effect.fn.Return<WorkResult, unknown, WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>()
  yield* checkServices({ workflows: options.workflows, steps: options.steps, context, hasModelOffers: options.modelOffers !== undefined })
  return yield* runOnce({ options, context })
}

const runOnce = function* <Services>(input: {
  readonly options: WorkerOptions
  readonly context: Context.Context<WorkerServices<Services>>
}): Effect.fn.Return<WorkResult, unknown, WorkerServices<Services>> {
  const options = input.options
  const client = yield* WorkflowPlatformClient
  const all = options.workflows
    .flatMap((workflow) => Object.keys(workflow.runnableSteps).map((step) => ({ workflow: workflow.name, step })))
    .filter((candidate) => options.steps === undefined || options.steps.some((one) => one.workflow === candidate.workflow && one.step === candidate.step))
  // A budgets read that fails costs only the saving: every step is asked for, as before it existed.
  const read = yield* Effect.result(Effect.gen(() => client.budgets()))
  if (Result.isFailure(read)) yield* Effect.logWarning(`worker ${options.worker} could not read the budgets, so it asks for every step: ${read.failure.message}`)
  const steps = admittedSteps({ steps: all, workflows: options.workflows, budgets: Result.isSuccess(read) ? read.success : Option.none() })
  if (steps.length === 0) return { _tag: "Idle" }
  const capabilities = yield* modelCapabilities({ options, steps })
  // Workers racing for one queue head can exhaust Convex's own retries; the loser asks again after a jittered wait,
  // for about 5 seconds in all, since a loaded machine can take a second over each take.
  const taken = yield* pipe(
    Effect.gen(() => client.take({ worker: options.worker, steps, leaseMs: options.leaseMs, ...capabilities })),
    Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(20))), times: 8 }),
  )
  if (taken === null) return { _tag: "Idle" }

  const workflow = options.workflows.find((candidate) => candidate.name === taken.workflow)
  const step = workflow?.runnableSteps[taken.step]
  const graphStep = workflow?.graph.steps.find(candidate => candidate.id === taken.step)
  if (workflow === undefined || step === undefined || graphStep === undefined ||
      !steps.some(offered => offered.workflow === taken.workflow && offered.step === taken.step)) {
    const reported = yield* reportFailure({
      taken,
      error: `worker ${options.worker} has no code for step ${taken.step} of ${taken.workflow}`,
      measurements: { spend: noSpend, used: nothingUsed, files: [], transcripts: [] },
      outside: Option.none(),
    })
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" }
  }
  const fileStore = options.fileStoreOf === undefined ? yield* FileStore : options.fileStoreOf(taken)
  const meter = yield* Effect.sync(() => new StepMeter())

  // The run sees only what its step declared: those services (the agent runner and program build metered), its own
  // `Tasks` when it declared tasks to read or write, and its own `WorkflowComments` and `Resources` when it declared them.
  let granted = Context.pick(...step.access.services)(input.context)
  if (options.fileStoreOf !== undefined && Option.isSome(Context.getOption(granted, FileStore))) granted = Context.add(granted, FileStore, fileStore)
  const maybeAgentRunner = Context.getOption(granted, AgentRunner)
  const maybeResourceCalls = Option.flatten(Option.fromUndefinedOr(client.resourceCalls?.()))
  const selected = selectedModel({ workflow, step: graphStep, taken, offers: capabilities.modelOffers })
  const usesResources = step.access.services.some(service => service.key === Resources.key)
  const runner = Option.getOrUndefined(maybeAgentRunner)
  if (selected === "refused" || step.modelGroup !== graphStep.modelGroup ||
      (selected !== "unselected" && (!step.access.resources?.includes(selected.resource) ||
        (selected.binding.connection !== "worker" && (Option.isNone(maybeResourceCalls) || (!runner && !usesResources))) ||
        (runner && (!runner.forResource || graphStep.kind !== "agent"))))) {
    const reported = yield* reportFailure({
      taken,
      error: "the organization and worker do not agree on a bound inference resource for this step",
      measurements: { spend: noSpend, used: nothingUsed, files: [], transcripts: [] },
      outside: Option.none(),
    })
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" }
  }
  if (runner) {
    const bound = selected === "unselected" ? runner : runner.forResource!({
      ...selected, resources: new RunResources(maybeResourceCalls, taken, [selected.resource]),
      ...(taken.modelChoice && { model: taken.modelChoice.model }),
    })
    granted = Context.add(granted, AgentRunner, meter.meteredAgentRunner(bound))
  }
  const maybeProgramBuild = Context.getOption(granted, ProgramBuild)
  if (Option.isSome(maybeProgramBuild)) granted = Context.add(granted, ProgramBuild, meter.meteredProgramBuild(maybeProgramBuild.value))
  if (step.access.tasks !== undefined) granted = Context.add(granted, Tasks, new RunTasks(client, taken))
  const maybeCommentCalls = Option.flatten(Option.fromUndefinedOr(client.commentCalls?.()))
  if (step.access.services.some((service) => service.key === WorkflowComments.key) && Option.isSome(maybeCommentCalls)) {
    granted = Context.add(granted, WorkflowComments, new RunWorkflowComments(maybeCommentCalls.value, taken))
  }
  const names = scopedResourceNames({ graph: workflow.graph, step: graphStep, taken }).filter(name => step.access.resources?.includes(name))
  if (usesResources && Option.isSome(maybeResourceCalls)) {
    granted = Context.add(granted, Resources, new RunResources(maybeResourceCalls, taken, names))
  }
  const stepContext = granted

  // The lease taken with the task covers the first interval, so the first heartbeat waits a third of it.
  const heartbeatEvery = Duration.millis(Math.max(1, Math.floor(options.leaseMs / 3)))
  // A heartbeat the backend fails once (a mutation over its time limit on a loaded machine) is tried again before the
  // run is given up: giving it up ends the step, and the task is taken again, so one slow answer cost a whole run
  // (2026-11-29, Convert for browser). Its tries stay well inside the interval the lease still covers.
  const heartbeat = pipe(
    Effect.gen(() => client.heartbeat({ workflow: taken.workflow, run: taken.run, leaseMs: options.leaseMs })),
    Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(250))), times: 5 }),
  )
  // In the heartbeat thread when the client has a deployment behind it, so a step holding this thread can't delay them.
  const heartbeats: RunHeartbeats = yield* Option.match(Option.flatten(Option.fromUndefinedOr(client.heartbeatTarget?.())), {
    onNone: () =>
      Effect.succeed({ lost: Effect.andThen(pipe(Effect.sleep(heartbeatEvery), Effect.andThen(heartbeat), Effect.repeat(Schedule.spaced(heartbeatEvery))), Effect.never), stop: Effect.void }),
    onSome: (target) => startThreadedHeartbeats({ ...target, workflow: taken.workflow, run: taken.run, leaseMs: options.leaseMs }),
  })
  const exit = yield* pipe(
    Effect.gen(function* () {
      const fields = yield* Schema.decodeUnknownEffect(workflow.task.fields)(taken.task.fields)
      const outcome = yield* pipe(
        Effect.gen(() =>
          step.run({
            taskId: taken.task.id,
            fields,
            files: taken.task.files,
            notes: taken.task.notes,
            lastFingerprint: Option.fromNullishOr(taken.lastFingerprint),
            ...(taken.modelChoice && { modelChoice: taken.modelChoice }),
            ...(taken.resources && { resources: Object.fromEntries(Object.entries(taken.resources).filter(([name]) => names.includes(name))) }),
          }),
        ),
        Effect.updateContext(() => stepContext),
      )
      const encodedFields =
        outcome.fields === undefined ? undefined : yield* Schema.encodeUnknownEffect(workflow.task.fields)({ ...fields, ...outcome.fields })
      const encodeItem = Schema.encodeUnknownEffect(workflow.task.fields)
      const listed = outcome.listed === undefined ? undefined : yield* Effect.forEach(outcome.listed, (item) => encodeItem(item))
      const written: Array<TaskFile> = []
      for (const file of outcome.files ?? []) written.push(yield* fileStore.write(file))
      const files =
        written.length === 0
          ? undefined
          : taken.task.files.filter((file) => !written.some((newFile) => newFile.name === file.name)).concat(written)
      const others: Array<ReportedOtherWrite> = []
      for (const other of outcome.others ?? []) {
        const otherFiles: Array<TaskFile> = []
        for (const file of other.files ?? []) otherFiles.push(yield* fileStore.write(file))
        others.push({
          workflow: other.workflow ?? taken.workflow,
          task: other.taskId,
          note: other.note,
          ...(other.fields !== undefined ? { fields: other.fields } : {}),
          ...(otherFiles.length > 0 ? { files: otherFiles } : {}),
          ...(other.requeue !== undefined ? { requeue: { event: other.requeue.event } } : {}),
        })
      }
      const measurements = yield* meter.measurements({
        files: [...written, ...others.flatMap((other) => other.files ?? [])].map((file) => file.name),
        reported: outcome.used ?? {},
        fingerprint: Option.fromNullishOr(outcome.fingerprint),
      })
      return { endState: outcome.endState, encodedFields, files, measurements, note: outcome.note, listed, others }
    }),
    Effect.raceFirst(heartbeats.lost),
    Effect.ensuring(heartbeats.stop),
    Effect.exit,
  )
  if (Exit.isFailure(exit)) {
    const measurements = yield* meter.measurements({ files: [], reported: {}, fingerprint: Option.none() })
    const reported = yield* reportFailure({ taken, error: Cause.pretty(exit.cause), measurements, outside: outsideFailureOf(exit.cause) })
    return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" }
  }
  const completed = yield* reportedWithRetries(() =>
    client.complete({
      run: taken.run,
      workflow: workflow.name,
      endState: exit.value.endState,
      measurements: exit.value.measurements,
      ...(exit.value.encodedFields !== undefined ? { fields: exit.value.encodedFields } : {}),
      ...(exit.value.files !== undefined ? { files: exit.value.files } : {}),
      ...(exit.value.note !== undefined ? { note: exit.value.note } : {}),
      ...(exit.value.listed !== undefined ? { listed: exit.value.listed } : {}),
      ...(exit.value.others.length > 0 ? { others: exit.value.others } : {}),
    }),
  )
  if (Result.isSuccess(completed)) return { _tag: "Ran", taken, outcome: "completed" }
  // Convex refused the end state, or never answered: the run fails with why, so its task is tried again.
  const reported = yield* reportFailure({
    taken,
    error: `its end state ${exit.value.endState} could not be reported: ${completed.failure.message}`,
    measurements: exit.value.measurements,
    outside: Option.none(),
  })
  return { _tag: "Ran", taken, outcome: reported ? "failed" : "unreported" }
}

/**
 * A report to Convex, tried again a few times: a mutation that timed out was rolled back, so trying it again is safe,
 * and a busy machine can take over a second for one.
 */
const reportedWithRetries = <A>(report: () => Effect.fn.Return<A, PlatformCallFailed>) =>
  pipe(
    Effect.gen(report),
    Effect.retry({ schedule: Schedule.jittered(Schedule.exponential(Duration.millis(100))), times: 4 }),
    Effect.result,
  )

/**
 * `OutsideServiceUnavailable` matched by its tag and fields: a step imports the class from the package's bundle, and
 * this worker from its source, so the two are different classes and `instanceof` would miss it.
 */
const OutsideServiceFailure = Schema.Struct({
  _tag: Schema.Literal("OutsideServiceUnavailable"),
  service: Schema.String,
  reason: Schema.String,
  retryAt: Schema.Option(Schema.Finite),
})

/** What the step's run failed with, when it failed with `OutsideServiceUnavailable`, as `fail` takes it. Pure. */
const outsideFailureOf = (cause: Cause.Cause<unknown>): Option.Option<OutsideFailure> =>
  pipe(
    Cause.findErrorOption(cause),
    Option.flatMap((error) => Schema.decodeUnknownOption(OutsideServiceFailure)(error)),
    Option.map((failure) => ({
      service: failure.service,
      reason: failure.reason,
      ...(Option.isSome(failure.retryAt) ? { retryAt: failure.retryAt.value } : {}),
    })),
  )

/**
 * Reports a failed run, with `outside` when an outside service failed it, so it is no try. When even that cannot reach
 * Convex, the run is left to its lease, which fails it once this worker stops heartbeating, and the worker carries on
 * with other tasks. Says whether the report got through.
 */
const reportFailure = function* (input: {
  readonly taken: TakenStep
  readonly error: string
  readonly measurements: StepMeasurements
  readonly outside: Option.Option<OutsideFailure>
}): Effect.fn.Return<boolean, never, WorkflowPlatformClient> {
  const client = yield* WorkflowPlatformClient
  const failed = yield* reportedWithRetries(() =>
    client.fail({
      workflow: input.taken.workflow,
      run: input.taken.run,
      error: input.error,
      measurements: input.measurements,
      ...(Option.isSome(input.outside) ? { outside: input.outside.value } : {}),
    }),
  )
  if (Result.isSuccess(failed)) return true
  yield* Effect.logWarning(`run ${input.taken.run} of ${input.taken.workflow} step ${input.taken.step} could not be reported, so it is left to its lease: ${failed.failure.message}`)
  return false
}

/** Works until no step this worker can run has a task it may take, and returns what it ran. */
export const workUntilIdle = function* <const Workflows extends ReadonlyArray<WorkflowDefinition<any, any, any>>>(
  options: WorkerOptions<Workflows>,
): Effect.fn.Return<ReadonlyArray<WorkResult>, unknown, WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>()
  yield* checkServices({ workflows: options.workflows, steps: options.steps, context, hasModelOffers: options.modelOffers !== undefined })
  const results: Array<WorkResult> = []
  while (true) {
    const result = yield* runOnce({ options, context })
    if (result._tag === "Idle") return results
    results.push(result)
  }
}

/** Works forever, waiting `idleMs` whenever there is nothing to take. It refuses to start without every service its steps declare. */
export const workForever = function* <const Workflows extends ReadonlyArray<WorkflowDefinition<any, any, any>>>(
  options: WorkerOptions<Workflows> & { readonly idleMs: number },
): Effect.fn.Return<never, unknown, WorkerServices<ServicesOfWorkflows<Workflows>>> {
  const context = yield* Effect.context<WorkerServices<ServicesOfWorkflows<Workflows>>>()
  yield* checkServices({ workflows: options.workflows, steps: options.steps, context, hasModelOffers: options.modelOffers !== undefined })
  while (true) {
    // Convex unreachable even after `take`'s retries: the loop waits and asks again rather than ending.
    const attempt = yield* Effect.result(Effect.gen(() => runOnce({ options, context })))
    if (Result.isFailure(attempt)) yield* Effect.logWarning(`worker ${options.worker} could not take a task: ${String(attempt.failure)}`)
    if (Result.isFailure(attempt) || attempt.success._tag === "Idle") yield* Effect.sleep(Duration.millis(options.idleMs))
  }
}
