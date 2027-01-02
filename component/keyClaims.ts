import { Option } from "effect";
import type { Doc } from "./_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "./_generated/server";

/**
 * KEY CLAIMS: the task that holds each key a step claimed (`tasks.claimKey`). A key has one row, found by its workflow and
 * key, and its task lists it in `claimedKeys`: a task that holds no key is deleted with no read of this table.
 */

/** How many rows a workflow's removal deletes per read, as it deletes its other records. */
const REMOVED_PER_READ = 256;

/** The row of one key of a workflow, if any task holds it. */
export const findKeyClaim = async (db: DatabaseReader, input: { readonly workflow: string; readonly key: string }): Promise<Option.Option<Doc<"keyClaims">>> =>
  Option.fromNullOr(
    await db
      .query("keyClaims")
      .withIndex("by_key", (q) => q.eq("workflow", input.workflow).eq("key", input.key))
      .unique(),
  );

/** The keys a task holds, as its row lists them. Pure. */
export const claimedKeysOf = (task: Doc<"tasks">): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(task.claimedKeys), () => []);

/** Takes `key` off the keys `task` holds, on its row. */
export const dropClaimedKey = async (db: DatabaseWriter, input: { readonly task: Doc<"tasks">; readonly key: string }): Promise<void> => {
  await db.patch(input.task._id, { claimedKeys: claimedKeysOf(input.task).filter((key) => key !== input.key) });
};

/**
 * Deletes the claims a task about to be deleted holds: the row of each key it lists, where that row still names it. One
 * read per key it holds, and none for a task that holds none.
 */
export const deleteKeyClaimsOf = async (db: DatabaseWriter, task: Doc<"tasks">): Promise<void> => {
  for (const key of claimedKeysOf(task)) {
    const maybeOwn = Option.filter(await findKeyClaim(db, { workflow: task.workflow, key }), (claim) => claim.task === task._id);
    if (Option.isSome(maybeOwn)) await db.delete(maybeOwn.value._id);
  }
};

/** Deletes every claim of a workflow being removed, a batch per read. */
export const deleteKeyClaimsOfWorkflow = async (db: DatabaseWriter, workflow: string): Promise<void> => {
  for (;;) {
    const claims = await db
      .query("keyClaims")
      .withIndex("by_key", (q) => q.eq("workflow", workflow))
      .take(REMOVED_PER_READ);
    if (claims.length === 0) return;
    for (const claim of claims) await db.delete(claim._id);
  }
};

/** Writes that `task` holds `key` now: the key's row, new or passed on, and the task's own list. */
export const recordKeyClaim = async (
  db: DatabaseWriter,
  input: { readonly task: Doc<"tasks">; readonly key: string; readonly maybeClaim: Option.Option<Doc<"keyClaims">> },
): Promise<void> => {
  const { task, key } = input;
  if (Option.isSome(input.maybeClaim)) await db.patch(input.maybeClaim.value._id, { task: task._id });
  else await db.insert("keyClaims", { workflow: task.workflow, key, task: task._id });
  await db.patch(task._id, { claimedKeys: [...claimedKeysOf(task), key] });
};
