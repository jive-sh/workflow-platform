import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { api } from "../../component/_generated/api";
import { nth } from "../present";
import { claim, claimsOf, end, KEY, running, start, takeNext, WORKFLOW } from "./key-claims-fixture";
import { HELD, heldBy, keysHeldBy } from "./key-claims-rows";

/*
 * A holder of a key gives it up to the task asking now only when it ended at an end the caller names: wherever else it
 * is, it keeps it, and of two tasks taking a key over at once, one holds it.
 */

afterEach(() => {
  setSystemTime();
});

describe("taking a key over", () => {
  test("happens from a holder that ended at an end the caller names, which loses it, and from no other", async () => {
    const backend = await start();
    const first = await running(backend);
    const second = await running(backend);
    await claim(backend, { task: first.task, takeOverFrom: [] });
    await end(backend, first.run, "bad");
    expect(await claim(backend, { task: second.task, takeOverFrom: [] })).toEqual(heldBy(first.task, { end: "failed" }));
    expect(await claim(backend, { task: second.task, takeOverFrom: ["done"] })).toEqual(heldBy(first.task, { end: "failed" }));
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(HELD);
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: second.task }]);
    expect(await keysHeldBy(backend, first.task)).toEqual([]);
    expect(await claim(backend, { task: first.task, takeOverFrom: ["failed"] })).toEqual(heldBy(second.task, { step: "claim" }));
  });

  test("by two tasks at once leaves one holder", async () => {
    const backend = await start();
    const first = await running(backend);
    await claim(backend, { task: first.task, takeOverFrom: [] });
    await end(backend, first.run, "bad");
    const takers = [await running(backend), await running(backend)];
    const answers = await Promise.all(takers.map(({ task }) => claim(backend, { task, takeOverFrom: ["failed"] })));
    const holder = nth(await claimsOf(backend), 0).task;
    expect(takers.map(({ task }) => task)).toContain(holder);
    expect(answers.toSorted((a, b) => a.kind.localeCompare(b.kind))).toEqual([HELD, heldBy(holder, { step: "claim" })]);
    expect(await claimsOf(backend)).toEqual([{ key: KEY, task: holder }]);
  });

  test("doesn't happen from a holder moved by hand back in front of the step, which holds it when it asks again", async () => {
    const backend = await start();
    const first = await running(backend);
    const second = await running(backend);
    await claim(backend, { task: first.task, takeOverFrom: [] });
    await end(backend, first.run, "bad");
    const moved = await backend.mutation(api.tasks.moveTo, { workflow: WORKFLOW, task: first.task, step: "claim" });
    expect(moved).toEqual({ status: "moved", step: "claim" });
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(heldBy(first.task, { manual: "claim" }));
    expect((await takeNext(backend)).task).toBe(first.task);
    expect(await claim(backend, { task: first.task, takeOverFrom: [] })).toEqual(HELD);
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(heldBy(first.task, { step: "claim" }));
  });

  test("waits for a withdrawn holder's run to end, and then happens from the end it was withdrawn to", async () => {
    const backend = await start();
    const first = await running(backend);
    const second = await running(backend);
    await claim(backend, { task: first.task, takeOverFrom: [] });
    const withdrawn = await backend.mutation(api.tasks.withdraw, { task: first.task, endState: "failed", note: "asked twice" });
    expect(withdrawn).toEqual({ outcome: "whenStepEnds", step: "claim" });
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(heldBy(first.task, { step: "claim" }));
    await end(backend, first.run, "ok");
    expect(await claim(backend, { task: second.task, takeOverFrom: ["failed"] })).toEqual(HELD);
  });

  test("is refused from what is no end state of the workflow", async () => {
    const backend = await start();
    const first = await running(backend);
    const refused = claim(backend, { task: first.task, takeOverFrom: ["failed", "claim"] });
    const message = `a claim is taken over from end states of ${WORKFLOW}, and claim is none`;
    await expect(refused).rejects.toMatchObject({ data: { tag: "NotAnEndState", message } });
    expect(await claimsOf(backend)).toEqual([]);
  });
});
