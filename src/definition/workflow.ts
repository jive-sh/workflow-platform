import type { MachineSpec } from "../compute/machine"
import { type DeclaredResources, type GroupName, type ModelGroups, modelGroupProblems, modelGroupsOf } from "../model-groups"
import type { ActivityDescription, RunnableActivity } from "../activity"
import { Cause, Effect, Exit, Option, Schema } from "effect"
import {
  type Budgets,
  everySubWorkflowTaskEnded,
  type GraphEvent,
  type GraphStep,
  lineIdOf,
  outcomeProblemsOf,
  resumableEndsOf,
  type Retention,
  type ReviewSettings,
  type StepAccessGraph,
  type WorkflowGraph,
  type WorkflowPackage,
} from "../graph"
import type {
  AnyStep,
  Granted,
  RunnableStep,
  ServiceKey,
  ServicesOfSteps,
  StepAccess,
  StepInput,
  StepOutcome,
  SubWorkflowStep,
  TasksGrant,
} from "./step"
import type { FieldsSchema, TaskSchema } from "./task-schema"

/**
 * One workflow: its task schema, the steps tasks go through, the lines between them, the events that start flows,
 * the end states it names and its budget defaults. `graph` is the form the Convex component runs; `runnableSteps` is
 * what workers run, and `Services` what its steps require of the worker running them. `package` is the npm package it
 * comes from, as that package's build recorded it, which an organization records when it registers the workflow; none
 * for a workflow defined outside a package build.
 */
export interface WorkflowDefinition<Fields extends FieldsSchema = FieldsSchema, EndState extends string = string, Services = any> {
  readonly name: string
  readonly review?: ReviewSettings
  readonly package: Option.Option<WorkflowPackage>
  readonly task: TaskSchema<Fields>
  readonly endStates: ReadonlyArray<EndState>
  readonly graph: WorkflowGraph
  readonly runnableSteps: Readonly<Record<string, RunnableStep<Fields["Type"], string, Services>>>
}

export type EventDefinition<Fields, Encoded = Record<string, unknown>> = { readonly title?: string } & (
  | { readonly kind: "task" | "request"; readonly source?: { readonly resource: string; readonly eventTypes: readonly string[] } }
  | { readonly kind: "change"; readonly field: keyof Fields & string; readonly resumes?: string }
  /**
   * A turn every `everyMs`: a new task whose fields are what the task schema decodes from `fields`, as stored (encoded),
   * or from `{}` when it names none. Every field `fields` leaves out needs a default, so a workflow whose other events
   * bring tasks with required fields names its turn's values here and its schema keeps refusing a task without them. A
   * timer whose turn cannot be decoded, or names a field the schema doesn't have, is refused when the workflow is registered.
   */
  | { readonly kind: "timer"; readonly everyMs: number; readonly fields?: Partial<Encoded> }
  /**
   * A declared item list, kept as tasks by the step that syncs it (`syncList`): each item's task arrives here, keyed by its
   * string field `key`, and one whose item leaves the list before it ends ends in `leftAs`, one of the workflow's end states.
   */
  | { readonly kind: "list"; readonly key: StringFieldOf<Fields>; readonly leftAs: string }
)

/** The fields of `Fields` that hold a string. */
type StringFieldOf<Fields> = { [K in keyof Fields]: Fields[K] extends string ? K : never }[keyof Fields] & string

/** The list fields of `Fields` whose entries are tasks of a workflow with `Entry` fields. */
type ListFieldOf<Fields, Entry> = { [K in keyof Fields]: Fields[K] extends ReadonlyArray<Entry> ? K : never }[keyof Fields] & string

/** The fields a parent and its sub-workflow's tasks both have, with the same type: those a child can return to its parent. */
type SharedFieldOf<Fields, Child> = { [K in keyof Fields & keyof Child]: Child[K] extends Fields[K] ? K : never }[keyof Fields & keyof Child] & string

/** A step returns the stable ID. Its optional display name also names the queue leaving that outcome. */
export type Outcome<Id extends string> = Id | { readonly id: Id; readonly label: string }
export type Outcomes<Id extends string> = readonly [Outcome<Id>, ...Outcome<Id>[]]

/** A step's code: what it may use (`access`), and its `run`, which may require only that. */
interface RunnableStepInput<Fields, EndState extends string, Services extends ReadonlyArray<ServiceKey>, Grant extends TasksGrant | undefined> {
  readonly endStates: Outcomes<EndState>
  readonly machine?: MachineSpec
  readonly access?: StepAccess<Services, Grant>
  readonly run: (input: StepInput<Fields>) => Effect.fn.Return<StepOutcome<NoInfer<EndState>, Fields>, unknown, NoInfer<Granted<Services, Grant>>>
  readonly retries?: { readonly limit: number; readonly delayMs: number; readonly giveUp: NoInfer<EndState> }
  /** What this step's records keep, over its workflow's. */
  readonly retention?: Retention
}

type CodeActivity<Group extends string> =
  | { readonly activity?: Exclude<RunnableActivity, { kind: "decision" }>; readonly modelGroup?: never }
  | { readonly activity: Extract<RunnableActivity, { kind: "decision" }>; readonly modelGroup: Group }

/** Check standalone steps against the groups of the workflow that imports them, too. */
type Assignment<Groups extends ModelGroups> =
  | { readonly kind: "agent"; readonly modelGroup: GroupName<Groups, "agent"> }
  | { readonly kind: "code"; readonly modelGroup?: GroupName<Groups, "decision"> }
  | { readonly kind: "workflow" }

export interface StepBuilder<Fields, Groups extends ModelGroups = {}> {
  code<const EndState extends string, const Group extends GroupName<Groups, "decision"> = never, const Services extends ReadonlyArray<ServiceKey> = [], const Grant extends TasksGrant | undefined = undefined>(
    input: RunnableStepInput<Fields, EndState, Services, Grant> & CodeActivity<Group>,
  ): RunnableStep<Fields, EndState, Granted<Services, Grant>> & { readonly kind: "code"; readonly modelGroup?: Group }
  agent<const EndState extends string, const Group extends GroupName<Groups, "agent">, const Services extends ReadonlyArray<ServiceKey> = [], const Grant extends TasksGrant | undefined = undefined>(
    input: RunnableStepInput<Fields, EndState, Services, Grant> & {
      readonly activity?: ActivityDescription & { readonly kind?: never; readonly classifiers?: never }
      readonly modelGroup: Group
    },
  ): RunnableStep<Fields, EndState, Granted<Services, Grant>> & { readonly kind: "agent"; readonly modelGroup: Group }
  /**
   * One task of `workflow` with this task's fields; the step ends with the end state that task reaches. An end the
   * child's change events resume is no end of this step: the step waits on while the child is parked there.
   */
  workflow<ChildFields extends FieldsSchema, ChildEnd extends string>(input: {
    readonly activity?: ActivityDescription
    readonly workflow: WorkflowDefinition<ChildFields, ChildEnd>
    /** Fields of the child copied onto this task when the child's end ends this step, such as what blocked it. */
    readonly returns?: ReadonlyArray<SharedFieldOf<Fields, ChildFields["Type"]>>
  }): SubWorkflowStep<ChildEnd>
  /**
   * An inputs gate: `read` fingerprints what the workflow works from (files, records), and the step ends "changed" when
   * that differs from the fingerprint of the last turn that settled one, or when none has, and "unchanged" otherwise. A
   * turn settles its fingerprint when its task ends in one of `settledBy`, the workflow's success end states, as
   * decomp-service's `runIfInputsChanged` compares with its last successful run. A turn that saw a change and then
   * failed settles nothing, so the next one does the work again. Put first in a workflow a timer starts, it lets a turn
   * do its work only when its inputs changed.
   */
  inputsChanged<const Services extends ReadonlyArray<ServiceKey> = [], const Grant extends TasksGrant | undefined = undefined>(input: {
    readonly machine?: MachineSpec
    readonly access?: StepAccess<Services, Grant>
    readonly read: (input: StepInput<Fields>) => Effect.fn.Return<string, unknown, NoInfer<Granted<Services, Grant>>>
    readonly settledBy: ReadonlyArray<string>
  }): RunnableStep<Fields, "changed" | "unchanged", Granted<Services, Grant>> & { readonly kind: "code"; readonly modelGroup?: never }
  /**
   * Reads a declared item list, the `list` event `list`: `read` returns every item on it now, each as its task's fields,
   * and the step ends "synced" once the list's tasks are in step with it (each new item a task, each item gone from it
   * ended in the event's `leftAs`). Put in a workflow a timer starts, it keeps the list's tasks in step as it changes.
   */
  syncList<const Services extends ReadonlyArray<ServiceKey> = [], const Grant extends TasksGrant | undefined = undefined>(input: {
    readonly machine?: MachineSpec
    readonly access?: StepAccess<Services, Grant>
    readonly list: string
    readonly read: (input: StepInput<Fields>) => Effect.fn.Return<ReadonlyArray<Fields>, unknown, NoInfer<Granted<Services, Grant>>>
  }): RunnableStep<Fields, "synced", Granted<Services, Grant>> & { readonly kind: "code"; readonly modelGroup?: never }
  /**
   * One task of `workflow` per entry of the list field `each`; the step ends with `ended` once all of them have.
   * With `collect`, each one that ends in `collect.endState` has its fields appended to the list field `collect.into`.
   */
  each<ChildFields extends FieldsSchema, ChildEnd extends string>(input: {
    readonly activity?: ActivityDescription
    readonly workflow: WorkflowDefinition<ChildFields, ChildEnd>
    readonly each: ListFieldOf<Fields, ChildFields["Type"]>
    readonly collect?: { readonly endState: NoInfer<ChildEnd>; readonly into: ListFieldOf<Fields, ChildFields["Type"]> }
  }): SubWorkflowStep<typeof everySubWorkflowTaskEnded>
}

type LineStartOf<Steps extends Record<string, AnyStep<any>>, Events, EndState extends string> =
  | { readonly event: keyof Events & string }
  | { [K in keyof Steps & string]: { readonly step: K; readonly endState: Steps[K]["endStates"][number] } }[keyof Steps & string]
  | { readonly end: EndState }

type LineEndOf<Steps, EndState extends string> = { readonly step: keyof Steps & string } | { readonly end: EndState }

export interface LineDefinition<Steps extends Record<string, AnyStep<any>>, Events, EndState extends string> {
  readonly from: LineStartOf<Steps, Events, EndState>
  readonly to: LineEndOf<Steps, EndState>
  /**
   * On a line out of a step's end state: after a flow has travelled it `times` times, the step's next end in that state
   * leaves through `giveUp`, another of that step's end states, instead (`LineLimit` in `graph.ts`).
   */
  readonly limit?: { readonly times: number; readonly giveUp: Steps[keyof Steps]["endStates"][number] }
}

/** A step's declared access as its runnable form keeps it: nothing declared is nothing granted. */
const accessOf = (access: { readonly services?: ReadonlyArray<ServiceKey>; readonly tasks?: TasksGrant | undefined; readonly resources?: ReadonlyArray<string> } | undefined) => ({
  services: [...(access?.services ?? [])],
  ...(access?.tasks !== undefined ? { tasks: { read: [...access.tasks.read], write: [...access.tasks.write] } } : {}),
  ...(access?.resources !== undefined && access.resources.length > 0 ? { resources: [...access.resources] } : {}),
})

const outcomesOf = <Id extends string>(outcomes: Outcomes<Id>) => {
  const endStates = outcomes.map(outcome => typeof outcome === "string" ? outcome : outcome.id)
  const outcomeLabels = new Map<string, string>()
  for (const outcome of outcomes) {
    if (typeof outcome !== "string") outcomeLabels.set(outcome.id, outcome.label)
  }
  return outcomeLabels.size ? { endStates, outcomeLabels } : { endStates }
}

/** Bind BPMN outcome names to prebuilt steps. Each outcome can have only one name across code and diagram. */
export const withOutcomeLabels = <Step extends { readonly endStates: readonly string[]; readonly outcomeLabels?: ReadonlyMap<string, string> }>(
  step: Step,
  labels: Readonly<Partial<Record<NoInfer<Step["endStates"][number]>, string>>>,
): Step => {
  const outcomeLabels = new Map(step.outcomeLabels)
  for (const [id, label] of Object.entries(labels)) {
    if (!step.endStates.includes(id)) throw new Error(`Cannot label unknown outcome ${id}`)
    if (outcomeLabels.has(id)) throw new Error(`Outcome ${id} already has a label`)
    if (typeof label !== "string" || !label.trim()) throw new Error(`Outcome ${id} needs a nonempty label`)
    outcomeLabels.set(id, label)
  }
  return { ...step, outcomeLabels }
}

const stepBuilder = <Fields, Groups extends ModelGroups>(): StepBuilder<Fields, Groups> => ({
  syncList: (input) => ({
    kind: "code",
    endStates: ["synced"],
    access: accessOf(input.access),
    ...(input.machine === undefined ? {} : { machine: input.machine }),
    syncs: input.list,
    run: function* (task) {
      return { endState: "synced" as const, listed: yield* input.read(task) }
    },
  }),
  inputsChanged: (input) => ({
    kind: "code",
    endStates: ["changed", "unchanged"],
    access: accessOf(input.access),
    ...(input.machine === undefined ? {} : { machine: input.machine }),
    inputsSettledBy: [...input.settledBy],
    run: function* (task) {
      const fingerprint = yield* input.read(task)
      const unchanged = Option.isSome(task.lastFingerprint) && task.lastFingerprint.value === fingerprint
      return { endState: unchanged ? ("unchanged" as const) : ("changed" as const), fingerprint }
    },
  }),
  code: (input) => ({
    ...(input.modelGroup === undefined ? {} : { modelGroup: input.modelGroup }),
    ...(input.activity === undefined ? {} : { activity: input.activity }),
    kind: "code",
    ...outcomesOf(input.endStates),
    access: accessOf(input.access),
    ...(input.machine === undefined ? {} : { machine: input.machine }),
    run: input.run,
    ...(input.retries !== undefined ? { retries: input.retries } : {}),
    ...(input.retention !== undefined ? { retention: input.retention } : {}),
  }),
  agent: (input) => ({
    modelGroup: input.modelGroup,
    ...(input.activity === undefined ? {} : { activity: input.activity }),
    kind: "agent",
    ...outcomesOf(input.endStates),
    access: accessOf(input.access),
    ...(input.machine === undefined ? {} : { machine: input.machine }),
    run: input.run,
    ...(input.retries !== undefined ? { retries: input.retries } : {}),
    ...(input.retention !== undefined ? { retention: input.retention } : {}),
  }),
  // A child that ends where one of its change events resumes it is parked, not done, so its parent's step waits on.
  workflow: (input) => {
    const parked = resumableEndsOf(input.workflow.graph)
    return {
      kind: "workflow",
      ...(input.activity === undefined ? {} : { activity: input.activity }),
      endStates: input.workflow.endStates.filter((end) => !parked.has(end)),
      workflow: { name: input.workflow.name, ...(input.returns !== undefined && input.returns.length > 0 ? { returns: [...input.returns] } : {}) },
    }
  },
  each: (input) => ({
    ...(input.activity === undefined ? {} : { activity: input.activity }),
    kind: "workflow",
    endStates: [everySubWorkflowTaskEnded],
    workflow: { name: input.workflow.name, each: input.each, ...(input.collect !== undefined ? { collect: input.collect } : {}) },
  }),
})

/**
 * The step builder for tasks of `task`, outside a workflow: the same `code`, `agent`, `inputsChanged`, `syncList`,
 * `workflow` and `each` a workflow's `steps` gets, so a package can build its steps as values of their own and export
 * them, each step's requirements inferred from its `access` as there. `Workflow.make`'s `steps` then returns them.
 */
export const stepsOf = <Fields extends FieldsSchema, const Groups extends ModelGroups = {}>(
  _task: TaskSchema<Fields>,
  _modelGroups?: Groups,
): StepBuilder<Fields["Type"], Groups> => stepBuilder<Fields["Type"], Groups>()

/**
 * A timer's turn task: what the task schema decodes from the fields the timer names (`{}` when none), encoded as Convex
 * stores it, or why it cannot be made. A named field the schema doesn't have is refused, so a misspelt one never vanishes.
 */
const turnFieldsOf = (input: { readonly schema: FieldsSchema; readonly named: Option.Option<Readonly<Record<string, unknown>>> }): { readonly fields: unknown } | { readonly fieldsProblem: string } => {
  const fields = input.schema
  const decoded = Schema.decodeUnknownExit(fields)(Option.getOrElse(input.named, () => ({})), { onExcessProperty: "error" })
  if (Exit.isFailure(decoded)) {
    return {
      fieldsProblem: Option.isSome(input.named)
        ? `its task schema cannot make a task from the fields the timer names: ${Cause.pretty(decoded.cause)}`
        : `its task schema cannot make a task from {}, so some field has no default: ${Cause.pretty(decoded.cause)}`,
    }
  }
  const encoded = Schema.encodeUnknownExit(fields)(decoded.value)
  if (Exit.isFailure(encoded)) return { fieldsProblem: `the task its schema makes from {} cannot be encoded: ${Cause.pretty(encoded.cause)}` }
  return { fields: encoded.value }
}

export const make = <
  Fields extends FieldsSchema,
  const EndState extends string,
  const Events extends Record<string, EventDefinition<Fields["Type"], Fields["Encoded"]>>,
  const Steps extends Record<string, AnyStep<Fields["Type"]> & Assignment<NoInfer<Groups>>>,
  const Resources extends DeclaredResources = {},
  const Groups extends ModelGroups<NoInfer<Resources>> = {},
>(input: {
  readonly name: string
  readonly title?: string
  /**
   * The npm package it comes from. A workflow package's build writes it from the package's own `package.json` and
   * repository (`jive-abstract-agentic-workflow`); it is never written by hand.
   */
  readonly package?: WorkflowPackage
  readonly task: TaskSchema<Fields>
  readonly endStates: ReadonlyArray<EndState>
  readonly budgets: Budgets
  /** How long its records are kept, unless a step sets its own: 7 days and the newest 10,000 runs by default. */
  readonly retention?: Retention
  /**
   * At most `limit` tasks in progress at once, or of each value of the field `per`: a lock held from a task's first step to
   * its end, such as one on each function that every workflow touching it goes through as a sub-workflow step.
   */
  readonly inProgress?: { readonly limit: number; readonly per?: keyof Fields["Type"] & string }
  /** The resources it depends on, by the name its steps' `access.resources` uses; the organization binds each. */
  readonly resources?: Resources
  /** Steps choose a group by name. Each choice identifies one declared resource and one exact model. */
  readonly modelGroups?: Groups
  /** What the workflow does, in words, shown at the top of its page; a compiled diagram's process documentation. */
  readonly description?: string
  readonly events: Events
  readonly steps: (step: StepBuilder<Fields["Type"], NoInfer<Groups>>) => Steps
  readonly lines: ReadonlyArray<LineDefinition<NoInfer<Steps>, NoInfer<Events>, NoInfer<EndState>>>
}): WorkflowDefinition<Fields, EndState, ServicesOfSteps<Steps>> => {
  const steps = input.steps(stepBuilder<Fields["Type"], Groups>())
  const modelGroups = modelGroupsOf(input.modelGroups ?? {})
  const runnableSteps: Record<string, RunnableStep<Fields["Type"], string, ServicesOfSteps<Steps>>> = {}
  const events: Array<GraphEvent> = Object.entries(input.events).map(([id, event]): GraphEvent =>
    event.kind === "timer"
      ? { id, kind: "timer", everyMs: event.everyMs, ...turnFieldsOf({ schema: input.task.fields, named: Option.fromUndefinedOr(event.fields) }) }
      : event.kind === "change"
        ? { id, kind: "change", field: event.field, ...(event.resumes !== undefined ? { resumes: event.resumes } : {}) }
        : event.kind === "list"
          ? { id, kind: "list", key: event.key, leftAs: event.leftAs }
          : { id, kind: event.kind, ...(event.source === undefined ? {} : { source: { resource: event.source.resource, eventTypes: [...event.source.eventTypes] } }) },
  )
  const graphSteps: Array<GraphStep> = Object.entries(steps).map(([id, step]): GraphStep => {
    const activity = step.activity === undefined ? {} : { activity: {
      title: step.activity.title,
      description: step.activity.description,
      ...(step.activity.effects === undefined ? {} : { effects: [...step.activity.effects] }),
      ...(step.activity.question === undefined ? {} : { question: step.activity.question }),
      ...(step.kind === "workflow" || step.activity?.kind === undefined ? {} : { kind: step.activity.kind }),
      ...(step.kind === "workflow" || step.activity?.classifiers === undefined ? {} : {
        classifiers: step.activity.classifiers.map(({ icon, name, kind }) => ({ icon, name, kind })),
      }),
    } }
    if (step.kind === "workflow") return { id, kind: "workflow", ...activity, endStates: [...step.endStates], workflow: step.workflow }
    const group = step.modelGroup !== undefined && Object.hasOwn(modelGroups, step.modelGroup) ? modelGroups[step.modelGroup] : undefined
    const resources = group === undefined ? step.access.resources
      : [...new Set([...group.choices.map(choice => choice.resource), ...(step.access.resources ?? [])])]
    runnableSteps[id] = resources === step.access.resources || resources === undefined
      ? step : { ...step, access: { ...step.access, resources } }
    const access: StepAccessGraph = {
      services: step.access.services.map((service) => service.key),
      ...(step.access.tasks !== undefined ? { tasks: { read: [...step.access.tasks.read], write: [...step.access.tasks.write] } } : {}),
      ...(resources !== undefined ? { resources: [...resources] } : {}),
    }
    return {
      id,
      kind: step.kind,
      ...(step.modelGroup === undefined ? {} : { modelGroup: step.modelGroup }),
      ...activity,
      ...(step.machine === undefined ? {} : {
        machine: {
          ...step.machine,
          command: [...step.machine.command],
          filesystems: step.machine.filesystems.map((mount) => ({ ...mount })),
          network: step.machine.network.kind === "addresses" ? {
            kind: "addresses", addresses: [...step.machine.network.addresses],
            ...(step.machine.network.ports === undefined ? {} : { ports: [...step.machine.network.ports] }),
          } : { ...step.machine.network },
        },
      }),
      endStates: [...step.endStates],
      access,
      ...(step.retries !== undefined ? { retries: { ...step.retries } } : {}),
      ...(step.inputsSettledBy !== undefined ? { inputsSettledBy: [...step.inputsSettledBy] } : {}),
      ...(step.syncs !== undefined ? { syncs: step.syncs } : {}),
      ...(step.retention !== undefined ? { retention: { ...step.retention } } : {}),
    }
  })
  const definition: WorkflowDefinition<Fields, EndState, ServicesOfSteps<Steps>> = {
    name: input.name,
    package: Option.fromNullishOr(input.package),
    task: input.task,
    endStates: input.endStates,
    runnableSteps,
    graph: {
      name: input.name,
      ...(input.title === undefined ? {} : { title: input.title }),
      endStates: [...input.endStates],
      events,
      steps: graphSteps,
      ...(Object.keys(modelGroups).length ? { modelGroups } : {}),
      lines: input.lines.map(({ from, to, limit }) => {
        const guard = "step" in from ? steps[from.step]?.outcomeLabels?.get(from.endState)
          : "event" in from ? input.events[from.event]?.title : undefined
        return {
          id: lineIdOf({ from, to }), from, to,
          ...(limit === undefined ? {} : { limit: { ...limit } }),
          ...(guard === undefined ? {} : { guard }),
        }
      }),
      budgets: input.budgets,
      ...(input.retention !== undefined ? { retention: { ...input.retention } } : {}),
      ...(input.inProgress !== undefined ? { inProgress: { ...input.inProgress } } : {}),
      // Left out when empty, so a workflow that depends on none keeps the graph, and so the version, it had.
      ...(input.resources !== undefined && Object.keys(input.resources).length > 0
        ? {
            resources: Object.fromEntries(
              Object.entries(input.resources).map(([name, { provider, type, permissions }]) => [
                name,
                { provider, type, ...(permissions !== undefined ? { permissions: [...permissions] } : {}) },
              ]),
            ),
          }
        : {}),
      // Left out when absent, so a workflow with none keeps the graph, and so the version, it had.
      ...(input.description !== undefined ? { description: input.description } : {}),
    },
  }
  const problems = [...modelGroupProblems(definition.graph, true), ...outcomeProblemsOf(definition.graph)]
  if (problems.length) throw new TypeError(problems.join("\n"))
  return definition
}
