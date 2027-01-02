import { Option, Record } from "effect";

/** Variables the platform gives its own processes, such as the machine's session token: no program the worker starts needs them. */
const isPlatformVariable = (name: string): boolean => name.startsWith("JIVE_");

/**
 * The environment the worker starts a program of its own with (git, `flock`): its own, without the platform's variables,
 * whichever way the session reached it.
 */
export const programEnvironment = (): Readonly<Record<string, string>> =>
  Record.filter(Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)), (_value, name) => !isPlatformVariable(name));
