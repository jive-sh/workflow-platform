import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import type { ActivityModel, ActivityWorkflow } from "../../src/activity";
import type { WorkflowGraph } from "../../src/graph";
import { activityGraph } from "../../dashboard/activity-graph";
import { subscriptionUsageHtml } from "../../dashboard/activity-usage-table";
import { accessWords, figuresOf, graphDifferences, linePanel, pieHtml, stepPanel, topSlices, type StepRun } from "../../dashboard/index";
import { nulls } from "../nulls";
import { entryOf, nth } from "../present";

const now = Date.UTC(2026, 10, 28);
/** What only runs when a page takes it for HTML. */
const script = `<img src=x onerror="alert('&')">`;
const shown = "&lt;img src=x onerror=&quot;alert('&amp;')&quot;&gt;";
const count = (html: string, text: string) => html.split(text).length - 1;

const run: StepRun = {
  taskName: script,
  call: 1,
  endedAt: now,
  maybeEndState: Option.some(script),
  maybeError: Option.none(),
  maybeAgent: Option.some(script),
  maybeModelChoice: Option.none(),
  maybeTokens: Option.some(5),
  maybeCostUsd: Option.some(1),
  transcripts: [{ name: script, maybeHref: Option.some(script) }],
};
const panelOf = (runs: ReadonlyArray<StepRun>) =>
  stepPanel({
    name: script,
    now,
    extra: [script],
    place: { total: 1, tasks: [{ name: script, enteredAt: now, maybeLastNote: Option.some(script), maybeDetail: Option.some(script) }] },
    maybeStats: Option.some({
      calls: 1,
      maybeTokens: Option.none(),
      timePerTaskMs: { median: 1, p90: 1 },
      endStates: [{ end: script, runs: 1 }],
      over: script,
      notes: [script],
    }),
    maybeRuns: Option.some({ runs, from: script }),
  });

describe("words a task, a run or a graph brings are never HTML", () => {
  test("in a step's panel", () => {
    const html = panelOf([run, { ...run, maybeError: Option.some(script), maybeModelChoice: Option.some({ model: script, connector: script }) }]);
    expect(html).not.toContain("<img");
    // The name, the extra line, the task's name, detail and note, the cover, the end, the note and where the runs are from.
    // Then each run's name, agent, link and file, one's end, and the other's error, model and connector.
    expect(count(html, shown)).toBe(9 + 4 + 1 + 4 + 3);
    expect(html).toContain(`<a href="${shown}" target="_blank" rel="noopener">`);
  });

  test("in a line's panel and in the pie", () => {
    const html = linePanel({
      into: script,
      from: script,
      now,
      extra: [script],
      place: { total: 1, tasks: [{ name: script, enteredAt: now, maybeLastNote: Option.none(), maybeDetail: Option.none() }] },
    });
    expect(html).not.toContain("<img");
    expect(count(html, shown)).toBe(4);
    const pie = pieHtml({
      title: script,
      dark: false,
      empty: script,
      slices: [{ maybeStep: Option.some(script), label: script, value: 1, words: script }],
    });
    expect(pie).not.toContain("<img");
    expect(count(pie, `data-step="${shown}"`)).toBe(2);
    expect(pieHtml({ title: script, dark: false, empty: script, slices: [] })).toBe(`<h3>${shown}</h3><p class="jive-empty">${shown}</p>`);
  });
});

describe("what isn't recorded is said, and is never nought", () => {
  test("a run that failed says why, and one without an end state, an agent, a cost or a page says that", () => {
    expect(panelOf([{ ...run, maybeEndState: Option.some("done"), maybeError: Option.some("it broke") }])).toContain("failed: it broke");
    const html = panelOf([
      {
        ...run,
        maybeEndState: Option.none(),
        maybeAgent: Option.none(),
        maybeCostUsd: Option.none(),
        transcripts: [{ name: "log", maybeHref: Option.none() }],
      },
      { ...run, maybeTokens: Option.none(), transcripts: [] },
    ]);
    for (const words of [
      "ended with no end state",
      "agent: not recorded",
      "5 tokens, cost not recorded",
      "Transcript (log): not reachable from this page",
      "no agent, so no tokens or cost",
      "No transcript",
      "none (no agent)",
    ])
      expect(html).toContain(words);
    expect(html).not.toContain("null");
  });

  test("a step without stats, and an empty place", () => {
    const html = stepPanel({ name: "Draft", now, place: { total: 0, tasks: [] }, extra: [], maybeStats: Option.none(), maybeRuns: Option.none() });
    expect(html).toContain("No stats recorded for this step yet.");
    expect(html).toContain("No tasks in this step now.");
    expect(html).not.toContain("Latest finished runs");
  });

  test("the steps a pie adds up have the gray of other steps, and open none", () => {
    const slices = Array.from({ length: 9 }, (_, index) => ({
      maybeStep: Option.some(`step${index}`),
      label: `Step ${index}`,
      value: 9 - index,
      words: "some",
    }));
    const added = topSlices({ slices, wordsOf: (value) => `${value} in all` });
    expect(added.map(({ label }) => label)).toEqual(["Step 0", "Step 1", "Step 2", "Step 3", "Step 4", "Step 5", "other steps"]);
    const html = pieHtml({ title: "Runs", dark: false, empty: "none", slices: added.slice(-2) });
    expect(count(html, "data-step=")).toBe(2);
    expect(count(html, 'data-step="step5"')).toBe(2);
    expect(count(html, "#9a9c98")).toBe(2);
    expect(html).toContain("<title>other steps: 6 in all, 60%</title>");
  });
});

const graph: WorkflowGraph = {
  name: "main",
  budgets: { agents: 1, cpu: 1 },
  events: [{ id: "arrives", kind: "task" }],
  endStates: ["done"],
  steps: [
    { id: "child", kind: "workflow", endStates: ["done"], workflow: { name: "draftIt" } },
    { id: "send", kind: "code", endStates: ["done", "tooOften"], access: { services: [] }, retries: { limit: 3, delayMs: 5, giveUp: "tooOften" } },
  ],
  lines: [{ id: "again", from: { step: "send", endState: "done" }, to: { step: "child" }, limit: { times: 2, giveUp: "done" } }],
};

test("a setting that is gone, new or another one is said in words", () => {
  const { workflow: _workflow, ...alone } = nth(graph.steps, 0);
  const { retries: _retries, access: _access, ...once } = nth(graph.steps, 1);
  const { limit: _limit, ...endless } = nth(graph.lines, 0);
  const without = { ...graph, steps: [alone, once], lines: [endless] };
  const changes = (current: WorkflowGraph, proposed: WorkflowGraph) =>
    Array.from(graphDifferences({ current, proposed }), ([key, difference]) => [key, difference.status === "changed" ? difference.changes : difference.status]);
  expect(changes(graph, without)).toEqual([
    ["step:child", ["It no longer runs the Draft it workflow."]],
    ["step:send", ["It no longer retries a failed run.", "What its code may use changes."]],
    ["line:again", ["Its limit is removed."]],
  ]);
  expect(changes(without, graph)).toEqual([
    ["step:child", ["It runs the Draft it workflow."]],
    ["step:send", ['A failed run is tried up to 3 times, then it ends "tooOften".', "What its code may use changes."]],
    ["line:again", ['It may be travelled at most 2 times, then "done".']],
  ]);
  const other = { ...graph, steps: [{ ...nth(graph.steps, 0), workflow: { name: "checkIt" } }, nth(graph.steps, 1)] };
  expect(changes(graph, other)).toEqual([["step:child", ["It runs the Check it workflow instead of Draft it."]]]);
  expect(changes(graph, structuredClone(graph))).toEqual([]);
});

test("a blocked step keeps its figure, and is blocked without one", () => {
  const badges = (metric: "tasks" | "cost") =>
    figuresOf({
      metric,
      graph,
      innerGraphs: new Map(),
      stats: new Map(),
      waits: new Map(),
      dark: false,
      stepName: (step) => step,
      counts: { lines: [], ends: [], steps: [{ step: "send", tasks: 2, blockedReason: "No room" }] },
    }).badges.steps;
  expect(badges("tasks")).toEqual({ child: "0 running", send: "Blocked · 2 running" });
  expect(badges("cost")).toEqual({ send: "Blocked" });
});

test("a workforce's own words for a service win over the platform's", () => {
  const step = { ...nth(graph.steps, 1), access: { services: ["Tasks", "FileStore", "Own"] } };
  expect(Arr.get(accessWords(step, { Tasks: "its queue" }), 0)).toEqual(Option.some("Can use: its queue, files, Own."));
});

test("a model with no connector shows no account's readings, and matching readings never disclose another connector", () => {
  const windows = [{ window: "5h", remainingPercent: 40 }];
  const model = (connector: string): ActivityModel => ({ name: "writer", icon: "", connector, windows });
  const unbound = { name: "writer", icon: "", windows, subscription: { id: 1, plan: "Max" } };
  const html = subscriptionUsageHtml({ now, choices: [unbound], model: unbound });
  expect(html).toContain("writer");
  expect(html).toContain("Subscription unavailable");
  expect(html).not.toMatch(/60%|Max/);
  const choices = [model("Main"), model("Second"), model("Main")];
  const selected = subscriptionUsageHtml({ now, choices, model: nth(choices, 1) });
  expect(selected).toContain("Second");
  expect(selected).toContain("60%");
  expect(selected).not.toContain("Main");
  const unknown: ActivityModel = { name: "writer", icon: "", connector: "Main" };
  for (const missing of [unknown, { ...unknown, ...nulls("windows") }]) {
    const unavailable = subscriptionUsageHtml({ now, choices: [...choices, missing], model: missing });
    expect(unavailable).toContain("Usage unavailable");
    expect(unavailable).not.toContain("60%");
  }
});

test("a line's label is its guard, else where it leads, else its id, and a line to nowhere is refused", () => {
  const workflow: ActivityWorkflow = {
    id: "w",
    title: "W",
    inputs: [],
    steps: [
      { id: "a", title: "A", description: "", kind: "code" },
      { id: "b", title: "", description: "", kind: "code" },
    ],
    edges: [
      { id: "guarded", from: "a", to: "b", guard: "Yes" },
      { id: "empty", from: "b", to: "a", guard: "" },
      { id: "untitled", from: "a", to: "b" },
    ],
  };
  const { nodes } = activityGraph(workflow);
  expect(["guarded", "empty", "untitled"].map((id) => entryOf(nodes, `line:${id}`))).toMatchObject([{ label: "Yes" }, { label: "A" }, { label: "untitled" }]);
  const nowhere = { ...workflow, edges: [{ id: "lost", from: "a", to: "gone" }] };
  expect(() => activityGraph(nowhere)).toThrow("Unknown endpoint for lost");
});
