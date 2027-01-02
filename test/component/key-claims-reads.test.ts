import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import { deleteKeyClaimsOf } from "../../component/keyClaims";
import { claimKeyFor } from "../../component/tasks";
import { found } from "../present";
import type { Read } from "../reads";
import { counting, tablesOf } from "./key-claims-counting";
import { claimsOf, KEY, running, start, WORKFLOW } from "./key-claims-fixture";
import { HELD, heldBy } from "./key-claims-rows";

/* A claim reads a fixed few rows, and deleting a task that holds no key reads nothing more. */

afterEach(() => {
  setSystemTime();
});

describe("the reads of", () => {
  test("a claim are a fixed few, however many tasks and claims the workflow has", async () => {
    const backend = await start();
    const first = await running(backend);
    const second = await running(backend);
    for (const n of Array.from({ length: 20 }, (_, index) => index)) {
      const task = await backend.mutation(api.tasks.create, { workflow: WORKFLOW, fields: {} });
      await backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task, key: `other-${n}`, takeOverFrom: [] });
    }
    const measured = (task: string) =>
      backend.run(async (ctx) => {
        const reads: Array<Read> = [];
        const gets = { count: 0 };
        const answer = await claimKeyFor(counting(ctx.db, reads, gets), { workflow: WORKFLOW, task, key: KEY, takeOverFrom: ["failed"] });
        return { answer, reads: tablesOf(reads), gets: gets.count };
      });
    const registration = { table: "workflows", documents: 1 };
    const keyRow = { table: "keyClaims", documents: 1 };
    expect(await measured(first.task)).toEqual({ answer: HELD, reads: [registration, { table: "keyClaims", documents: 0 }], gets: 1 });
    expect(await measured(first.task)).toEqual({ answer: HELD, reads: [registration, keyRow], gets: 1 });
    const holderFlow = { table: "flows", documents: 1 };
    expect(await measured(second.task)).toEqual({ answer: heldBy(first.task, { step: "claim" }), reads: [registration, keyRow, holderFlow], gets: 2 });
  });

  test("deleting a task are none for a task that holds no key, and one per key it holds", async () => {
    const backend = await start();
    const without = await running(backend);
    const holding = await running(backend);
    for (const key of ["a", "b"]) await backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task: holding.task, key, takeOverFrom: [] });
    const measured = (task: Id<"tasks">) =>
      backend.run(async (ctx) => {
        const reads: Array<Read> = [];
        const gets = { count: 0 };
        const row = await found(ctx.db.get(task));
        await deleteKeyClaimsOf(counting(ctx.db, reads, gets), row);
        return { reads: tablesOf(reads), gets: gets.count };
      });
    expect(await measured(without.task)).toEqual({ reads: [], gets: 0 });
    const keyRow = { table: "keyClaims", documents: 1 };
    expect(await measured(holding.task)).toEqual({ reads: [keyRow, keyRow], gets: 0 });
    expect(await claimsOf(backend)).toEqual([]);
  });
});
