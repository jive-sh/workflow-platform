import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { api } from "../../component/_generated/api";
import { MOST_CLAIMS_PER_TASK } from "../../src/definition/tasks";
import { found } from "../present";
import { claim, claimsOf, DAY, KEY, OTHER, running, START, start, WORKFLOW } from "./key-claims-fixture";
import { HELD, keysHeldBy } from "./key-claims-rows";

/* A task holds a bounded number of keys, and its claims go with it and with its workflow. */

afterEach(() => {
  setSystemTime();
});

describe("a claim", () => {
  test(`is one of at most ${MOST_CLAIMS_PER_TASK} a task holds`, async () => {
    const backend = await start();
    const { task } = await running(backend);
    const claimOf = (key: string) => backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task, key, takeOverFrom: [] });
    for (const n of Array.from({ length: MOST_CLAIMS_PER_TASK }, (_, index) => index)) expect(await claimOf(`key-${n}`)).toEqual(HELD);
    const message = `a task holds at most ${MOST_CLAIMS_PER_TASK} keys`;
    await expect(claimOf("one more")).rejects.toMatchObject({ data: { tag: "TooManyClaims", message } });
    expect(await claimOf("key-0")).toEqual(HELD);
    expect(await keysHeldBy(backend, task)).toHaveLength(MOST_CLAIMS_PER_TASK);
  });

  test("goes with its turn task when retention deletes it, and a claim another task took over stays", async () => {
    const backend = await start();
    /** A timer's turn that ended at `failed` `days` ago, as retention finds one. */
    const turn = (days: number) =>
      backend.run(async ({ db }) => {
        const task = await db.insert("tasks", { workflow: WORKFLOW, fields: {}, files: [], endedAs: "failed" });
        await db.insert("flows", { workflow: WORKFLOW, task, startedBy: "tick", place: "end:failed", enteredAt: START - days * DAY });
        return task;
      });
    const gone = await turn(3);
    const overtaken = await turn(3);
    // The newest turn at its end is kept, as the workflow's retention says.
    const kept = await turn(2);
    await backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task: gone, key: "gone", takeOverFrom: [] });
    await backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task: overtaken, key: KEY, takeOverFrom: [] });
    const taker = await running(backend);
    expect(await claim(backend, { task: taker.task, takeOverFrom: ["failed"] })).toEqual(HELD);
    expect(await backend.action(api.retention.pruneNow, { workflow: WORKFLOW, now: START })).toMatchObject({ turnTasks: 2 });
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: taker.task }]);
    await found(backend.run(({ db }) => db.get(kept)));
    const next = await running(backend);
    expect(await backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task: next.task, key: "gone", takeOverFrom: [] })).toEqual(HELD);
  });

  test("goes with its workflow when it is removed, and another workflow's claims stay", async () => {
    const backend = await start();
    const here = await running(backend);
    const there = await running(backend, OTHER);
    await claim(backend, { task: here.task, takeOverFrom: [] });
    await backend.mutation(api.tasks.claimKey, { workflow: OTHER, task: there.task, key: KEY, takeOverFrom: [] });
    await backend.mutation(api.workflows.remove, { workflow: WORKFLOW });
    expect(await claimsOf(backend)).toEqual([]);
    expect(await claimsOf(backend, OTHER)).toEqual([{ key: KEY, task: there.task }]);
  });
});
