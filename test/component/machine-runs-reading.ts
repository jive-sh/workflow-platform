import { Option } from "effect";
import type { Launch } from "../../src";
import type { fixture } from "./machine-runs-fixture";

/* What the machine-contract tests read of a launch, and how they start one. */

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Starts one machine: a task arrives, and the next wake claims it and creates its machine. */
export const started = async (f: Fixture): Promise<Launch> => {
  await f.enqueue();
  await f.minute();
  return await f.row();
};
export const has = (row: Launch, key: keyof Launch): boolean => Option.isSome(Option.fromNullishOr(row[key]));
/** A launch's field, or "absent" where it has none. */
export const field = <Key extends keyof Launch>(row: Launch, key: Key): NonNullable<Launch[Key]> | "absent" => {
  return Option.getOrElse(Option.fromNullishOr(row[key]), () => "absent" as const);
};
/** How long after `now` a launch's removal is due, to the second: the launcher's clock moves on while it runs. */
export const dueIn = (row: Launch, now: number): number => Math.floor((Number(field(row, "removalDueAt")) - now) / 1000) * 1000;
