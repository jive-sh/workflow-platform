import { type FunctionHandle, makeFunctionReference } from "convex/server";

/** A hook is a function handle the workforce created at registration, which Convex stores as a plain string, or a function's name. */
const isFunctionHandle = (hook: string): hook is FunctionHandle<"mutation"> => hook.startsWith("function://");
const isActionFunctionHandle = (hook: string): hook is FunctionHandle<"action"> => hook.startsWith("function://");

/** What the scheduler runs for a mutation hook. */
export const mutationHookReference = (hook: string) => (isFunctionHandle(hook) ? hook : makeFunctionReference<"mutation">(hook));

/** What the scheduler runs for an action hook. */
export const actionHookReference = (hook: string) => (isActionFunctionHandle(hook) ? hook : makeFunctionReference<"action">(hook));
