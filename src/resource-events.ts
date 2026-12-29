import { v, type Infer } from "convex/values";
import { Option, Record } from "effect";
import type { ResourceDeclaration, WorkflowGraph } from "./graph";

/**
 * Typed event emitted by a resource provider connector (for example, a GitHub webhook delivered through a git-host
 * connector) that may start a task on a workflow's sourced start event.
 */
export interface ResourceEventEnvelope {
  readonly provider: string;
  readonly resourceType: string;
  readonly instance: string;
  readonly eventType: string;
  readonly eventId: string;
  readonly occurredAt: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

export const resourceEventEnvelopeValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  instance: v.string(),
  eventType: v.string(),
  eventId: v.string(),
  occurredAt: v.number(),
  payload: v.record(v.string(), v.any()),
});

/**
 * Optional pure mapper from an incoming resource provider event to raw task fields for a workflow's start event.
 * Returning `Option.none()` intentionally ignores the event (no task is created and no delivery receipt is recorded).
 * Returning `Option.some(rawFields)` decodes `rawFields` against the workflow's task schema and starts a task.
 */
export type ResourceEventMapper = (event: ResourceEventEnvelope) => Option.Option<Readonly<Record<string, unknown>>>;

/** Result of atomically delivering a resource event to a workflow component. */
export const componentDeliverResourceEventResultValidator = v.union(
  v.object({ status: v.literal("started"), taskId: v.string() }),
  v.object({ status: v.literal("duplicate"), taskId: v.string() }),
);
export type ComponentDeliverResourceEventResult = Infer<typeof componentDeliverResourceEventResultValidator>;

/** Result of delivering a resource event through an organization's `workflowFunctions.deliverResourceEvent`. */
export const deliverResourceEventResultValidator = v.union(
  v.object({ status: v.literal("started"), taskId: v.string() }),
  v.object({ status: v.literal("duplicate"), taskId: v.string() }),
  v.object({ status: v.literal("ignored") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
export type DeliverResourceEventResult = Infer<typeof deliverResourceEventResultValidator>;

export type ResourceEventFilter =
  { readonly resourceType: string; readonly eventType: string } | { readonly provider: string; readonly resourceType: string; readonly eventType: string };

export interface MatchingResourceStartEvent {
  readonly workflow: string;
  readonly event: string;
  readonly resource: string;
  readonly maybeDeclaredResource: Option.Option<ResourceDeclaration>;
}

/**
 * Finds every sourced `task` or `request` start event across `workflows` that matches a resource event's
 * `(resourceType, eventType)` (and optional `provider`).
 *
 * When `event.source.resource` names a resource declared in `workflow.graph.resources`, matching checks
 * `declared.type === resourceType` (and `declared.provider === provider` when `provider` is given).
 * Otherwise it falls back to matching `event.source.resource` directly against `resourceType` (or
 * `${provider}.${resourceType}` when `provider` is given).
 */
export const matchingResourceStartEvents = (
  workflows: ReadonlyArray<{ readonly name: string; readonly graph: WorkflowGraph }>,
  filter: ResourceEventFilter,
): ReadonlyArray<MatchingResourceStartEvent> => {
  const maybeProvider = "provider" in filter ? Option.some(filter.provider) : Option.none<string>();
  const matches: Array<MatchingResourceStartEvent> = [];
  for (const workflow of workflows) {
    const maybeResources = Option.fromUndefinedOr(workflow.graph.resources);
    for (const event of workflow.graph.events) {
      if (event.kind !== "task" && event.kind !== "request") continue;
      const maybeSource = Option.fromUndefinedOr(event.source);
      if (Option.isNone(maybeSource)) continue;
      const source = maybeSource.value;
      if (!source.eventTypes.includes(filter.eventType)) continue;
      const maybeDeclared = Option.flatMap(maybeResources, (resources) => Record.get(resources, source.resource));
      const resourceMatches = Option.match(maybeDeclared, {
        onSome: (declared) =>
          declared.type === filter.resourceType && Option.match(maybeProvider, { onNone: () => true, onSome: (provider) => declared.provider === provider }),
        onNone: () =>
          source.resource === filter.resourceType || Option.exists(maybeProvider, (provider) => source.resource === `${provider}.${filter.resourceType}`),
      });
      if (!resourceMatches) continue;
      matches.push({
        workflow: workflow.name,
        event: event.id,
        resource: source.resource,
        maybeDeclaredResource: maybeDeclared,
      });
    }
  }
  return matches;
};
