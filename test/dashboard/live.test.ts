import { expect, mock, spyOn, test } from "bun:test";
import { Option } from "effect";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import type { WorkflowGraph } from "../../src/graph";
import type { ActivityRuntime } from "../../src/activity";
import { activityRuntimeOf } from "../../src/activity-parts";
import { graphDifferences, INSPECTION_DEFAULTS, mountWorkflowInspection, type WorkforceQueries } from "../../dashboard/index";
import { jsonNull, nulls } from "../nulls";
import { standIn } from "../stand-in";
import { nth } from "../present";

const graph: WorkflowGraph = {
  name: "review",
  budgets: { cpu: 1, agents: 1 },
  events: [{ id: "review", kind: "task" }],
  resources: { model: { provider: "agentic", type: "generative-inference" } },
  steps: [
    {
      id: "review",
      kind: "agent",
      endStates: ["again", "done"],
      access: { services: ["AgentRunner", "Reports"], resources: ["model"] },
      activity: { title: "Review work", description: "Read <draft>." },
    },
  ],
  lines: [
    { id: "first", from: { event: "review" }, to: { step: "review" } },
    { id: "step.review:again>review", from: { step: "review", endState: "again" }, to: { step: "review" }, limit: { times: 2, giveUp: "done" } },
    { id: "finish", from: { step: "review", endState: "done" }, to: { end: "review" } },
  ],
  endStates: ["review"],
};

const step = { workflow: graph.name, key: "step:review", label: "Review work" } as const;
const line = { workflow: graph.name, key: "line:step.review:again>review", label: "again" } as const;
const queries: WorkforceQueries = {
  workflow: makeFunctionReference("workflow"),
  counts: makeFunctionReference("counts"),
  tasksAt: makeFunctionReference("tasksAt"),
  stepStats: makeFunctionReference("stepStats"),
  stepRuns: makeFunctionReference("stepRuns"),
  task: makeFunctionReference("task"),
};

// Only the inspection hosts are present. No document, canvas, layout engine or network is needed.
const elementsOf = () => {
  const close = new EventTarget();
  const host = () =>
    Object.assign(standIn<HTMLElement>(new EventTarget()), {
      classList: { add() {}, toggle() {}, remove() {} },
      innerHTML: "",
      hidden: false,
      querySelector: () => close,
    });
  const pie = Object.assign(host(), { closest: () => ({ getAttribute: () => "review" }) });
  const picker = Object.assign(standIn<HTMLSelectElement>(new EventTarget()), { value: "", innerHTML: "", hidden: false });
  return { panel: host(), picker, pie, close };
};

test("a proposal describes the original step, line and end keys without live data", () => {
  const elements = elementsOf();
  const { panel, pie, picker } = elements;
  const differences = graphDifferences({ current: { ...graph, steps: [], endStates: [], lines: [] }, proposed: graph });
  const inspection = mountWorkflowInspection({ ...INSPECTION_DEFAULTS, graph, elements, maybeCompare: Option.some({ side: "proposed", differences }) });
  expect(picker.hidden).toBe(true);
  expect(pie.hidden).toBe(true);
  inspection.select(step);
  expect(panel.hidden).toBe(false);
  expect(panel.innerHTML).toContain("New in the proposed version.");
  expect(panel.innerHTML).toContain("Read &lt;draft&gt;.");
  expect(panel.innerHTML).toContain("Model priority: model");
  expect(panel.innerHTML).toContain("Can use: agents, Reports.");
  expect(panel.innerHTML).toContain("no tasks or runs");
  inspection.select(line);
  expect(panel.innerHTML).toContain("Line into Review work");
  expect(panel.innerHTML).toContain("At most 2 times");
  expect(panel.innerHTML).toContain("nothing waits on it");
  inspection.select({ ...step, key: "end:review", label: "Review end" });
  expect(panel.innerHTML).toContain("Review end");
  expect(panel.innerHTML).toContain("New in the proposed version.");
  inspection.destroy();
});

const stats = {
  calls: 3,
  running: 1,
  endStates: [{ endState: "done", runs: 2 }],
  spend: { fresh: 100, output: 10, cacheRead: 20, cacheWrite: 5, costUsd: 1.25 },
  wallSeconds: 45,
  perTask: { wallSeconds: { median: 12, p90: 22 } },
};
const run = {
  task: "first",
  call: 2,
  endedAt: 100,
  endState: "done",
  agent: "editor",
  modelChoice: { resource: "private-routing-key", model: "Writer <2>", connector: "Research & Editing" },
  spend: stats.spend,
  transcripts: [{ name: "log", ref: "ref" }],
};
const { endedAt: _endedAt, ...unfinished } = run;
const page = {
  page: [{ task: "first", fields: { title: "First" }, enteredAt: 10, note: "Check this", run: { worker: "worker", call: 2 } }],
  isDone: true,
  continueCursor: "",
};
const counts = (tasks: number) => ({
  steps: [{ step: "review", tasks, modelPriority: ["installed"], blockedReason: "No capacity" }],
  lines: [{ line: "step.review:again>review", tasks: 1 }],
  ends: [],
});

/** What the workforce answers each query with. */
const answerOf = async (ref: WorkforceQueries[keyof WorkforceQueries]): Promise<unknown> => {
  if (ref === queries.tasksAt) return page;
  if (ref === queries.stepStats) return stats;
  if (ref === queries.stepRuns) return { ...page, page: [unfinished, run] };
  if (ref === queries.task) return { fields: { title: "Finished" } };
  if (ref === queries.workflow) return { graph, version: "1" };
  if (ref === queries.counts) return counts(2);
  throw new Error("Unexpected query");
};

const liveInspection = (definition = graph, findDiagramReadings: () => Option.Option<ActivityRuntime> = () => Option.none()) => {
  const client = new ConvexClient("https://test.convex.cloud", { disabled: true });
  const stop = mock(() => {});
  // Nobody asks the subscription for what it holds: the page keeps what it was told.
  const unasked = () => {
    throw new Error("the page asked its subscription");
  };
  const updates = spyOn(client, "onUpdate").mockReturnValue(Object.assign(stop, { unsubscribe: stop, getCurrentValue: unasked, getQueryLogs: unasked }));
  const read = mock(answerOf);
  Object.assign(client, { query: read });
  const elements = elementsOf();
  const inspection = mountWorkflowInspection({
    ...INSPECTION_DEFAULTS,
    graph: definition,
    elements,
    maybeLive: Option.some({ client, queries }),
    findTaskName: (fields) => Option.some(String(fields["title"])),
    findFileHref: (file) => Option.some("/files/" + file.ref),
    serviceWords: { Reports: "reports" },
    findDiagramReadings,
  });
  const [ref, args, update, ...told] = nth(updates.mock.calls, 0);
  expect(ref).toBe(queries.counts);
  expect(args).toEqual({ workflow: definition.name });
  return { ...elements, ...inspection, read, update, fail: Option.getOrThrow(Option.fromUndefinedOr(nth(told, 0))), stop };
};

test("selections before counts, live refresh, all-time stats, transcripts, close and pie selection", async () => {
  const view = liveInspection();
  view.select(step);
  view.update(counts(1));
  await Bun.sleep(0);
  expect(view.pie.innerHTML).toContain("1 task, 100%");
  expect(view.read).toHaveBeenCalledWith(queries.stepStats, { workflow: graph.name, step: "review", since: 0 });
  for (const text of [
    "1 task in this step",
    "First",
    "Check this",
    "run by worker, try 2",
    "agents, reports",
    "Blocked: No capacity",
    "Model priority: installed",
    "Stats, all runs so far",
    "median 12 s",
    "135 tokens",
    "Finished, try 2",
    "agent: editor",
    'href="/files/ref"',
  ]) {
    expect(view.panel.innerHTML).toContain(text);
  }
  expect(view.panel.innerHTML).toContain("Writer &lt;2&gt; via Research &amp; Editing");
  expect(view.panel.innerHTML).not.toContain("private-routing-key");
  expect([...view.panel.innerHTML.matchAll(/Finished, try 2/g)]).toHaveLength(1);
  view.update(counts(4));
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("4 tasks in this step");
  expect(view.pie.innerHTML).toContain("4 tasks, 100%");
  view.close.dispatchEvent(new Event("click"));
  view.update(counts(3));
  expect(view.panel.hidden).toBe(true);
  for (const [metric, value] of [
    ["cost", "$1.25"],
    ["time", "45 s"],
    ["tokens", "135 tokens"],
  ] as const) {
    view.picker.value = metric;
    view.picker.dispatchEvent(new Event("change"));
    await Bun.sleep(0);
    expect(view.pie.innerHTML).toContain(value);
  }
  view.pie.dispatchEvent(new Event("click"));
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("Step: Review work");
  expect(view.panel.innerHTML).not.toContain("left out");
  expect(view.pie.innerHTML).not.toContain("left out");
  view.destroy();
});

test("a step with more runs than one read counts says, in words, that its stats cover only its newest runs", async () => {
  const view = liveInspection();
  const countedSince = Date.now() - 2 * 86_400_000;
  view.read.mockImplementation((ref) => (ref === queries.stepStats ? Promise.resolve({ ...stats, countedSince }) : answerOf(ref)));
  view.update(counts(1));
  view.select(step);
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("Stats, runs that started in the last 2 days");
  expect(view.panel.innerHTML).toContain("This step has more runs than one read can count, so older runs are left out of these stats.");
  view.picker.value = "time";
  view.picker.dispatchEvent(new Event("change"));
  await Bun.sleep(0);
  const note = "Only the newest runs are counted for Review work: it has more runs than one read can count, so older ones are left out.";
  expect(view.pie.innerHTML).toContain(note);
  view.destroy();
});

test("the panel names a step's outcomes by the labels on its lines, as the diagram does", async () => {
  const labelled = { ...graph, lines: graph.lines.map((each) => (each.id === "finish" ? { ...each, guard: "Review passed" } : each)) };
  const view = liveInspection(labelled);
  view.select(step);
  view.update(counts(1));
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("<li>Review passed: 2 runs</li>");
  expect(view.panel.innerHTML).toContain('ended "Review passed"');
  expect(view.panel.innerHTML).not.toContain("done:");
  expect(view.panel.innerHTML).not.toContain('"done"');
  view.select(line);
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("At most 2 times, then &quot;Review passed&quot;.");
  expect(view.panel.innerHTML).toContain("Review work ending &quot;again&quot;");
  view.destroy();
});

test("a newer selection wins and disposal prevents reads and late writes to reused elements", async () => {
  const view = liveInspection();
  view.update(counts(1));
  const pending = Promise.withResolvers<typeof page>();
  view.read.mockReturnValueOnce(pending.promise);
  view.select(step);
  view.select(line);
  await Bun.sleep(0);
  expect(view.read).toHaveBeenCalledWith(queries.tasksAt, {
    workflow: graph.name,
    place: { line: "step.review:again>review" },
    paginationOpts: { numItems: 20, ...nulls("cursor") },
  });
  expect(view.panel.innerHTML).toContain("1 task waiting");
  pending.resolve(page);
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("Queue into Review work");
  view.select({ ...step, workflow: "other" });
  expect(view.panel.innerHTML).toContain("Queue into Review work");
  view.select(step);
  view.picker.value = "time";
  view.picker.dispatchEvent(new Event("change"));
  view.destroy();
  view.destroy();
  expect(view.stop).toHaveBeenCalledTimes(1);
  expect(view.panel.hidden).toBe(true);
  expect(view.pie.innerHTML).toBe("");
  const reads = view.read.mock.calls.length;
  view.panel.innerHTML = view.pie.innerHTML = "reused";
  view.update(counts(5));
  view.select(line);
  view.picker.dispatchEvent(new Event("change"));
  view.pie.dispatchEvent(new Event("click"));
  await Bun.sleep(0);
  expect(view.read).toHaveBeenCalledTimes(reads);
  expect(view.panel.innerHTML).toBe("reused");
  expect(view.pie.innerHTML).toBe("reused");
});

test("a selection is read once the counts are there, and what fails is said as text", async () => {
  const view = liveInspection();
  view.select(step);
  await Bun.sleep(0);
  expect(view.read).not.toHaveBeenCalled();
  expect(view.panel.hidden).toBe(true);
  view.read.mockRejectedValue(new Error("<broken>"));
  view.update(counts(1));
  // A read is tried again three times, each time after a longer wait.
  for (let tries = 0; tries < 80 && !view.panel.innerHTML; tries++) await Bun.sleep(100);
  expect(view.panel.innerHTML).toContain("Could not read this from the workflow platform: &lt;broken&gt;");
  expect(view.panel.innerHTML).not.toContain("<broken>");
  view.destroy();
}, 20_000);

test("a slice that stands for no step opens nothing", async () => {
  const view = liveInspection();
  view.update(counts(1));
  for (const slice of [{ closest: () => jsonNull }, { closest: () => ({ getAttribute: () => jsonNull }) }, { closest: () => ({ getAttribute: () => "" }) }]) {
    Object.assign(view.pie, slice);
    view.pie.dispatchEvent(new Event("click"));
    await Bun.sleep(0);
    expect(view.panel.innerHTML).toBe("");
  }
  view.destroy();
});

test("a group's model priority names each choice's account from the diagram's readings, and the models alone without them", async () => {
  const grouped: WorkflowGraph = {
    ...graph,
    resources: { model: { provider: "agentic", type: "generative-inference" }, spare: { provider: "agentic", type: "generative-inference" } },
    modelGroups: {
      writers: {
        kind: "agent",
        choices: [
          { resource: "model", model: "claude-opus-5-5" },
          { resource: "spare", model: "claude-opus-5-5" },
        ],
      },
    },
    steps: [{ ...nth(graph.steps, 0), modelGroup: "writers" }],
  };
  const readings = activityRuntimeOf({
    asOf: 0,
    now: {
      modelGroups: {
        writers: {
          choices: [
            { icon: "claude", name: "claude-opus-5-5", connector: "First account" },
            { icon: "claude", name: "claude-opus-5-5" },
          ],
          active: 0,
        },
      },
      workflow: nulls("running", "queued"),
      steps: {},
      edges: {},
    },
    maybeFinished: Option.none(),
  });
  for (const { maybeReadings, words } of [
    { maybeReadings: Option.some(readings), words: "Model priority: claude-opus-5-5 via First account → claude-opus-5-5<" },
    { maybeReadings: Option.none(), words: "Model priority: claude-opus-5-5 → claude-opus-5-5<" },
  ]) {
    const view = liveInspection(grouped, () => maybeReadings);
    view.update(counts(1));
    view.select(step);
    await Bun.sleep(0);
    expect(view.panel.innerHTML).toContain(words);
    view.destroy();
  }
});

test("a code step in a group shows its group's models, no cost, and the id of a task that is gone", async () => {
  const grouped = {
    ...graph,
    modelGroups: { judges: { kind: "decision" as const, choices: [{ resource: "model", model: "Judge" }] } },
    steps: [{ ...nth(graph.steps, 0), kind: "code" as const, modelGroup: "judges" }],
  };
  const view = liveInspection(grouped);
  const answer = Option.getOrThrow(Option.fromUndefinedOr(view.read.getMockImplementation()));
  view.read.mockImplementation(async (ref) => (ref === queries.task ? jsonNull : answer(ref)));
  view.update(counts(1));
  view.select(step);
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("Model priority: Judge<");
  expect(view.panel.innerHTML).toContain("first, try 2");
  expect(view.panel.innerHTML).toContain("no agent, so no tokens or cost");
  expect(view.panel.innerHTML).not.toContain("$1.25");
  view.destroy();
});

test("a step whose workflow isn't registered says so", async () => {
  const view = liveInspection({ ...graph, steps: [{ id: "review", endStates: ["done"], kind: "workflow", workflow: { name: "gone" } }] });
  const answer = Option.getOrThrow(Option.fromUndefinedOr(view.read.getMockImplementation()));
  view.read.mockImplementation(async (ref) => (ref === queries.workflow ? jsonNull : answer(ref)));
  view.update(counts(1));
  view.select(step);
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("No finished run yet. The Gone workflow is not registered.");
  view.destroy();
});

test("a difference in an element's panel is text", async () => {
  const elements = elementsOf();
  const differences = new Map([[step.key, { status: "changed" as const, changes: ["It <changes>."] }]]);
  const inspection = mountWorkflowInspection({ ...INSPECTION_DEFAULTS, graph, elements, maybeCompare: Option.some({ side: "current", differences }) });
  inspection.select(step);
  expect(elements.panel.innerHTML).toContain("<strong>Changed in the proposed version:</strong><p>It &lt;changes&gt;.</p>");
  inspection.destroy();
});

test("child inspection uses the child workflow for agent runs and the parent for step totals", async () => {
  const view = liveInspection({ ...graph, name: "parent", steps: [{ id: "review", endStates: ["done"], kind: "workflow", workflow: { name: "review" } }] });
  view.update(counts(1));
  view.select({ ...step, workflow: "parent" });
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("1 waiting on its lines, 2 being worked on");
  expect(view.panel.innerHTML).toContain("Finished, try 2");
  expect(view.read).toHaveBeenCalledWith(queries.stepStats, { workflow: "parent", step: "review", since: 0 });
  expect(view.read).toHaveBeenCalledWith(queries.stepRuns, { workflow: "review", step: "review", paginationOpts: { numItems: 18, ...nulls("cursor") } });
  view.fail(new Error("<unavailable>"));
  expect(view.pie.innerHTML).toContain("&lt;unavailable&gt;");
  expect(view.panel.hidden).toBe(true);
  view.destroy();
});

test("a step with tasks moved to it by hand says how many, and lists its queue in the order it takes them", async () => {
  const view = liveInspection();
  view.update({ ...counts(1), manual: [{ step: "review", tasks: 2 }] });
  view.select(step);
  await Bun.sleep(0);
  expect(view.read).toHaveBeenCalledWith(queries.tasksAt, {
    workflow: graph.name,
    place: { inFrontOf: "review" },
    paginationOpts: { numItems: 20, ...nulls("cursor") },
  });
  // Two moved by hand, and one waiting on the line back into the step.
  for (const text of ["3 tasks waiting for this step, in the order it takes them", "2 tasks were moved here by hand and are waiting.", "1. First"]) {
    expect(view.panel.innerHTML).toContain(text);
  }
  view.update({ ...counts(1), manual: [{ step: "review", tasks: 1 }] });
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("2 tasks waiting for this step, in the order it takes them");
  expect(view.panel.innerHTML).toContain("1 task was moved here by hand and is waiting.");
  view.destroy();
});

test("a step with no task moved to it by hand reads no queue and shows none, from a server that sends no count of them too", async () => {
  // A server before 7.3.0 sends no `manual`; a newer one names only the steps that have such tasks.
  for (const told of [counts(1), { ...counts(1), manual: [{ step: "elsewhere", tasks: 3 }] }]) {
    const view = liveInspection();
    view.update(told);
    view.select(step);
    await Bun.sleep(0);
    expect(view.panel.innerHTML).toContain("1 task in this step");
    expect(view.panel.innerHTML).not.toContain("by hand");
    expect(view.panel.innerHTML).not.toContain("waiting for this step");
    expect(view.read).not.toHaveBeenCalledWith(queries.tasksAt, expect.objectContaining({ place: { inFrontOf: "review" } }));
    view.destroy();
  }
});

test("the sentence about a sub-workflow counts the tasks moved to its steps by hand", async () => {
  const view = liveInspection({ ...graph, name: "parent", steps: [{ id: "review", endStates: ["done"], kind: "workflow", workflow: { name: "review" } }] });
  const answer = Option.getOrThrow(Option.fromUndefinedOr(view.read.getMockImplementation()));
  view.read.mockImplementation(async (ref) => (ref === queries.counts ? { ...counts(2), manual: [{ step: "review", tasks: 2 }] } : answer(ref)));
  view.update(counts(1));
  view.select({ ...step, workflow: "parent" });
  await Bun.sleep(0);
  expect(view.panel.innerHTML).toContain("Inside the Review work workflow: 3 waiting, 2 of them moved to a step by hand, 2 being worked on in its steps.");
  view.destroy();
});
