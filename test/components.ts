import type { FunctionReference } from "convex/server";
import { Option, Predicate } from "effect";
import type { ComponentApi } from "../component/_generated/component";

/** The compute connector's three functions for workflow machines, which only the launcher calls. */
interface ComputeConnector {
  readonly workers: Readonly<Record<"createBound" | "getBound" | "removeBound", FunctionReference<"action", "internal">>>;
}

/** A reference to a component answers every name it is asked for, so there is nothing in it to check. */
const isWorkflow = (value: object): value is ComponentApi => Predicate.isNotNullish(value);
const isConnector = (value: object): value is ComputeConnector => Predicate.isNotNullish(value);

const named = (components: Readonly<Record<string, object>>, name: string) => Option.fromUndefinedOr(components[name]);

/** The installed workflow of this name. */
export const workflowOf = (components: Readonly<Record<string, object>>, name: string) => Option.getOrThrow(Option.filter(named(components, name), isWorkflow));
/** The installed compute connector of this name. */
export const connectorOf = (components: Readonly<Record<string, object>>, name: string) =>
  Option.getOrThrow(Option.filter(named(components, name), isConnector));
