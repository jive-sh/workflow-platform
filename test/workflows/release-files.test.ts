import { expect, test } from "bun:test";
import { Option } from "effect";
import { SERVER, start } from "./workflow-server";

/*
 * What the organization's `releaseFiles` deletes of the transcripts a workflow's component released when retention or
 * `remove` deleted their runs. A run's record holds what its worker reported, so a file is deleted only where the
 * organization's own record says a worker stored it for that run's workflow and task.
 */

/** The run whose transcripts were released: of task t1 of `review`. */
const RUN = { workflow: "review", task: "t1" };

const started = async () => {
  /** What `review`'s component answers each `takeReleasedFiles` in turn; a test adds to it once it has stored its files. */
  const released: Array<object> = [];
  const server = await start({ ...SERVER, released });
  /** Stores a file on the organization's server, recorded as a worker's file of `maybeRecordedFor` when it gives one. */
  const store = (maybeRecordedFor: Option.Option<{ readonly workflow: string; readonly task: string }>) =>
    server.app.run(async ({ db, storage }) => {
      const ref = await storage.store(new Blob(["a transcript"]));
      for (const file of Option.toArray(maybeRecordedFor)) {
        await db.insert("workerFiles", { ref, name: "transcript.jsonl", size: 12, device: "d1", writtenAt: 0, ...file });
      }
      return ref;
    });
  /** Whether a file is still stored, and how many of the organization's records name it. */
  const stateOf = (ref: Awaited<ReturnType<typeof store>>) =>
    server.app.run(async ({ db, storage }) => {
      const records = await db
        .query("workerFiles")
        .withIndex("by_ref", (q) => q.eq("ref", ref))
        .take(8);
      return { stored: Option.isSome(Option.fromNullOr(await storage.get(ref))), records: records.length };
    });
  const release = () => server.change("releaseFiles", { workflow: "review" });
  /** Every run of `releaseFiles` scheduled, run or not. */
  const releasesScheduled = () =>
    server.app.run(async ({ db }) => {
      const jobs = await db.system.query("_scheduled_functions").withIndex("by_creation_time").take(64);
      return jobs.filter(({ name }) => name === "workflows:releaseFiles").map(({ args }) => args[0]);
    });
  return { server, released, store, stateOf, release, releasesScheduled };
};

test("deletes a released transcript a worker stored for its run's task, with the organization's record of it", async () => {
  const { released, store, stateOf, release, releasesScheduled } = await started();
  const ref = await store(Option.some(RUN));
  released.push({ files: [{ ...RUN, ref }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: false });
  expect(await stateOf(ref)).toEqual({ stored: false, records: 0 });
  expect(await releasesScheduled()).toEqual([]);
});

test.each([
  { name: "a file stored for another task, which a worker listed as its run's transcript", maybeRecordedFor: Option.some({ ...RUN, task: "t2" }), records: 1 },
  { name: "a file stored for a task of the same id in another workflow", maybeRecordedFor: Option.some({ ...RUN, workflow: "tally" }), records: 1 },
  { name: "a file no worker stored, such as a machine's output", maybeRecordedFor: Option.none(), records: 0 },
])("keeps $name, and drops only its reference", async ({ maybeRecordedFor, records }) => {
  const { released, store, stateOf, release } = await started();
  const ref = await store(maybeRecordedFor);
  released.push({ files: [{ ...RUN, ref }], more: false });
  expect(await release()).toEqual({ deleted: 0, kept: 1, more: false });
  expect(await stateOf(ref)).toEqual({ stored: true, records });
});

test("leaves a reference that is no file of this server to the worker that keeps it", async () => {
  const { released, release } = await started();
  released.push({ files: [{ ...RUN, ref: "transcripts/run-1.jsonl" }], more: false });
  expect(await release()).toEqual({ deleted: 0, kept: 1, more: false });
});

test("deletes the records of a file the storage no longer holds", async () => {
  const { server, released, store, stateOf, release } = await started();
  const ref = await store(Option.some(RUN));
  await server.app.run(({ storage }) => storage.delete(ref));
  released.push({ files: [{ ...RUN, ref }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: false });
  expect(await stateOf(ref)).toEqual({ stored: false, records: 0 });
});

test("takes the next batch in a transaction of its own while the component has more queued, and stops once it has none", async () => {
  const { server, released, store, stateOf, release, releasesScheduled } = await started();
  const first = await store(Option.some(RUN));
  const second = await store(Option.some(RUN));
  released.push({ files: [{ ...RUN, ref: first }], more: true }, { files: [{ ...RUN, ref: second }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: true });
  expect(await releasesScheduled()).toEqual([{ workflow: "review" }]);
  await server.app.finishAllScheduledFunctions(() => {});
  expect(server.asked("takeReleasedFiles")).toHaveLength(2);
  expect(await stateOf(second)).toEqual({ stored: false, records: 0 });
  expect(await releasesScheduled()).toEqual([{ workflow: "review" }]);
  expect(await release()).toEqual({ deleted: 0, kept: 0, more: false });
});
