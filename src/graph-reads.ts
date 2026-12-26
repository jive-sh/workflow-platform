import { Option, Record } from "effect";
import type { GraphStep, ResourceDeclaration, WorkflowGraph } from "./graph";

/**
 * Reads of a stored graph's fields that may be missing. The graph keeps the shape it is stored and sent in, so each field
 * becomes an Option where it is read.
 */

/** The resources a step's access names, in its order. */
export const resourcesOf = (step: GraphStep): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(step.access), (access) => Option.fromUndefinedOr(access.resources)),
    () => [],
  );

/** The services a step's access names, by key. */
export const servicesOf = (step: GraphStep): ReadonlyArray<string> =>
  Option.match(Option.fromUndefinedOr(step.access), { onNone: () => [], onSome: (access) => access.services });

/** The resource a workflow declares under a name. */
export const declaredResource = (graph: Pick<WorkflowGraph, "resources">, name: string): Option.Option<ResourceDeclaration> =>
  Option.flatMap(Option.fromUndefinedOr(graph.resources), Record.get(name));

/** Whether a declaration lists this permission. */
export const permits = (declaration: ResourceDeclaration, permission: string): boolean =>
  Option.exists(Option.fromUndefinedOr(declaration.permissions), (permissions) => permissions.includes(permission));

/** Whether a declaration is of this provider's type and lists this permission. */
export const allows = (declaration: ResourceDeclaration, needed: { readonly provider: string; readonly type: string; readonly permission: string }): boolean =>
  declaration.provider === needed.provider && declaration.type === needed.type && permits(declaration, needed.permission);

/** The model group a step selects, by the name its workflow declares it under; none when it selects none or an undeclared one. */
export const modelGroupOf = (graph: Pick<WorkflowGraph, "modelGroups">, step: GraphStep) =>
  Option.flatMap(Option.all([Option.fromUndefinedOr(graph.modelGroups), Option.fromUndefinedOr(step.modelGroup)]), ([groups, name]) =>
    Record.get(groups, name),
  );

/** Whether a step is drawn as a decision, which a classifier makes. */
export const isDecision = (step: GraphStep): boolean =>
  Option.contains(
    Option.flatMap(Option.fromUndefinedOr(step.activity), (activity) => Option.fromUndefinedOr(activity.kind)),
    "decision",
  );
