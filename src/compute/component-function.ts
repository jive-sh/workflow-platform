import type { DefaultFunctionArgs, FunctionReference, FunctionType } from "convex/server";
import { Option, Predicate, pipe } from "effect";

/** A function of a mounted connector component, as the host calls it. */
export type ComponentFunction<Type extends FunctionType> = FunctionReference<Type, "internal", DefaultFunctionArgs, unknown>;

const isComponentFunction = <Type extends FunctionType>(value: unknown): value is ComponentFunction<Type> => Predicate.isNotNullish(value);

// Convex's `components` proxy answers any property that is read from it without reporting `in`, so read directly.
const read = (value: unknown, name: string): Option.Option<unknown> => (Predicate.isObject(value) ? Option.fromNullishOr(value[name]) : Option.none());

/**
 * A function of the component mounted as `mount`, or none where the app has no such component, module or function.
 */
export const findComponentFunction = <Type extends FunctionType>(
  components: Readonly<Record<string, object>>,
  at: { readonly mount: string; readonly module: string; readonly name: string },
): Option.Option<ComponentFunction<Type>> =>
  pipe(
    read(components, at.mount),
    Option.flatMap((component) => read(component, at.module)),
    Option.flatMap((module) => read(module, at.name)),
    Option.filter(isComponentFunction<Type>),
  );

/** `findComponentFunction` for a function every mounted compute connector must expose. */
export const componentFunction = <Type extends FunctionType>(
  components: Readonly<Record<string, object>>,
  at: { readonly mount: string; readonly module: string; readonly name: string },
): ComponentFunction<Type> =>
  Option.getOrThrowWith(
    findComponentFunction<Type>(components, at),
    () => new Error(`the connector ${at.mount} has no ${at.module}:${at.name}; convex.config.ts installs it with installConnectors`),
  );
