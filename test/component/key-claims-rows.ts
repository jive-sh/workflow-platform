import { Option } from "effect";
import type { Id } from "../../component/_generated/dataModel";
import type { KeyClaim } from "../../src/definition/tasks";
import type { TaskAt } from "../../src/graph";
import type { Backend } from "./key-claims-fixture";

/* What a claim answers, and the keys a task lists as its own. */

export const HELD: KeyClaim = { kind: "held" };

export const heldBy = (taskId: string, at: TaskAt): KeyClaim => ({ kind: "heldByOther", taskId, at });

export const keysHeldBy = async (backend: Backend, task: Id<"tasks">): Promise<ReadonlyArray<string>> => {
  const maybeRow = Option.fromNullOr(await backend.run(({ db }) => db.get(task)));
  const maybeKeys = Option.flatMap(maybeRow, (row) => Option.fromUndefinedOr(row.claimedKeys));
  return Option.getOrElse(maybeKeys, () => []);
};
