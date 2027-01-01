import { Option } from "effect";
import type { ActivityFinished } from "../src/activity";

/** How often the finished figures are read again while they show. */
export const FINISHED_READ_EVERY_MS = 5 * 60_000;

/**
 * The end of the five-minute step that `now` falls in, where the windows of a read end: every task finished so far is in
 * them, and each window ends up to five minutes after now, so finished work leaves a window up to five minutes early.
 */
export const finishedAsOf = (now: number): number => (Math.floor(now / FINISHED_READ_EVERY_MS) + 1) * FINISHED_READ_EVERY_MS;

/** A timer that can be stopped: the page's `setTimeout`, or a test's. */
export interface FinishedTimer {
  readonly start: (run: () => void, afterMs: number) => void;
  readonly stop: () => void;
}

/** Whether the page can be seen, and news of when that changes. */
export interface FinishedVisibility {
  readonly isVisible: () => boolean;
  readonly onChange: (changed: () => void, signal: AbortSignal) => void;
}

export interface FinishedReads {
  /** Read while `shown` holds: at once, unless the last read already asked for this step, and at each five-minute mark. */
  readonly show: (shown: boolean) => void;
  /** The last answer; none before the first arrives, after a read fails, and after `reset`. */
  readonly latest: () => Option.Option<ActivityFinished>;
  /** Whether a read has been asked for and not answered. */
  readonly isReading: () => boolean;
  /** Forget what was read, as for another workflow, and read again if the figures show. */
  readonly reset: () => void;
}

/**
 * WHEN A PAGE READS ITS FINISHED FIGURES: once when they start to show, and again at each five-minute mark while they show
 * and the page can be seen, one read at a time. Each read is a whole week of history, so this is a read and never a
 * subscription, which would read the week again each time a task finishes: a page left showing the figures makes twelve
 * reads an hour. `onChange` is called when a read ends, never from within `show` or `reset`, so a diagram can call those
 * while it draws.
 */
export const finishedReads = (input: {
  readonly read: (asOf: number) => Promise<ActivityFinished>;
  readonly onChange: () => void;
  readonly now: () => number;
  readonly timer: FinishedTimer;
  readonly visibility: FinishedVisibility;
  readonly signal: AbortSignal;
}): FinishedReads => {
  const { read, onChange, now, timer, visibility, signal } = input;
  let shown = false;
  let maybeLatest = Option.none<ActivityFinished>();
  /** The end of the windows last asked for, answered or not. */
  let maybeAsked = Option.none<number>();
  let reading = false;
  /** Counts reads, so an answer to one that was superseded or forgotten is dropped. */
  let generation = 0;

  const ask = (asOf: number) => {
    const asked = ++generation;
    maybeAsked = Option.some(asOf);
    reading = true;
    const settle = (maybeAnswer: Option.Option<ActivityFinished>) => {
      if (signal.aborted || asked !== generation) return;
      maybeLatest = maybeAnswer;
      reading = false;
      onChange();
    };
    read(asOf).then(
      (answer) => settle(Option.some(answer)),
      () => settle(Option.none()),
    );
  };

  /** Reads what this step needs, and comes back at the next mark. */
  const tick = () => {
    timer.stop();
    if (signal.aborted || !shown || !visibility.isVisible()) return;
    const asOf = finishedAsOf(now());
    if (!Option.contains(maybeAsked, asOf)) ask(asOf);
    timer.start(tick, asOf - now());
  };

  visibility.onChange(tick, signal);
  signal.addEventListener("abort", () => timer.stop());

  return {
    show: (next) => {
      if (next === shown) return;
      shown = next;
      tick();
    },
    latest: () => maybeLatest,
    isReading: () => reading,
    reset: () => {
      generation++;
      maybeLatest = Option.none();
      maybeAsked = Option.none();
      reading = false;
      tick();
    },
  };
};

/** The page's own timer and visibility, for `finishedReads` in a browser or a WebView. */
export const pageClock = (): { readonly timer: FinishedTimer; readonly visibility: FinishedVisibility } => {
  let maybeHandle = Option.none<ReturnType<typeof setTimeout>>();
  return {
    timer: {
      start: (run, afterMs) => {
        maybeHandle = Option.some(setTimeout(run, afterMs));
      },
      stop: () => {
        if (Option.isSome(maybeHandle)) clearTimeout(maybeHandle.value);
        maybeHandle = Option.none();
      },
    },
    visibility: {
      isVisible: () => document.visibilityState !== "hidden",
      onChange: (changed, signal) => document.addEventListener("visibilitychange", changed, { signal }),
    },
  };
};
