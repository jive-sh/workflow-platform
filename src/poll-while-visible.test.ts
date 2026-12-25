/**
 * A HIDDEN PAGE ASKS FOR NOTHING (`dashboard/poll-while-visible.ts`, behind `usePolledJson`):
 *
 *   1. A visible page reads at once, then again `everyMs` after each answer, one read at a time, as it always did.
 *   2. While the page is hidden no read is made, however long it stays hidden.
 *   3. When it is shown again it reads at once, and the interval resumes from that answer.
 *
 * Each test drives the poll with a page and a clock of its own, so no browser and no real waiting.
 */
import { expect, test } from 'bun:test';
import { pageVisibilityOf, pollWhileVisible, type PageVisibility, type PolledRead, type Timer } from './dashboard/poll-while-visible';

const EVERY_MS = 15_000;

/** A clock that moves only when the test moves it. */
const fakeClock = () => {
  let now = 0;
  let waits: Array<{ readonly at: number; readonly run: () => void }> = [];
  const timer: Timer = {
    after: (ms, run) => {
      const wait = { at: now + ms, run };
      waits.push(wait);
      return () => { waits = waits.filter((w) => w !== wait); };
    },
  };
  const advance = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = waits.filter((w) => w.at <= until).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      waits = waits.filter((w) => w !== due);
      now = due.at;
      due.run();
    }
    now = until;
  };
  return { timer, advance, waiting: () => waits.length };
};

/** A page the test hides and shows, telling its watchers as a browser's `visibilitychange` does. */
const fakePage = (hidden: boolean) => {
  let isHidden = hidden;
  const watchers = new Set<() => void>();
  const page: PageVisibility = {
    isHidden: () => isHidden,
    watch: (changed) => { watchers.add(changed); return () => { watchers.delete(changed); }; },
  };
  const set = (next: boolean): void => { isHidden = next; for (const changed of [...watchers]) changed(); };
  return { page, hide: () => set(true), show: () => set(false), watchers: () => watchers.size };
};

/** A route whose every read waits until the test answers it. */
const fakeRoute = () => {
  const pending: Array<{ readonly answer: (body: number) => void; readonly fail: (e: Error) => void }> = [];
  let reads = 0;
  const read = (): Promise<number> => {
    reads += 1;
    return new Promise<number>((answer, fail) => { pending.push({ answer, fail }); });
  };
  /** Answers the oldest read still waiting, and lets the poll take the answer. */
  const answer = async (body: number): Promise<void> => { pending.shift()!.answer(body); await settled(); };
  const fail = async (e: Error): Promise<void> => { pending.shift()!.fail(e); await settled(); };
  return { read, answer, fail, reads: () => reads, waiting: () => pending.length };
};

const settled = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

const start = (hidden: boolean) => {
  const clock = fakeClock();
  const page = fakePage(hidden);
  const route = fakeRoute();
  const answers: Array<PolledRead<number>> = [];
  const stop = pollWhileVisible({ read: route.read, everyMs: EVERY_MS, page: page.page, timer: clock.timer, onRead: (a) => answers.push(a) });
  return { clock, page, route, answers, stop };
};

test('a visible page reads at once, then again an interval after each answer, one read at a time', async () => {
  const { clock, route, answers, stop } = start(false);
  expect(route.reads()).toBe(1);
  // Unanswered, nothing more is asked for, however long it takes.
  clock.advance(EVERY_MS * 3);
  expect(route.reads()).toBe(1);
  await route.answer(1);
  expect(answers).toEqual([{ data: 1 }]);
  clock.advance(EVERY_MS - 1);
  expect(route.reads()).toBe(1);
  clock.advance(1);
  expect(route.reads()).toBe(2);
  // A failed read is shown as its message, and the next is still asked for an interval later.
  await route.fail(new Error('500 Internal Server Error'));
  expect(answers).toEqual([{ data: 1 }, { error: '500 Internal Server Error' }]);
  clock.advance(EVERY_MS);
  expect(route.reads()).toBe(3);
  stop();
  await route.answer(3);
  // Stopped: the late answer is dropped and nothing more is asked for.
  expect(answers).toHaveLength(2);
  clock.advance(EVERY_MS * 10);
  expect(route.reads()).toBe(3);
});

test('a page hidden from the start makes no read until it is shown', async () => {
  const { clock, page, route, answers } = start(true);
  clock.advance(EVERY_MS * 100);
  expect(route.reads()).toBe(0);
  page.show();
  expect(route.reads()).toBe(1);
  await route.answer(7);
  expect(answers).toEqual([{ data: 7 }]);
  clock.advance(EVERY_MS);
  expect(route.reads()).toBe(2);
});

test('hiding the page cancels the waiting read; showing it reads at once and the interval resumes', async () => {
  const { clock, page, route, answers } = start(false);
  await route.answer(1);
  clock.advance(EVERY_MS / 3);
  page.hide();
  expect(clock.waiting()).toBe(0);
  // A day hidden: 5,760 intervals of 15 seconds, and not one read.
  clock.advance(24 * 60 * 60 * 1000);
  expect(route.reads()).toBe(1);
  page.show();
  expect(route.reads()).toBe(2);
  await route.answer(2);
  expect(answers).toEqual([{ data: 1 }, { data: 2 }]);
  clock.advance(EVERY_MS - 1);
  expect(route.reads()).toBe(2);
  clock.advance(1);
  expect(route.reads()).toBe(3);
});

test('a read asked for before the page was hidden is still shown, and the next waits for the page to be shown', async () => {
  const { clock, page, route, answers } = start(false);
  page.hide();
  await route.answer(1);
  expect(answers).toEqual([{ data: 1 }]);
  expect(clock.waiting()).toBe(0);
  clock.advance(EVERY_MS * 10);
  expect(route.reads()).toBe(1);
  page.show();
  expect(route.reads()).toBe(2);
});

test('showing the page while a read is still answering asks for no second one', async () => {
  const { clock, page, route } = start(false);
  page.hide();
  page.show();
  expect(route.reads()).toBe(1);
  expect(route.waiting()).toBe(1);
  await route.answer(1);
  clock.advance(EVERY_MS);
  expect(route.reads()).toBe(2);
});

test('stopping the poll stops watching the page', () => {
  const { page, route, stop } = start(true);
  expect(page.watchers()).toBe(1);
  stop();
  expect(page.watchers()).toBe(0);
  page.show();
  expect(route.reads()).toBe(0);
});

test("the page is hidden exactly when the document's visibilityState is 'hidden', and its visibilitychange events are watched", () => {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: 'visible',
    addEventListener: (type: 'visibilitychange', listener: () => void) => { expect(type).toBe('visibilitychange'); listeners.add(listener); },
    removeEventListener: (type: 'visibilitychange', listener: () => void) => { expect(type).toBe('visibilitychange'); listeners.delete(listener); },
  };
  const page = pageVisibilityOf(doc);
  expect(page.isHidden()).toBe(false);
  doc.visibilityState = 'hidden';
  expect(page.isHidden()).toBe(true);
  let changes = 0;
  const unwatch = page.watch(() => { changes += 1; });
  for (const listener of listeners) listener();
  expect(changes).toBe(1);
  unwatch();
  expect(listeners.size).toBe(0);
});
