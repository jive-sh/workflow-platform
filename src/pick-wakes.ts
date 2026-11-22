/**
 * WHAT WAKES A PICK THAT FOUND NOTHING IT CAN CLAIM (`steps.ts` `untilPicked`), never a timer. A wake is any event that can
 * change what a Pick can claim: a note on one of its workflow's tasks (new input, a reopen, a release, a hold, an outcome:
 * `tasks.ts`), an item new to its list (`recordListing`), its limits set (which also has the run planner plan
 * again: `runPlanChanged`), an agent step of its runs ending, which frees an agent for a task marked as needing one
 * (`steps.ts` `whyNoAgentIsFree`), or one of its runs ending, which lets that run's claim go. A claim held outside its workflow's runs ending, or a lease running out, wakes nothing: the next of these events
 * re-checks it. Before 2026-11-11 a Pick with nothing picked again each minute, and at budget 0 it ended its run at once:
 * the first project's main workflow then ran Pick and Finish about once a second, 17,844 times in 6 hours.
 *
 * EVERY WAKE NAMES ITS SOURCE, and each minute the log says, per workflow, how many wakes came from where and how many
 * re-picks they cost (`[pick wakes]`): a waiting Pick that keeps picking again shows the event doing it (2026-11-12: the
 * job runner spent 84-90% of its thread in re-picks, and nothing said what woke them).
 *
 * Wakes reach the Picks of the process that raised them: an event in another process wakes nothing here.
 */
import { Effect } from 'effect';

interface Waiter {
  readonly workflow: string;
  readonly wake: () => void;
  readonly release: () => void;
}

/** A wake as it travels to another process: one workflow's, or every workflow's when `workflow` is none. */
export interface Wake {
  readonly workflow: string | null;
  readonly source: string;
  /** It changed how many runs the planner keeps (`runPlanChanged`). */
  readonly runPlan?: true;
}

export interface PickWakes {
  /** How many wakes have reached this workflow's Picks so far: a Pick reads it before it picks, so no wake is missed. */
  readonly pickWakesSoFar: (workflow: string) => number;
  /** Something one workflow's Picks can claim may have changed; `source` says what, for the minute's summary. */
  readonly wakePicksOf: (workflow: string, source: string) => void;
  /** Something every workflow's Picks can claim may have changed (every budget was set). */
  readonly wakeEveryPick: (source: string) => void;
  /**
   * A workflow's limits were set (every workflow's, when `workflow` is none): its Picks are woken, and the run
   * planner (`keep-running.ts`), told through `onRunPlanChanged` in the process it runs in, plans its runs again at once.
   */
  readonly runPlanChanged: (r: { readonly workflow: string | null; readonly source: string }) => void;
  /** Calls `listener` on each `runPlanChanged` that reaches this process, raised here or relayed. */
  readonly onRunPlanChanged: (listener: (workflow: string | null) => void) => void;
  /** Calls `listener` on each wake that reaches this process, raised here or relayed: what else follows a queue's changes (`queue-counts.ts`). */
  readonly onWake: (listener: (wake: Wake) => void) => void;
  /**
   * Waits until a wake reaches this workflow after `after` wakes, at once when one already has: `woken`. `released`
   * where its process is handing its runs to another (`releaseWaiting`), which a step answers by standing down.
   */
  readonly untilPickWoken: (r: { readonly workflow: string; readonly after: number }) => Effect.Effect<'woken' | 'released'>;
  /** A waiting Pick picked again after a wake: `ms` is how long that pick took. */
  readonly countRePick: (workflow: string, ms: number) => void;
  /**
   * Sends every wake raised here to `send` too: for a process that changes what Picks can claim (a route setting a budget)
   * while the Picks wait in another, which applies it with `wake`.
   */
  readonly relayTo: (send: (wake: Wake) => void) => void;
  /** Applies a wake another process relayed, without relaying it again. */
  readonly wake: (wake: Wake) => void;
  /**
   * LETS EVERY WAITING STEP GO, now and from now on, for a process handing its runs to another: each wait ends `released`,
   * and its step stands down (`steps.ts` `HANDED_OVER`), so its run ends untried and the next process starts one. Ended
   * interrupted, the engine tried the step again 10 times and then failed its run: a run waiting for an agent was recorded
   * as a failed try of its task (2026-11-19). A waiting step has done no work, and kept
   * waiting it held its process's handover open for the engine's full limit, 10 minutes (2026-11-11).
   */
  readonly releaseWaiting: () => void;
  /** Whether this process is handing its runs to another (`releaseWaiting` was called): what a step that waits on work elsewhere asks. */
  readonly handingOver: () => boolean;
}

const SUMMARY_MS = 60_000;

export const makePickWakes = (): PickWakes => {
  const waiters = new Set<Waiter>();
  const wakesOfWorkflow = new Map<string, number>();
  let wakesOfEvery = 0;
  /** This minute's wakes, by workflow and source, and the re-picks they cost. */
  const wakesBySource = new Map<string, Map<string, number>>();
  const rePicks = new Map<string, { count: number; ms: number }>();

  const countWake = (workflow: string, source: string): void => {
    const sources = wakesBySource.get(workflow) ?? new Map<string, number>();
    sources.set(source, (sources.get(source) ?? 0) + 1);
    wakesBySource.set(workflow, sources);
  };

  setInterval(() => {
    for (const workflow of new Set([...wakesBySource.keys(), ...rePicks.keys()])) {
      const sources = [...(wakesBySource.get(workflow) ?? new Map<string, number>())].map(([source, n]) => `${n} ${source}`).join(', ');
      const picked = rePicks.get(workflow);
      console.log(`[pick wakes] pid ${process.pid}, ${workflow} in the last minute: wakes ${sources === '' ? 'none' : sources}; ${picked === undefined ? 'no re-pick' : `${picked.count} re-picks taking ${Math.round(picked.ms)} ms`}`);
    }
    wakesBySource.clear();
    rePicks.clear();
  }, SUMMARY_MS).unref();

  const pickWakesSoFar = (workflow: string): number => (wakesOfWorkflow.get(workflow) ?? 0) + wakesOfEvery;

  /**
   * Wakes the waiting Picks after the code that called it has finished: a note written in a transaction is committed
   * before any Pick reads the tasks again.
   */
  const wake = (reaches: (waiter: Waiter) => boolean) => {
    queueMicrotask(() => {
      for (const waiter of [...waiters]) if (reaches(waiter)) waiter.wake();
    });
  };

  let relay: ((wake: Wake) => void) | null = null;
  const runPlanListeners = new Set<(workflow: string | null) => void>();
  const wakeListeners = new Set<(wake: Wake) => void>();
  let released = false;

  const wakeHere = (w: Wake): void => {
    for (const listener of wakeListeners) queueMicrotask(() => listener(w));
    if (w.runPlan === true) for (const listener of runPlanListeners) queueMicrotask(() => listener(w.workflow));
    if (w.workflow === null) {
      wakesOfEvery += 1;
      countWake('every workflow', w.source);
      wake(() => true);
      return;
    }
    const workflow = w.workflow;
    wakesOfWorkflow.set(workflow, (wakesOfWorkflow.get(workflow) ?? 0) + 1);
    countWake(workflow, w.source);
    wake((waiter) => waiter.workflow === workflow);
  };

  const raise = (w: Wake): void => {
    wakeHere(w);
    if (relay !== null) relay(w);
  };

  return {
    pickWakesSoFar,
    wakePicksOf: (workflow, source) => raise({ workflow, source }),
    wakeEveryPick: (source) => raise({ workflow: null, source }),
    runPlanChanged: ({ workflow, source }) => raise({ workflow, source, runPlan: true }),
    onRunPlanChanged: (listener) => {
      runPlanListeners.add(listener);
    },
    onWake: (listener) => {
      wakeListeners.add(listener);
    },
    relayTo: (send) => {
      relay = send;
    },
    wake: wakeHere,
    handingOver: () => released,
    releaseWaiting: () => {
      released = true;
      for (const waiter of [...waiters]) waiter.release();
    },
    untilPickWoken: (input) =>
      Effect.callback<'woken' | 'released'>((resume) => {
        if (released) return resume(Effect.succeed('released'));
        if (pickWakesSoFar(input.workflow) !== input.after) return resume(Effect.succeed('woken'));
        const waiter: Waiter = {
          workflow: input.workflow,
          wake: () => {
            waiters.delete(waiter);
            resume(Effect.succeed('woken'));
          },
          release: () => {
            waiters.delete(waiter);
            resume(Effect.succeed('released'));
          },
        };
        waiters.add(waiter);
        return Effect.sync(() => {
          waiters.delete(waiter);
        });
      }),
    countRePick: (workflow, ms) => {
      const was = rePicks.get(workflow) ?? { count: 0, ms: 0 };
      rePicks.set(workflow, { count: was.count + 1, ms: was.ms + ms });
    },
  };
};
