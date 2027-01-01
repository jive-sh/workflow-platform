import { expect, test } from "bun:test";
import { Option } from "effect";
import type { ActivityFinished } from "../../src/activity";
import { FINISHED_READ_EVERY_MS, finishedAsOf, finishedReads } from "../../dashboard/activity-finished";
import { nulls } from "../nulls";
import { nth } from "../present";

/**
 * When the diagram reads its finished figures (`finishedReads`): once as they start to show, and at each five-minute mark
 * while they show and the page can be seen, one read at a time, never more. A read stands for `activityFinished`.
 */

const START = Date.parse("2027-01-01T10:02:00Z");
const answerFor = (asOf: number): ActivityFinished => ({ asOf, workflow: { windows: { 1: unknown, 24: unknown, 168: unknown } }, steps: {}, edges: {} });
const unknown = nulls("count", "completed", "time", "wait", "cpu", "usage");

/** A page with a clock, a timer and visibility the test moves, and the reads asked of it, each answered when the test says. */
const page = () => {
  let now = START;
  let visible = true;
  let maybeTimer = Option.none<{ readonly run: () => void; readonly at: number }>();
  let onVisibility = () => {};
  const asked: Array<{ readonly asOf: number; readonly answer: () => Promise<void>; readonly fail: () => Promise<void> }> = [];
  let changes = 0;
  const lifecycle = new AbortController();
  const reads = finishedReads({
    read: (asOf) =>
      new Promise<ActivityFinished>((resolve, reject) => {
        asked.push({
          asOf,
          answer: async () => {
            resolve(answerFor(asOf));
            await Promise.resolve();
          },
          fail: async () => {
            reject(new Error("offline"));
            await Promise.resolve();
          },
        });
      }),
    onChange: () => {
      changes++;
    },
    now: () => now,
    timer: {
      start: (run, afterMs) => {
        maybeTimer = Option.some({ run, at: now + afterMs });
      },
      stop: () => {
        maybeTimer = Option.none();
      },
    },
    visibility: {
      isVisible: () => visible,
      onChange: (changed) => {
        onVisibility = changed;
      },
    },
    signal: lifecycle.signal,
  });
  /** Moves the clock on to `to`, running the timer when it is due. */
  const moveTo = (to: number) => {
    now = to;
    const maybeDue = Option.filter(maybeTimer, (timer) => timer.at <= now);
    if (Option.isSome(maybeDue)) maybeDue.value.run();
  };
  const setVisible = (next: boolean) => {
    visible = next;
    onVisibility();
  };
  return { reads, asked, moveTo, setVisible, lifecycle, changes: () => changes, now: () => now };
};

test("the windows a read asks for end at the end of the five-minute step it is in", () => {
  expect(finishedAsOf(START)).toBe(Date.parse("2027-01-01T10:05:00Z"));
  expect(finishedAsOf(Date.parse("2027-01-01T10:05:00Z"))).toBe(Date.parse("2027-01-01T10:10:00Z"));
});

test("nothing is read until the figures show, then once at once and once at each mark: thirteen reads in an hour", async () => {
  const { reads, asked, moveTo } = page();
  moveTo(START + 60_000);
  expect(asked).toEqual([]);
  reads.show(true);
  expect(asked.map(({ asOf }) => asOf)).toEqual([finishedAsOf(START)]);
  expect(reads.isReading()).toBe(true);
  // Showing them again within the step asks nothing more.
  reads.show(false);
  reads.show(true);
  expect(asked).toHaveLength(1);
  for (let at = START; at <= START + 3_600_000; at += 10_000) moveTo(at);
  // The first read, then one at each of the twelve marks in the hour: no subscription re-reads the week.
  expect(asked).toHaveLength(13);
  const each = Array.from({ length: 13 }, (_, index) => finishedAsOf(START) + index * FINISHED_READ_EVERY_MS);
  expect(asked.map(({ asOf }) => asOf)).toEqual(each);
});

test("the latest answer is kept, one that was superseded is dropped, and a failed read shows nothing until the next mark", async () => {
  const { reads, asked, moveTo, changes } = page();
  reads.show(true);
  moveTo(finishedAsOf(START));
  expect(asked).toHaveLength(2);
  // The first read answers after the second was asked: it is dropped.
  await nth(asked, 0).answer();
  expect(reads.latest()).toEqual(Option.none());
  await nth(asked, 1).answer();
  expect(reads.latest()).toEqual(Option.some(answerFor(finishedAsOf(finishedAsOf(START)))));
  expect(reads.isReading()).toBe(false);
  expect(changes()).toBe(1);
  moveTo(finishedAsOf(finishedAsOf(START)));
  await nth(asked, 2).fail();
  expect(reads.latest()).toEqual(Option.none());
  // It is not asked again until the next mark.
  moveTo(finishedAsOf(finishedAsOf(START)) + 60_000);
  expect(asked).toHaveLength(3);
});

test("a hidden page reads nothing, and reads at once when it is seen again in a new step", () => {
  const { reads, asked, moveTo, setVisible } = page();
  reads.show(true);
  setVisible(false);
  for (let at = START; at <= START + 30 * 60_000; at += 10_000) moveTo(at);
  expect(asked).toHaveLength(1);
  setVisible(true);
  expect(asked.map(({ asOf }) => asOf)).toEqual([finishedAsOf(START), finishedAsOf(START + 30 * 60_000)]);
});

test("figures that stop showing stop the reads; another workflow forgets what was read and reads again", async () => {
  const { reads, asked, moveTo, lifecycle } = page();
  reads.show(true);
  await nth(asked, 0).answer();
  reads.show(false);
  for (let at = START; at <= START + 30 * 60_000; at += 10_000) moveTo(at);
  expect(asked).toHaveLength(1);
  reads.show(true);
  expect(asked).toHaveLength(2);
  reads.reset();
  expect(reads.latest()).toEqual(Option.none());
  expect(asked).toHaveLength(3);
  // The answer to the read from before the reset is dropped.
  await nth(asked, 1).answer();
  expect(reads.latest()).toEqual(Option.none());
  lifecycle.abort();
  moveTo(START + 3_600_000);
  expect(asked).toHaveLength(3);
});
