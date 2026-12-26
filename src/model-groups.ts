import { v } from "convex/values"
import { Option, Record } from "effect"
import type { ResourceDeclaration, WorkflowGraph } from "./graph"
import { modelGroupOf, resourcesOf } from "./graph-reads"
import { optionalField } from "./optional-field"

const interfaces = {
  agent: { provider: "agentic", type: "generative-inference" },
  decision: { provider: "classifier", type: "classifier" },
} as const

export type ModelGroupKind = keyof typeof interfaces

/** A resource is a workflow-local declaration. Its organization supplies the connector account. */
export interface ModelChoice<Resource extends string = string> {
  readonly resource: Resource
  readonly model: string
}

export type DeclaredResources = Readonly<Record<string, Pick<ResourceDeclaration, "provider" | "type"> & {
  readonly permissions?: readonly string[]
}>>

// Resolve literal declarations statically. Dynamic resource manifests are checked again on the graph.
type ResourceFor<Resources extends DeclaredResources, Kind extends ModelGroupKind> = {
  [Id in keyof Resources & string]: (typeof interfaces)[Kind] extends Pick<Resources[Id], "provider" | "type"> ? Id : never
}[keyof Resources & string]

export type ModelGroup<Resources extends DeclaredResources = DeclaredResources> = {
  [Kind in ModelGroupKind]: {
    readonly kind: Kind
    readonly title?: string
    readonly choices: readonly [ModelChoice<ResourceFor<Resources, Kind>>, ...ModelChoice<ResourceFor<Resources, Kind>>[]]
  }
}[ModelGroupKind]

export type ModelGroups<Resources extends DeclaredResources = DeclaredResources> = Readonly<Record<string, ModelGroup<Resources>>>

export type GroupName<Groups extends ModelGroups, Kind extends ModelGroupKind> = {
  [Name in keyof Groups & string]: Groups[Name] extends { readonly kind: Kind } ? Name : never
}[keyof Groups & string]

export const modelGroupsValidator = v.record(v.string(), v.object({
  kind: v.union(v.literal("agent"), v.literal("decision")),
  title: v.optional(v.string()),
  choices: v.array(v.object({ resource: v.string(), model: v.string() })),
}))

/** Omit unrelated metadata, including connector-specific configuration, from the stored declaration. */
export const modelGroupsOf = (groups: ModelGroups): NonNullable<WorkflowGraph["modelGroups"]> =>
  Object.fromEntries(Object.entries(groups).map(([id, group]) => [id, {
    kind: group.kind,
    ...optionalField("title", Option.fromUndefinedOr(group.title)),
    choices: group.choices.map(({ resource, model }) => ({ resource, model })),
  }]))

export interface ModelGroupDeclarationProblem {
  readonly step?: string
  readonly group?: string
  readonly message: string
}

/** The compiler knows the step assignments before the workflow builder projects their grants. */
export const modelGroupDeclarationProblems = (input: {
  readonly resources?: DeclaredResources
  readonly modelGroups?: Readonly<Record<string, {
    readonly kind: string
    readonly title?: string
    readonly choices: readonly ModelChoice[]
  }>>
  readonly steps: readonly {
    readonly id: string
    readonly kind: string
    readonly activity?: { readonly kind?: string }
    readonly modelGroup?: string
  }[]
}): readonly ModelGroupDeclarationProblem[] => {
  const problems: ModelGroupDeclarationProblem[] = []
  const groups = Option.getOrElse(Option.fromUndefinedOr(input.modelGroups), () => ({}))
  const resources = Option.getOrElse(Option.fromUndefinedOr(input.resources), () => ({}))
  for (const [id, group] of Object.entries(groups)) {
    const report = (message: string) => problems.push({ group: id, message: `model group ${id} ${message}` })
    if (!id.trim()) report("needs a nonempty name")
    if (Option.exists(Option.fromUndefinedOr(group.title), (title) => !title.trim())) report("has a blank title")
    if (group.kind !== "agent" && group.kind !== "decision") {
      report(`has unknown kind ${group.kind}`)
      continue
    }
    if (!group.choices.length) report("must contain at least one choice")
    const expected = interfaces[group.kind]
    const seen = new Set<string>()
    for (const { resource, model } of group.choices) {
      const isDeclared = Option.exists(Record.get<string, DeclaredResources[string]>(resources, resource), ({ provider, type }) => provider === expected.provider && type === expected.type)
      if (!isDeclared) {
        report(`requires ${resource} to be a declared ${expected.provider}/${expected.type} resource`)
      }
      if (!model.trim()) report(`must name a model for ${resource}`)
      const pair = JSON.stringify([resource, model])
      if (seen.has(pair)) report(`lists ${model} on ${resource} twice`)
      seen.add(pair)
    }
  }
  for (const step of input.steps) {
    const maybeGroup = Option.fromUndefinedOr(step.modelGroup)
    const maybeActivityKind = Option.flatMap(Option.fromUndefinedOr(step.activity), (activity) => Option.fromUndefinedOr(activity.kind))
    const report = (message: string) => problems.push({ step: step.id, ...optionalField("group", maybeGroup), message })
    const isDecision = step.kind === "decision" || Option.contains(maybeActivityKind, "decision")
    if (step.kind !== "agent" && !isDecision) {
      if (Option.isSome(maybeGroup)) report(`step ${step.id} cannot select a model group`)
      continue
    }
    const kind = step.kind === "agent" ? "agent" : "decision"
    if (step.kind === "agent" && Option.isSome(maybeActivityKind)) report(`agent step ${step.id} cannot also be ${maybeActivityKind.value}`)
    const maybeDeclared = Option.flatMap(maybeGroup, (id) => Record.get<string, { readonly kind: string }>(groups, id))
    if (!Option.exists(maybeDeclared, (group) => group.kind === kind)) {
      report(`${kind} step ${step.id} requires a declared ${kind} model group`)
    }
  }
  return problems
}

/** New declarations must name a group. Legacy graphs have neither model groups nor step references. */
export const modelGroupProblems = (graph: WorkflowGraph, requireGroups = false): string[] => {
  const usesGroups = Option.isSome(Option.fromUndefinedOr(graph.modelGroups)) || graph.steps.some((step) => Option.isSome(Option.fromUndefinedOr(step.modelGroup)))
  if (!requireGroups && !usesGroups) return []
  const problems = modelGroupDeclarationProblems(graph).map(problem => problem.message)
  for (const step of graph.steps) {
    const granted = new Set(resourcesOf(step))
    for (const { resource } of Option.match(modelGroupOf(graph, step), { onNone: () => [], onSome: ({ choices }) => choices })) {
      if (!granted.has(resource)) problems.push(`step ${step.id} lacks access to model resource ${resource}`)
    }
  }
  return problems
}
