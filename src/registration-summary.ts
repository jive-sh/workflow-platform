import { type Infer, v } from "convex/values";
import { Option, Predicate } from "effect";
import {
  budgetNameValidator,
  budgetOfStepKind,
  budgetsValidator,
  findEntryStep,
  fnv1aHexOf,
  lineFrom,
  placeAtEndOf,
  type WorkflowGraph,
  workflowPackageValidator,
} from "./graph";
import { optionalField } from "./optional-field";

/**
 * A WORKFLOW'S REGISTRATION WITHOUT ITS GRAPH: what a caller that only decides whether to ask anything of a workflow
 * reads, so it never reads the graph, which is most of a workflow's row. The component keeps it as a copy of the
 * `workflows` row, written with the row in the same transaction (`writeWorkflowRow`), and answers it from the row where
 * there is no copy yet (`workflows.registrationSummary`). `take` and the claims read the row itself, so a stale copy can only
 * make someone ask in vain or wait until the next registration rewrites it, never start work a pause or a budget forbids.
 */
export const registrationSummaryValidator = v.object({
  /** `graphHashOf` the graph the workflow is registered with. */
  graphHash: v.string(),
  budgets: budgetsValidator,
  paused: v.boolean(),
  /** The package the last registration said the workflow comes from; absent when it named none. */
  package: v.optional(workflowPackageValidator),
});
export type RegistrationSummary = Infer<typeof registrationSummaryValidator>;

/**
 * WHAT THE OVERVIEW SHOWS OF A REGISTRATION, WITHOUT ITS GRAPH: what an organization's list of its workflows reads
 * (`workflows.overview`), so it reads no graph while the graph registered is the one installed. The component keeps it as a
 * second copy of the `workflows` row, written with the row and its summary in the same transaction (`writeWorkflowRow`). It
 * is a table of its own, never more fields on `registrationSummaries`: Convex refuses to deploy a schema that a stored
 * document doesn't match, and 6.13.0's schema for the summaries has none of these fields, while an earlier release's schema
 * leaves a table it doesn't list unchecked. Where there is no copy yet, or its graph hash isn't the installed graph's, the
 * row is read.
 */
export const registrationOverviewValidator = v.object({
  /** `graphHashOf` the graph the workflow is registered with. */
  graphHash: v.string(),
  /** `versionOf` that graph: a hash of its JSON in the order its keys were given, so no `graphHashOf`. */
  version: v.string(),
  budgets: budgetsValidator,
  /** The run limit an owner set over the graph's own (`setRunLimit`); absent when there is none. */
  runLimit: v.optional(v.number()),
  /** The package the last registration said the workflow comes from; absent when it named none. */
  package: v.optional(workflowPackageValidator),
});
export type RegistrationOverview = Infer<typeof registrationOverviewValidator>;

/** A value with every object's keys sorted and no field without a value, which Convex doesn't store either. */
const withSortedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withSortedKeys);
  if (!Predicate.isObject(value)) return value;
  const sorted: Array<readonly [string, unknown]> = [];
  for (const key of Object.keys(value).sort()) {
    const maybeField = Option.fromUndefinedOr(value[key]);
    if (Option.isSome(maybeField)) sorted.push([key, withSortedKeys(maybeField.value)]);
  }
  return Object.fromEntries(sorted);
};

/**
 * The hash of any Convex value's JSON with sorted keys (`fnv1aHexOf`, as `versionOf` hashes a graph): `graphHashOf` for a
 * graph, and for a test's stand-in of one.
 */
export const hashOf = (value: unknown): string => fnv1aHexOf(JSON.stringify(withSortedKeys(value)));

/**
 * The hash a graph is known by on both sides of the component: of its JSON with sorted keys, so the app's definition and
 * the graph the component stored have the same hash whatever order their keys are in. `versionOf` is no such hash.
 */
export const graphHashOf = (graph: WorkflowGraph): string => hashOf(graph);

/**
 * WHERE A TIMER'S TURN ENTERS ITS WORKFLOW, WITHOUT ITS GRAPH: the first step a turn's task would enter, the place an
 * earlier turn waits to be taken in front of it, and the budget that step takes. It is all of the graph that deciding
 * whether a turn can progress reads (`whyTimerTurnCannotProgress`), so a turn that can't reads no graph.
 */
export const timerEntryValidator = v.object({
  step: v.string(),
  /** The place at the end of the timer's line, where a turn's task waits; absent when no line leaves the timer. */
  waitsAt: v.optional(v.string()),
  budget: budgetNameValidator,
});
export type TimerEntry = Infer<typeof timerEntryValidator>;

/** Where a timer's turn enters its workflow's graph; none when no step takes its tasks. */
export const timerEntryOf = (graph: WorkflowGraph, event: string): Option.Option<TimerEntry> =>
  Option.map(findEntryStep(graph, event), (step) => ({
    step: step.id,
    ...optionalField("waitsAt", Option.map(lineFrom(graph, { event }), placeAtEndOf)),
    budget: budgetOfStepKind(step.kind),
  }));

/** A timer of a registration: its event, how often it fires, and where its turn enters (`timerEntryOf`). */
export const registeredTimerValidator = v.object({ event: v.string(), everyMs: v.number(), entry: v.optional(timerEntryValidator) });
export type RegisteredTimer = Infer<typeof registeredTimerValidator>;

/** The timers of a graph, as a registration keeps them. */
export const registeredTimersOf = (graph: WorkflowGraph): ReadonlyArray<RegisteredTimer> =>
  graph.events.flatMap((event) =>
    event.kind === "timer" ? [{ event: event.id, everyMs: event.everyMs, ...optionalField("entry", timerEntryOf(graph, event.id)) }] : [],
  );

/**
 * WHAT A TIMER'S TICK READS OF A REGISTRATION, WITHOUT ITS GRAPH: the generation its ticks carry, its timers, and its next
 * retention pass. The component keeps it as a third copy of the `workflows` row, written with the row in the same
 * transaction (`writeWorkflowRow`), in a table of its own: `timerGeneration` and `pruning` change at every start of the
 * timers and every retention pass, and the live queries that read the other two copies would run again for each. Nothing
 * live reads this one.
 *
 * `pruning` tells a copy an older release left behind from the current one. An older release, which knows no such copy,
 * writes the row alone, and it starts the timers again (a new generation) or removes the workflow only by cancelling the
 * row's retention pass; a pass that ran left no pending pass either. So a copy is the row's for as long as the pass it
 * names is still to run, and a tick that finds it otherwise reads the row (`ConvexWorkflowStore.findTimer`).
 */
export const registrationTimersValidator = v.object({
  timerGeneration: v.number(),
  pruning: v.optional(v.id("_scheduled_functions")),
  timers: v.array(registeredTimerValidator),
});
export type RegistrationTimers = Infer<typeof registrationTimersValidator>;
