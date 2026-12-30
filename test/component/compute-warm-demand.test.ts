import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { api } from "../../component/_generated/api";
import schema from "../../component/schema";
import { type KeepWarm, TaskSchema, Workflow } from "../../src";
import { optionalField } from "../../src/optional-field";
import { modules } from "./modules";

/**
 * What the launcher's demand decision (`worker.machineDemand`) does with the machines of a workflow that keeps them warm:
 * which idle machines stay, which are drained, and which `always` starts with no task waiting.
 */

const workflow = "reports";
const pool = "jive-compute-test";
const machine = {
  image: "fixture/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "internet" },
  filesystems: [],
} as const;

const graphOf = (keepWarm: KeepWarm) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    keepWarm,
    name: workflow,
    task: TaskSchema.make({ fields: Schema.Struct({ group: Schema.String }) }),
    endStates: ["done"],
    budgets: { cpu: 3, agents: 0 },
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" }, send: { ...Workflow.EVENT_DEFAULTS, kind: "request" } },
    steps: (step) => ({
      render: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: Option.some(machine),
        access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
      publish: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: Option.some(machine),
        access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "render" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "render", endState: "done" }, to: { end: "done" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "send" }, to: { step: "publish" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "publish", endState: "done" }, to: { end: "done" } },
    ],
  }).graph;

const both = ["render", "publish"];
/** A machine the launcher reports, idle and of `step`; one the launcher is about to create is `proposed`. */
interface Live {
  readonly worker: string;
  readonly resource: string;
  readonly step: string;
  readonly proposed: boolean;
}
const idle = (name: string, step: string): Live => ({ worker: `${pool}/${name}`, resource: "machines", step, proposed: false });

/** What a demand is asked about: the live machines, the steps that may run now, the machine limit, and a reservation to confirm. */
interface Asked {
  readonly live: ReadonlyArray<Live>;
  readonly steps: ReadonlyArray<string>;
  readonly maybeMost: Option.Option<number>;
  readonly maybeConfirm: Option.Option<string>;
}
const ASKED = { steps: both, maybeMost: Option.none(), maybeConfirm: Option.none() } as const;

const setUp = async (keepWarm: KeepWarm) => {
  const t = convexTest(schema, modules);
  await t.mutation(api.workflows.register, { graph: graphOf(keepWarm) });
  const demand = (input: Asked) =>
    t.mutation(api.worker.machineDemand, {
      workflow,
      live: input.live.map(({ proposed, ...row }) => ({ ...row, ...(proposed ? { proposed } : {}) })),
      available: [{ resource: "machines", steps: [...input.steps], ...optionalField("most", input.maybeMost) }],
      ...optionalField("confirm", input.maybeConfirm),
    });
  return {
    t,
    demand,
    enqueue: (event: "arrive" | "send") => t.mutation(api.tasks.create, { workflow, event, fields: { group: "a" } }),
    setBudgets: (cpu: number) => t.mutation(api.workflows.setBudgets, { workflow, budgets: { cpu, agents: 0 } }),
    pause: () => t.mutation(api.workflows.setPaused, { workflow, paused: true }),
  };
};

describe("an idle machine with no task waiting for its step", () => {
  test.each([
    { name: "never drains it, as before keepWarm", keepWarm: { kind: "never" } as const, drain: [`${pool}/one`] },
    { name: "idle keeps it", keepWarm: { kind: "idle", seconds: 60 } as const, drain: [] },
    { name: "always keeps it", keepWarm: { kind: "always" } as const, drain: [] },
  ])("$name", async ({ keepWarm, drain }) => {
    const f = await setUp(keepWarm);
    const answer = await f.demand({ ...ASKED, live: [idle("one", "render")], steps: ["render"] });
    expect(answer.drain).toEqual([...drain]);
    expect(answer.start).toEqual([]);
  });

  test("always keeps one of a step's idle machines, and idle keeps them all", async () => {
    const live = [idle("one", "render"), idle("two", "render")];
    expect((await (await setUp({ kind: "always" })).demand({ ...ASKED, live, steps: ["render"] })).drain).toEqual([`${pool}/two`]);
    expect((await (await setUp({ kind: "idle", seconds: 60 })).demand({ ...ASKED, live, steps: ["render"] })).drain).toEqual([]);
  });

  test("a task for its own step goes to it: nothing is drained and nothing started", async () => {
    const f = await setUp({ kind: "idle", seconds: 60 });
    await f.enqueue("arrive");
    expect(await f.demand({ ...ASKED, live: [idle("one", "render")], steps: ["render"] })).toEqual({ start: [], drain: [], more: false });
  });
});

describe("a machine kept warm never blocks another step's waiting task", () => {
  test("when the machine limit has no room, the warm machine is drained, and the task's machine starts once it is gone", async () => {
    const f = await setUp({ kind: "idle", seconds: 60 });
    await f.enqueue("send");
    expect(await f.demand({ ...ASKED, live: [idle("one", "render")], maybeMost: Option.some(1) })).toEqual({ start: [], drain: [`${pool}/one`], more: false });
    expect((await f.demand({ ...ASKED, live: [], maybeMost: Option.some(1) })).start).toEqual(["publish"]);
  });

  test("when the budget has no room, the warm machine is drained too", async () => {
    const f = await setUp({ kind: "always" });
    await f.setBudgets(1);
    await f.enqueue("send");
    expect(await f.demand({ ...ASKED, live: [idle("one", "render")] })).toEqual({ start: [], drain: [`${pool}/one`], more: false });
  });
});

describe("limits drain machines kept warm", () => {
  test("a budget lowered below the machines kept drains the ones over it", async () => {
    const f = await setUp({ kind: "idle", seconds: 60 });
    await f.setBudgets(1);
    expect((await f.demand({ ...ASKED, live: [idle("one", "render"), idle("two", "publish")] })).drain).toEqual([`${pool}/one`]);
  });

  test("a machine limit lowered below the machines kept drains the ones over it", async () => {
    const f = await setUp({ kind: "idle", seconds: 60 });
    expect((await f.demand({ ...ASKED, live: [idle("one", "render"), idle("two", "publish")], maybeMost: Option.some(1) })).drain).toEqual([`${pool}/one`]);
  });

  test.each([
    { name: "a paused workflow", act: (f: Awaited<ReturnType<typeof setUp>>) => f.pause(), steps: both },
    // A step left out of what may run now is one under the spending hold, unbound, or with no model free.
    { name: "a step that can't run now", act: async () => {}, steps: ["publish"] },
  ])("$name keeps no machine warm", async ({ act, steps }) => {
    const f = await setUp({ kind: "always" });
    await act(f);
    expect((await f.demand({ ...ASKED, live: [idle("one", "render")], steps })).drain).toEqual([`${pool}/one`]);
  });
});

describe("always", () => {
  test("starts one machine for each step that declares one, with no task waiting, and no second one", async () => {
    const f = await setUp({ kind: "always" });
    expect((await f.demand({ ...ASKED, live: [] })).start).toEqual(["render", "publish"]);
    expect((await f.demand({ ...ASKED, live: [idle("one", "render")] })).start).toEqual(["publish"]);
    expect((await f.demand({ ...ASKED, live: [idle("one", "render"), idle("two", "publish")] })).start).toEqual([]);
  });

  test.each([
    { name: "a pause", act: (f: Awaited<ReturnType<typeof setUp>>) => f.pause(), maybeMost: Option.none(), steps: both },
    { name: "a budget of 0", act: (f: Awaited<ReturnType<typeof setUp>>) => f.setBudgets(0), maybeMost: Option.none(), steps: both },
    { name: "a machine limit of 0", act: async () => {}, maybeMost: Option.some(0), steps: both },
    { name: "the spending hold, a missing binding or no free model", act: async () => {}, maybeMost: Option.none(), steps: [] },
  ])("starts nothing under $name", async ({ act, maybeMost, steps }) => {
    const f = await setUp({ kind: "always" });
    await act(f);
    expect((await f.demand({ ...ASKED, live: [], steps, maybeMost })).start).toEqual([]);
  });

  test("leaves room to waiting tasks first: with a budget of 1 and a task waiting, only the task's machine starts", async () => {
    const f = await setUp({ kind: "always" });
    await f.setBudgets(1);
    await f.enqueue("send");
    expect((await f.demand({ ...ASKED, live: [] })).start).toEqual(["publish"]);
  });

  test("a reservation it made is confirmed before the machine is created, and refused once the workflow is paused", async () => {
    const f = await setUp({ kind: "always" });
    const proposed = { ...idle("proposed", "render"), proposed: true };
    expect((await f.demand({ ...ASKED, live: [proposed], steps: ["render"], maybeConfirm: Option.some(proposed.worker) })).start).toEqual(["render"]);
    await f.pause();
    expect((await f.demand({ ...ASKED, live: [proposed], steps: ["render"], maybeConfirm: Option.some(proposed.worker) })).start).toEqual([]);
  });
});
