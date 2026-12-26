import { Option, Record } from "effect";

/** Whether a flag that may be missing is there and set. */
export const isTrue = (maybeFlag: Option.Option<boolean>): boolean => Option.contains(maybeFlag, true);

/**
 * A field that a stored document or a reply leaves out when there is no value, to spread into the object: `{ [key]: value }`,
 * or no field. Convex would store or send an Option itself as an object.
 */
export const optionalField = <Key extends string, Value>(key: Key, maybeValue: Option.Option<Value>) =>
  Option.match(maybeValue, { onNone: () => ({}), onSome: (value) => Record.singleton(key, value) });
