import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { api } from "../../component/_generated/api";
import { nth } from "../present";
import { claim, claimsOf, end, KEY, MINUTE, OTHER, running, START, start, takeNext, WORKFLOW } from "./key-claims-fixture";
import { HELD, heldBy, keysHeldBy } from "./key-claims-rows";

/*
 * A step claims a key for its task in one transaction (`tasks.claimKey`): the first task to ask holds it, the same task
 * asking again still does, and every other task is told which task holds it and where that task is.
 */

afterEach(() => {
  setSystemTime();
});

describe("a key", () => {
  test("is held by the first task to ask, which still holds it when it asks again and when a later run of it asks", async () => {
    const backend = await start();
    const first = await running(backend);
    expect(await claim(backend, { task: first.task, takeOverFrom: [] })).toEqual(HELD);
    expect(await claim(backend, { task: first.task, takeOverFrom: ["failed"] })).toEqual(HELD);
    await backend.mutation(api.worker.fail, { run: first.run, error: "the report was lost" });
    // A failed run's task waits a minute before it is taken again.
    setSystemTime(new Date(START + 2 * MINUTE));
    const retried = await takeNext(backend);
    expect(retried.task).toBe(first.task);
    expect(retried.run).not.toBe(first.run);
    expect(await claim(backend, { task: first.task, takeOverFrom: [] })).toEqual(HELD);
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: first.task }]);
    expect(await keysHeldBy(backend, first.task)).toEqual([KEY]);
  });

  test("is told to every other task with the task that holds it and where that task is now", async () => {
    const backend = await start();
    const first = await running(backend);
    const second = await running(backend);
    await claim(backend, { task: first.task, takeOverFrom: [] });
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(heldBy(first.task, { step: "claim" }));
    await end(backend, first.run, "ok");
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(heldBy(first.task, { end: "done" }));
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: first.task }]);
    expect(await keysHeldBy(backend, second.task)).toEqual([]);
  });

  test("asked for by two tasks at once is held by one of them, and the other is told it is", async () => {
    const backend = await start();
    const first = await running(backend);
    const second = await running(backend);
    const answers = await Promise.all([first, second].map(({ task }) => claim(backend, { task, takeOverFrom: ["failed"] })));
    const holder = nth(await claimsOf(backend), 0).task;
    const other = holder === first.task ? second.task : first.task;
    expect(answers.toSorted((a, b) => a.kind.localeCompare(b.kind))).toEqual([HELD, heldBy(holder, { step: "claim" })]);
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: holder }]);
    expect(await keysHeldBy(backend, other)).toEqual([]);
  });

  test("of another workflow is another key, and a task of another workflow claims none of this one's", async () => {
    const backend = await start();
    const here = await running(backend);
    const there = await running(backend, OTHER);
    await claim(backend, { task: here.task, takeOverFrom: [] });
    expect(await backend.mutation(api.tasks.claimKey, { workflow: OTHER, task: there.task, key: KEY, takeOverFrom: [] })).toEqual(HELD);
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: here.task }]);
    expect(await claimsOf(backend, OTHER)).toEqual([{ key: KEY, task: there.task }]);
    const ofAnother = backend.mutation(api.tasks.claimKey, { workflow: WORKFLOW, task: there.task, key: "k", takeOverFrom: [] });
    await expect(ofAnother).rejects.toMatchObject({ data: { tag: "TaskNotFound" } });
  });
});
