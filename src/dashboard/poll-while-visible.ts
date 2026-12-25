/**
 * A ROUTE READ AGAIN WHILE SOMEONE CAN SEE IT: one read at a time, the next asked for `everyMs` after this one has
 * answered, as `usePolledJson` always did, and none while the page is hidden. A browser tab left open in the background
 * asked for a workflow's figures every 15 seconds all day, about 16,300 requests a day from one laptop against the Skill
 * Sync service's Cloudflare allowance of 100,000 (2026-12-25), for figures nobody was looking at.
 *
 * Hidden is the Page Visibility API's `document.visibilityState === 'hidden'`. When the page is hidden the waiting read is
 * cancelled; a read already asked for still answers and is shown. When it is shown again the route is read at once, so
 * nobody sees figures older than one interval after coming back, and the interval resumes from that answer.
 *
 * Pure, with no React and no JSX, so a test drives it with a page and a clock of its own.
 */

/** Whether the page can be seen, and word each time that changes. */
export interface PageVisibility {
  readonly isHidden: () => boolean;
  /** Calls `changed` each time the page is hidden or shown, until the returned function is called. */
  readonly watch: (changed: () => void) => () => void;
}

/** Runs `run` after `ms`, unless the returned function is called first. */
export interface Timer {
  readonly after: (ms: number, run: () => void) => () => void;
}

/** One read's answer: its body, or why there was none. */
export type PolledRead<A> = { readonly data: A } | { readonly error: string };

export interface VisiblePoll<A> {
  readonly read: () => Promise<A>;
  readonly everyMs: number;
  readonly page: PageVisibility;
  readonly timer: Timer;
  readonly onRead: (answer: PolledRead<A>) => void;
}

/** The subset of the browser's `document` the poll reads. */
export interface VisibilityDocument {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export const pageVisibilityOf = (doc: VisibilityDocument): PageVisibility => ({
  isHidden: () => doc.visibilityState === 'hidden',
  watch: (changed) => {
    doc.addEventListener('visibilitychange', changed);
    return () => doc.removeEventListener('visibilitychange', changed);
  },
});

export const browserTimer: Timer = {
  after: (ms, run) => {
    const waiting = setTimeout(run, ms);
    return () => clearTimeout(waiting);
  },
};

/** Starts reading; the returned function stops it, and an answer arriving after that is dropped. */
export const pollWhileVisible = <A>({ read, everyMs, page, timer, onRead }: VisiblePoll<A>): (() => void) => {
  let stopped = false;
  let reading = false;
  let cancelWait: (() => void) | null = null;
  const stopWaiting = (): void => {
    if (cancelWait !== null) cancelWait();
    cancelWait = null;
  };
  const readNow = async (): Promise<void> => {
    reading = true;
    let answer: PolledRead<A>;
    try {
      answer = { data: await read() };
    } catch (e) {
      answer = { error: e instanceof Error ? e.message : String(e) };
    }
    reading = false;
    if (stopped) return;
    onRead(answer);
    if (!page.isHidden()) cancelWait = timer.after(everyMs, () => { cancelWait = null; void readNow(); });
  };
  const unwatch = page.watch(() => {
    if (page.isHidden()) stopWaiting();
    // Shown again with no read asked for: one now. A read still answering schedules the next itself.
    else if (!reading && cancelWait === null) void readNow();
  });
  if (!page.isHidden()) void readNow();
  return () => {
    stopped = true;
    unwatch();
    stopWaiting();
  };
};
