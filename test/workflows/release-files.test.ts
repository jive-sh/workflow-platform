import { expect, test } from "bun:test";
import { Option } from "effect";
import type { TranscriptFileModel } from "../../src/workflows/transcripts";
import { SERVER, start } from "./workflow-server";

/*
 * What the organization's `releaseFiles` deletes of the transcripts a workflow's component released when retention or
 * `remove` deleted their runs. A run's record holds what its worker reported, so a file is deleted only where the
 * organization's own record says that run stored it. A record from 8.6.0 or earlier names no run: its file goes only
 * once its task is gone with all its runs, since another run of the task could name it.
 */

/** The run whose transcripts were released: run r1 of task t1 of `review`, whose task is still there. */
const RUN = { workflow: "review", task: "t1", run: "r1", taskGone: false };
/** What the organization records of a file its run stored: the run's workflow, task and id. */
const STORED_BY_RUN = { workflow: "review", task: "t1", run: "r1" };

const started = async () => {
  /** What `review`'s component answers each `takeReleasedFiles` in turn; a test adds to it once it has stored its files. */
  const released: Array<object> = [];
  const server = await start({ ...SERVER, released });
  /** Stores a file on the organization's server, recorded as a worker's file of `maybeRecordedFor` when it gives one. */
  const store = (maybeRecordedFor: Option.Option<Pick<TranscriptFileModel["workerFiles"]["document"], "workflow" | "task" | "run">>) =>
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

test("deletes a released transcript its run stored, with the organization's record of it", async () => {
  const { released, store, stateOf, release, releasesScheduled } = await started();
  const ref = await store(Option.some(STORED_BY_RUN));
  released.push({ files: [{ ...RUN, ref }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: false });
  expect(await stateOf(ref)).toEqual({ stored: false, records: 0 });
  expect(await releasesScheduled()).toEqual([]);
});

test.each([
  { name: "a file another run of its task stored", maybeRecordedFor: Option.some({ ...STORED_BY_RUN, run: "r2" }), records: 1, released: RUN },
  {
    name: "a file stored for another task, which a worker listed as its run's transcript",
    maybeRecordedFor: Option.some({ ...STORED_BY_RUN, task: "t2" }),
    records: 1,
    released: RUN,
  },
  {
    name: "a file stored for a task of the same id in another workflow",
    maybeRecordedFor: Option.some({ ...STORED_BY_RUN, workflow: "tally" }),
    records: 1,
    released: RUN,
  },
  { name: "a file no worker stored, such as a machine's output", maybeRecordedFor: Option.none(), records: 0, released: RUN },
  {
    name: "a file stored by 8.6.0 or earlier, whose record names no run, while its task is still there",
    maybeRecordedFor: Option.some({ workflow: "review", task: "t1" }),
    records: 1,
    released: RUN,
  },
  {
    name: "a file 8.6.0 released without its run, where the record names one",
    maybeRecordedFor: Option.some(STORED_BY_RUN),
    records: 1,
    released: { workflow: "review", task: "t1", taskGone: true },
  },
])("keeps $name, and drops only its reference", async ({ maybeRecordedFor, records, released: run }) => {
  const { released, store, stateOf, release } = await started();
  const ref = await store(maybeRecordedFor);
  released.push({ files: [{ ...run, ref }], more: false });
  expect(await release()).toEqual({ deleted: 0, kept: 1, more: false });
  expect(await stateOf(ref)).toEqual({ stored: true, records });
});

test.each([
  { name: "released with its run", released: { ...RUN, taskGone: true } },
  { name: "released by 8.6.0 without its run", released: { workflow: "review", task: "t1", taskGone: true } },
])("deletes a file stored by 8.6.0 or earlier once its task is gone with all its runs: $name", async ({ released: run }) => {
  const { released, store, stateOf, release } = await started();
  const ref = await store(Option.some({ workflow: "review", task: "t1" }));
  released.push({ files: [{ ...run, ref }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: false });
  expect(await stateOf(ref)).toEqual({ stored: false, records: 0 });
});

test("leaves a reference that is no file of this server to the worker that keeps it", async () => {
  const { released, release } = await started();
  released.push({ files: [{ ...RUN, ref: "transcripts/run-1.jsonl" }], more: false });
  expect(await release()).toEqual({ deleted: 0, kept: 1, more: false });
});

test("deletes the records of a file the storage no longer holds", async () => {
  const { server, released, store, stateOf, release } = await started();
  const ref = await store(Option.some(STORED_BY_RUN));
  await server.app.run(({ storage }) => storage.delete(ref));
  released.push({ files: [{ ...RUN, ref }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: false });
  expect(await stateOf(ref)).toEqual({ stored: false, records: 0 });
});

test("takes the next batch in a transaction of its own while the component has more queued, and stops once it has none", async () => {
  const { server, released, store, stateOf, release, releasesScheduled } = await started();
  const first = await store(Option.some(STORED_BY_RUN));
  const second = await store(Option.some(STORED_BY_RUN));
  released.push({ files: [{ ...RUN, ref: first }], more: true }, { files: [{ ...RUN, ref: second }], more: false });
  expect(await release()).toEqual({ deleted: 1, kept: 0, more: true });
  expect(await releasesScheduled()).toEqual([{ workflow: "review" }]);
  await server.app.finishAllScheduledFunctions(() => {});
  expect(server.asked("takeReleasedFiles")).toHaveLength(2);
  expect(await stateOf(second)).toEqual({ stored: false, records: 0 });
  expect(await releasesScheduled()).toEqual([{ workflow: "review" }]);
  expect(await release()).toEqual({ deleted: 0, kept: 0, more: false });
});
