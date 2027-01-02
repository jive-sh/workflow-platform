import { type Infer, v } from "convex/values";
import { Option, Record } from "effect";
import type { ResourceDeclaration, WorkflowGraph } from "./graph";
import type { Immutable } from "./immutable";
import { modelGroupOf, resourcesOf } from "./graph-reads";
import { optionalField } from "./optional-field";

const interfaces = {
  agent: { provider: "agentic", type: "generative-inference" },
  decision: { provider: "classifier", type: "classifier" },
} as const;

export type ModelGroupKind = keyof typeof interfaces;

/** Whether a resource is a model of either kind: its calls spend on a model, as a generation or a classification. Pure. */
export const isModelResource = (resource: Pick<ResourceDeclaration, "provider" | "type">): boolean =>
  Object.values(interfaces).some((model) => model.provider === resource.provider && model.type === resource.type);

/** A resource is a workflow-local declaration. Its organization supplies the connector account. */
export interface ModelChoice<Resource extends string = string> {
  readonly resource: Resource;
  readonly model: string;
}

/** What a workflow declares of its resources, as its graph stores it. */
export type DeclaredResources = Readonly<Record<string, Immutable<ResourceDeclaration>>>;

// Resolve literal declarations statically. Dynamic resource manifests are checked again on the graph.
type ResourceFor<Resources extends DeclaredResources, Kind extends ModelGroupKind> = {
  [Id in keyof Resources & string]: (typeof interfaces)[Kind] extends Pick<Resources[Id], "provider" | "type"> ? Id : never;
}[keyof Resources & string];

/** What a workflow declares of a model group, as its graph stores it: with a `title` where the group has one. */
export type ModelGroup<Resources extends DeclaredResources = DeclaredResources> = {
  [Kind in ModelGroupKind]: Immutable<Omit<Infer<typeof modelGroupValidator>, "kind" | "choices">> & {
    readonly kind: Kind;
    readonly choices: readonly [ModelChoice<ResourceFor<Resources, Kind>>, ...ModelChoice<ResourceFor<Resources, Kind>>[]];
  };
}[ModelGroupKind];

export type ModelGroups<Resources extends DeclaredResources = DeclaredResources> = Readonly<Record<string, ModelGroup<Resources>>>;

export type GroupName<Groups extends ModelGroups, Kind extends ModelGroupKind> = {
  [Name in keyof Groups & string]: Groups[Name] extends { readonly kind: Kind } ? Name : never;
}[keyof Groups & string];

export const modelGroupValidator = v.object({
  kind: v.union(v.literal("agent"), v.literal("decision")),
  title: v.optional(v.string()),
  choices: v.array(v.object({ resource: v.string(), model: v.string() })),
});
export const modelGroupsValidator = v.record(v.string(), modelGroupValidator);

/** Omit unrelated metadata, including connector-specific configuration, from the stored declaration. */
export const modelGroupsOf = (groups: ModelGroups): NonNullable<WorkflowGraph["modelGroups"]> =>
  Object.fromEntries(
    Object.entries(groups).map(([id, group]) => [
      id,
      {
        kind: group.kind,
        ...optionalField("title", Option.fromUndefinedOr(group.title)),
        choices: group.choices.map(({ resource, model }) => ({ resource, model })),
      },
    ]),
  );

/** A problem names the step it is in, the group it is about, or both. */
export interface ModelGroupDeclarationProblem {
  readonly maybeStep: Option.Option<string>;
  readonly maybeGroup: Option.Option<string>;
  readonly message: string;
}

/** The compiler knows the step assignments before the workflow builder projects their grants. */
export const modelGroupDeclarationProblems = (input: {
  readonly resources: DeclaredResources;
  readonly modelGroups: Readonly<
    Record<
      string,
      {
        readonly kind: string;
        readonly maybeTitle: Option.Option<string>;
        readonly choices: readonly ModelChoice[];
      }
    >
  >;
  readonly steps: readonly {
    readonly id: string;
    readonly kind: string;
    /** Who its activity says does the work, where it isn't the step's code: `decision` or `human`. */
    readonly maybeActivityKind: Option.Option<string>;
    readonly maybeModelGroup: Option.Option<string>;
  }[];
}): readonly ModelGroupDeclarationProblem[] => {
  const problems: ModelGroupDeclarationProblem[] = [];
  const { modelGroups: groups, resources } = input;
  for (const [id, group] of Object.entries(groups)) {
    const report = (message: string) => problems.push({ maybeStep: Option.none(), maybeGroup: Option.some(id), message: `model group ${id} ${message}` });
    if (!id.trim()) report("needs a nonempty name");
    if (Option.exists(group.maybeTitle, (title) => !title.trim())) report("has a blank title");
    if (group.kind !== "agent" && group.kind !== "decision") {
      report(`has unknown kind ${group.kind}`);
      continue;
    }
    if (!group.choices.length) report("must contain at least one choice");
    const expected = interfaces[group.kind];
    const seen = new Set<string>();
    for (const { resource, model } of group.choices) {
      const isDeclared = Option.exists(
        Record.get<string, DeclaredResources[string]>(resources, resource),
        ({ provider, type }) => provider === expected.provider && type === expected.type,
      );
      if (!isDeclared) {
        report(`requires ${resource} to be a declared ${expected.provider}/${expected.type} resource`);
      }
      if (!model.trim()) report(`must name a model for ${resource}`);
      const pair = JSON.stringify([resource, model]);
      if (seen.has(pair)) report(`lists ${model} on ${resource} twice`);
      seen.add(pair);
    }
  }
  for (const step of input.steps) {
    const { maybeModelGroup: maybeGroup, maybeActivityKind } = step;
    const report = (message: string) => problems.push({ maybeStep: Option.some(step.id), maybeGroup, message });
    const isDecision = step.kind === "decision" || Option.contains(maybeActivityKind, "decision");
    if (step.kind !== "agent" && !isDecision) {
      if (Option.isSome(maybeGroup)) report(`step ${step.id} cannot select a model group`);
      continue;
    }
    const kind = step.kind === "agent" ? "agent" : "decision";
    if (step.kind === "agent" && Option.isSome(maybeActivityKind)) report(`agent step ${step.id} cannot also be ${maybeActivityKind.value}`);
    const maybeDeclared = Option.flatMap(maybeGroup, (id) => Record.get<string, { readonly kind: string }>(groups, id));
    if (!Option.exists(maybeDeclared, (group) => group.kind === kind)) {
      report(`${kind} step ${step.id} requires a declared ${kind} model group`);
    }
  }
  return problems;
};

/** New declarations must name a group. Legacy graphs have neither model groups nor step references. */
export const modelGroupProblems = (graph: WorkflowGraph, requireGroups = false): string[] => {
  const usesGroups =
    Option.isSome(Option.fromUndefinedOr(graph.modelGroups)) || graph.steps.some((step) => Option.isSome(Option.fromUndefinedOr(step.modelGroup)));
  if (!requireGroups && !usesGroups) return [];
  const declarations = {
    resources: Option.getOrElse(Option.fromUndefinedOr(graph.resources), () => ({})),
    modelGroups: Record.map(
      Option.getOrElse(Option.fromUndefinedOr(graph.modelGroups), () => ({})),
      (group) => ({
        kind: group.kind,
        maybeTitle: Option.fromUndefinedOr(group.title),
        choices: group.choices,
      }),
    ),
    steps: graph.steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      maybeModelGroup: Option.fromUndefinedOr(step.modelGroup),
      maybeActivityKind: Option.flatMap(Option.fromUndefinedOr(step.activity), (activity) => Option.fromUndefinedOr(activity.kind)),
    })),
  };
  const problems = modelGroupDeclarationProblems(declarations).map((problem) => problem.message);
  for (const step of graph.steps) {
    const granted = new Set(resourcesOf(step));
    for (const { resource } of Option.match(modelGroupOf(graph, step), { onNone: () => [], onSome: ({ choices }) => choices })) {
      if (!granted.has(resource)) problems.push(`step ${step.id} lacks access to model resource ${resource}`);
    }
  }
  return problems;
};
