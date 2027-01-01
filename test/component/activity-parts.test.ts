import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { Option, Record } from "effect";
import { api } from "../../component/_generated/api";
import type { Id } from "../../component/_generated/dataModel";
import schema from "../../component/schema";
import { readActivityFinished, readActivityNow, readActivityRuntime } from "../../component/activity";
import { activityRuntimeOf } from "../../src/activity-parts";
import { UNREAD_WINDOW } from "../../src/activity-summary";
import type { ActivityMeasurements, ActivityRuntime, ActivityWindow } from "../../src/activity";
import { lineIdOf, type StepMeasurements, type WorkflowGraph } from "../../src/graph";
import { modules } from "./modules";

/**
 * A page that follows `activityNow` and reads `activityFinished` shows what one `activityRuntime` answer showed: each
 * answer put together with `activityRuntimeOf` has the same figures as `activityRuntime`, for every figure the page draws,
 * over histories a seeded generator makes of tasks running, waiting, finishing, failing, withdrawn, moved by hand, through a
 * sub-workflow step and through a step the workflow no longer has, asked at the edges of each window.
 */

afterEach(() => {
  setSystemTime();
});

const workflow = "page";
const HOUR = 3_600_000;
const START = Date.parse("2026-12-10T00:00:00Z");
const HOOKS = { startSubWorkflowTasks: "workforce:hook", subWorkflowTaskEnded: "workforce:hook" };

/**
 * Draft retries twice and then gives up; Review approves into a sub-workflow step or rejects into Polish. The second
 * version retires Polish: a rejected task ends at once.
 */
const linesOf = (version: "first" | "second") =>
  [
    { from: { event: "arrive" }, to: { step: "draft" } },
    { from: { step: "draft", endState: "drafted" }, to: { step: "review" } },
    { from: { step: "draft", endState: "failed" }, to: { end: "failed" } },
    { from: { step: "review", endState: "approved" }, to: { step: "delegate" } },
    ...(version === "first"
      ? [
          { from: { step: "review", endState: "rejected" }, to: { step: "polish" } },
          { from: { step: "polish", endState: "polished" }, to: { end: "done" } },
        ]
      : [{ from: { step: "review", endState: "rejected" }, to: { end: "rejected" } }]),
    { from: { step: "delegate", endState: "done" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) }));
const graphOf = (version: "first" | "second"): WorkflowGraph => ({
  name: workflow,
  events: [{ id: "arrive", kind: "task" }],
  steps: [
    // A retry waits a millisecond: long enough to be a wait, short enough that no release is still pending as the test reads.
    { id: "draft", kind: "code", endStates: ["drafted", "failed"], retries: { limit: 2, delayMs: 1, giveUp: "failed" } },
    { id: "review", kind: "code", endStates: ["approved", "rejected"] },
    { id: "delegate", kind: "workflow", endStates: ["done"], workflow: { name: "child" } },
    ...(version === "first" ? [{ id: "polish", kind: "code" as const, endStates: ["polished"] }] : []),
  ],
  endStates: ["done", "failed", "rejected", "retracted"],
  lines: linesOf(version),
  budgets: { agents: 0, cpu: 3 },
});

/** What a call that answers nothing returns. */
const answerNothing = (): void => {};
/** The workforce's hooks, which these tests play by hand: starting a sub-workflow task, and hearing one ended. */
const workforce = { "./workforce.ts": () => Promise.resolve({ hook: mutationGeneric({ args: v.any(), handler: answerNothing }) }) };

/** A seeded generator of numbers in [0, 1) (mulberry32), so a failing history can be made again from its seed. */
const randomOf = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const started = async () => {
  setSystemTime(new Date(START));
  const backend = convexTest(schema, { ...modules, ...workforce });
  await backend.mutation(api.workflows.register, { graph: graphOf("first"), hooks: HOOKS });
  return backend;
};
type Backend = Awaited<ReturnType<typeof started>>;

/** A run a step took, of a task. */
interface Taken {
  readonly run: Id<"stepRuns">;
  readonly step: string;
  readonly task: Id<"tasks">;
}

/** A history of one seed: the backend holding it, and the times its tasks finished. */
const generate = async (seed: number) => {
  const random = randomOf(seed);
  const pick = <Item>(items: ReadonlyArray<Item>): Option.Option<Item> => Option.fromUndefinedOr(items[Math.floor(random() * items.length)]);
  const backend = await started();
  const tasks: Array<Id<"tasks">> = [];
  const running: Array<Taken> = [];
  let children = 0;
  let steps = ["draft", "review", "polish"];

  const later = (most: number) => setSystemTime(new Date(Date.now() + 60_000 + Math.floor(random() * most)));
  /** What a run measured: CPU, sometimes not all of it, and usage, sometimes in part. */
  const measured = (): StepMeasurements => ({
    spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 },
    used: {
      ownCpuSeconds: Math.round(random() * 100) / 10,
      ...(random() < 0.9 ? { childCpuSeconds: Math.round(random() * 50) / 10 } : {}),
      peakMemoryMb: 10,
      filesWritten: 0,
    },
    files: [],
    transcripts: [],
    ...(random() < 0.6 ? { usage: [{ provider: "anthropic", model: "opus", unit: "usd" as const, value: Math.round(random() * 1000) / 1000 }] } : {}),
    ...(random() < 0.05 ? { usageIncomplete: true } : {}),
  });
  // A lease longer than the history, and short of the 24.8 days a timer can wait.
  const take = async (step: string) =>
    Option.fromNullOr(await backend.mutation(api.worker.take, { worker: "laptop", steps: [{ workflow, step }], leaseMs: 20 * 86_400_000 }));
  const end = async ({ run, step }: Taken) => {
    const roll = random();
    if (step === "draft" && roll < 0.3) return backend.mutation(api.worker.fail, { run, error: "broke", measurements: measured() });
    const endStates: Readonly<Record<string, string>> = {
      draft: roll < 0.4 ? "failed" : "drafted",
      review: roll < 0.5 ? "rejected" : "approved",
    };
    const endState = Option.getOrElse(Record.get(endStates, step), () => "polished");
    return backend.mutation(api.worker.complete, { run, workflow, endState, measurements: measured() });
  };
  /** Takes a task at `step`; none when the step has none to take. */
  const takeOne = async (step: string) => Option.map(await take(step), (taken): Taken => ({ run: taken.run, step, task: taken.task.id }));
  /** Takes a task at `step` and ends it now, or leaves it running to end later. */
  const work = async (step: string) => {
    for (const taken of Option.toArray(await takeOne(step))) {
      if (running.length < 2 && random() < 0.2) running.push(taken);
      else await end(taken);
    }
  };
  const endRunning = async () => {
    for (const taken of Option.toArray(Option.fromUndefinedOr(running.shift()))) await end(taken);
  };
  /** Ends the one sub-workflow task of a flow waiting in Delegate. */
  const endChild = async () => {
    const waiting = await backend.run(({ db }) =>
      db
        .query("flows")
        .withIndex("by_workflow_place_entered", (q) => q.eq("workflow", workflow).eq("place", "step:delegate"))
        .take(10),
    );
    for (const flow of Option.toArray(pick(waiting))) {
      const task = `child-${++children}`;
      await backend.mutation(api.tasks.recordSubWorkflowTask, { flow: flow._id, entryIndex: 0, task });
      await backend.mutation(api.tasks.subWorkflowTaskEnded, { flow: flow._id, entryIndex: 0, endState: "done", fields: {}, task, workflow: "child" });
    }
  };
  const create = async () => {
    tasks.push(await backend.mutation(api.tasks.create, { workflow, fields: { item: tasks.length } }));
  };
  /** Refusals are part of the history: a task can't be withdrawn twice, nor moved while a step runs it. */
  const refused = (attempt: Promise<unknown>) => attempt.then(answerNothing, answerNothing);
  /** Withdraws a task a step runs, so that it ends withdrawn as the run ends. */
  const withdraw = async () => {
    for (const { task } of Option.toArray(pick(running))) {
      await refused(backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "not needed" }));
    }
  };
  /**
   * Withdraws any task: one waiting ends withdrawn at once, and one no step has run yet finishes with no run, which leaves
   * every step's figures as they are without it.
   */
  const withdrawAny = async () => {
    for (const task of Option.toArray(pick(tasks))) {
      await refused(backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "not needed" }));
    }
  };
  const move = async () => {
    for (const task of Option.toArray(pick(tasks))) {
      for (const step of Option.toArray(pick(steps))) await refused(backend.mutation(api.tasks.moveTo, { workflow, task, step }));
    }
  };
  /** Takes every task Polish has, ends every run, and registers the version without Polish. */
  const retirePolish = async () => {
    while (running.length > 0) await endRunning();
    for (let maybeTaken = await takeOne("polish"); Option.isSome(maybeTaken); maybeTaken = await takeOne("polish")) await end(maybeTaken.value);
    await backend.mutation(api.workflows.register, { graph: graphOf("second"), hooks: HOOKS });
    steps = ["draft", "review"];
  };

  // Every kind of history at least once, whatever the seed: a task that fails and retries, one rejected into Polish, one
  // through the sub-workflow step, one withdrawn while Draft runs it, one withdrawn while it waits for Draft, and one moved
  // by hand after it finished.
  for (let index = 0; index < 4; index++) await create();
  for (const taken of Option.toArray(await takeOne("draft"))) {
    await backend.mutation(api.worker.fail, { run: taken.run, error: "broke", measurements: measured() });
  }
  for (const [step, endState] of [
    ["draft", "drafted"],
    ["draft", "drafted"],
    ["review", "rejected"],
    ["review", "approved"],
    ["polish", "polished"],
  ] as const) {
    later(HOUR);
    for (const taken of Option.toArray(await takeOne(step))) {
      await backend.mutation(api.worker.complete, { run: taken.run, workflow, endState, measurements: measured() });
    }
  }
  await endChild();
  for (const taken of Option.toArray(await takeOne("draft"))) {
    await refused(backend.mutation(api.tasks.withdraw, { task: taken.task, endState: "retracted", note: "not needed" }));
    await backend.mutation(api.worker.complete, { run: taken.run, workflow, endState: "drafted", measurements: measured() });
  }
  await create();
  later(HOUR);
  for (const task of Option.toArray(Option.fromUndefinedOr(tasks[tasks.length - 1]))) {
    await backend.mutation(api.tasks.withdraw, { task, endState: "retracted", note: "not needed" });
  }
  for (const task of Option.toArray(Option.fromUndefinedOr(tasks[1]))) {
    await refused(backend.mutation(api.tasks.moveTo, { workflow, task, step: "review" }));
  }

  const polish = () => work("polish");
  const actions = [create, create, () => work("draft"), () => work("draft"), () => work("review"), polish, endRunning, endChild, withdraw, withdrawAny, move];
  for (let index = 0; index < 220; index++) {
    if (index === 110) await retirePolish();
    const maybeAction = pick(index < 110 ? actions : actions.filter((action) => action !== polish));
    for (const action of Option.toArray(maybeAction)) await action();
    // Mostly minutes apart, sometimes most of a day, so the history spans more than a week.
    later(random() < 0.9 ? 30 * 60_000 : 20 * HOUR);
  }
  // Whatever the seed, it ends with a task waiting and one running.
  await create();
  await create();
  await take("draft");
  const flows = await backend.run(({ db }) => db.query("flows").withIndex("by_creation_time").take(1_000));
  const finishes = flows.filter((flow) => flow.place.startsWith("end:")).map((flow) => flow.enteredAt);
  return { backend, finishes };
};

/**
 * What the page draws of a window (dashboard/activity-history.ts): never arrivals. Of a step or an edge, only through
 * `findFinishedWindow`, which needs `finishedThrough` (a line into an end has none), and never its own completions.
 */
const shownWindow = (window: ActivityWindow, isStepOrEdge: boolean) => {
  const maybeFinishedThrough = Option.fromUndefinedOr(window.finishedThrough);
  if (isStepOrEdge && Option.isNone(maybeFinishedThrough)) return { maybeFinishedThrough };
  return {
    maybeCompleted: Option.filter(Option.fromNullOr(window.completed), () => !isStepOrEdge),
    maybeFinishedThrough,
    maybeTime: Option.fromNullOr(window.time),
    maybeWait: Option.fromNullOr(window.wait),
    maybeCpu: Option.fromNullOr(window.cpu),
    maybeUsage: Option.fromNullOr(window.usage),
  };
};
const shownPlace = (place: ActivityMeasurements, isStepOrEdge: boolean) => ({
  maybeRunning: Option.fromNullOr(place.running),
  maybeQueued: Option.fromNullOr(place.queued),
  maybeRunningCount: Option.fromUndefinedOr(place.runningCount),
  maybeQueuedCount: Option.fromUndefinedOr(place.queuedCount),
  windows: {
    1: shownWindow(place.windows[1], isStepOrEdge),
    24: shownWindow(place.windows[24], isStepOrEdge),
    168: shownWindow(place.windows[168], isStepOrEdge),
  },
});
/** Every figure a page draws of a runtime. */
const shownOf = (runtime: ActivityRuntime) => ({
  maybeModelGroups: Option.fromUndefinedOr(runtime.modelGroups),
  workflow: shownPlace(runtime.workflow, false),
  steps: Record.map(runtime.steps, (place) => shownPlace(place, true)),
  edges: Record.map(runtime.edges, (place) => shownPlace(place, true)),
  maybeEnds: Option.map(Option.fromUndefinedOr(runtime.ends), (ends) => Record.map(ends, (place) => shownPlace(place, false))),
});
/** How many windows of steps show a measured time: those the comparison compared figures in, and not only unknowns. */
const measuredStepWindows = (runtime: ActivityRuntime) =>
  Object.values(runtime.steps)
    .flatMap((place) => [place.windows[1], place.windows[24], place.windows[168]])
    .filter((window) => Option.isSome(Option.fromNullOr(window.time))).length;

/**
 * The three answers at `asOf`, read in one transaction as the three queries read them, so that no scheduled function (a
 * hook, a retry's release) runs between them.
 */
const answersAt = async (backend: Backend, asOf: number) => {
  const { whole, now, finished } = await backend.run(async ({ db }) => ({
    whole: await readActivityRuntime(db, { workflow, asOf }),
    now: await readActivityNow(db, { workflow }),
    finished: await readActivityFinished(db, { workflow, asOf }),
  }));
  return { whole, parts: activityRuntimeOf({ asOf, now, maybeFinished: Option.some(finished) }) };
};

/** The ends of the windows to ask at: now, and at and just past each window's edge around some finishes. */
const asOfsOf = (now: number, finishes: ReadonlyArray<number>) => {
  const around = [...finishes].sort((a, b) => a - b).filter((_, index, all) => index % Math.max(1, Math.floor(all.length / 4)) === 0);
  const edgesAfter = (at: number) => [1, 24, 168].flatMap((hours) => [at + hours * HOUR - 1, at + hours * HOUR, at + hours * HOUR + 1]);
  return [now, now + HOUR, ...around.flatMap((at) => [at - 1, at, ...edgesAfter(at)])];
};

describe("the live and the finished answers, put together, show what one answer showed", () => {
  test.each([{ seed: 1 }, { seed: 7 }, { seed: 2027 }])("over the history of seed $seed", async ({ seed }) => {
    const { backend, finishes } = await generate(seed);
    const now = Date.now();
    // The history holds every kind the page must show the same figures for.
    const kinds = await backend.run(async ({ db }) => {
      const runs = await db.query("stepRuns").withIndex("by_creation_time").take(1_000);
      const flows = await db.query("flows").withIndex("by_creation_time").take(1_000);
      const tasks = await db.query("tasks").withIndex("by_creation_time").take(1_000);
      return {
        failed: runs.some((run) => run.status === "failed"),
        delegated: runs.some((run) => run.step === "delegate" && run.status === "ended"),
        retired: runs.some((run) => run.step === "polish" && run.status === "ended"),
        withdrawn: tasks.some((task) => Option.isSome(Option.fromUndefinedOr(task.withdrawn))),
        withdrawnUnrun: tasks.some((task) => Option.isSome(Option.fromUndefinedOr(task.withdrawn)) && !runs.some((run) => run.task === task._id)),
        waiting: flows.some((flow) => flow.place.startsWith("line:") || flow.place.startsWith("manual:")),
        running: runs.some((run) => run.status === "running"),
      };
    });
    expect(kinds).toEqual({ failed: true, delegated: true, retired: true, withdrawn: true, withdrawnUnrun: true, waiting: true, running: true });
    const notes = await backend.run(({ db }) => db.query("taskNotes").withIndex("by_creation_time").take(1_000));
    expect(notes.some((one) => one.note.startsWith("moved by hand"))).toBe(true);

    let measured = 0;
    for (const asOf of asOfsOf(now, finishes)) {
      const { whole, parts } = await answersAt(backend, asOf);
      expect({ asOf, shown: shownOf(parts) }).toEqual({ asOf, shown: shownOf(whole) });
      measured += measuredStepWindows(whole);
    }
    // The comparison is of figures, not only of unknowns: many of the windows compared held measured step times.
    expect(measured).toBeGreaterThan(10);
  });
});

test("without a finished answer every window is unknown, and the live tasks are those followed", async () => {
  const { backend } = await generate(3);
  const now = await backend.query(api.steps.activityNow, { workflow });
  const runtime = activityRuntimeOf({ asOf: Date.now(), now, maybeFinished: Option.none() });
  expect(Option.fromUndefinedOr(runtime.ends)).toEqual(Option.none());
  for (const place of [runtime.workflow, ...Object.values(runtime.steps), ...Object.values(runtime.edges)]) {
    expect(place.windows).toEqual({ 1: UNREAD_WINDOW, 24: UNREAD_WINDOW, 168: UNREAD_WINDOW });
  }
  const whole = await backend.query(api.steps.activityRuntime, { workflow, asOf: Date.now() });
  const tasksOf = (places: ActivityRuntime["steps"]) =>
    Record.map(places, (place) => ({ maybeRunning: Option.fromNullOr(place.running), maybeQueued: Option.fromNullOr(place.queued) }));
  expect(tasksOf(runtime.steps)).toEqual(tasksOf(whole.steps));
});
