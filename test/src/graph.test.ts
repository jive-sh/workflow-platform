import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { computeResourcesOf, lineIdOf, lineOutOfStep, problemsOf, type Travelled, type WorkflowGraph } from "../../src/graph";
import { nth } from "../present";

const line = (from: WorkflowGraph["lines"][number]["from"], to: WorkflowGraph["lines"][number]["to"]) => ({ id: lineIdOf({ from, to }), from, to });

const valid: WorkflowGraph = {
  name: "review",
  endStates: ["approved", "rejected"],
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok", "bad"] }],
  lines: [
    line({ event: "arrive" }, { step: "check" }),
    line({ step: "check", endState: "ok" }, { end: "approved" }),
    line({ step: "check", endState: "bad" }, { end: "rejected" }),
  ],
  budgets: { agents: 0, cpu: 1 },
};

describe("problemsOf", () => {
  test("a complete graph has none", () => {
    expect(problemsOf(valid)).toEqual([]);
  });

  const cases: Array<{ readonly name: string; readonly graph: WorkflowGraph; readonly problem: string }> = [
    {
      name: "an end state with nowhere to go",
      graph: { ...valid, lines: valid.lines.slice(0, 2) },
      problem: "end state bad of step check has nowhere to go",
    },
    {
      name: "a line into an unknown end state",
      graph: { ...valid, lines: [...valid.lines.slice(0, 2), line({ step: "check", endState: "bad" }, { end: "lost" })] },
      problem: "line step.check.bad>end.lost enters unknown workflow end state lost",
    },
    {
      name: "a step no line enters",
      graph: { ...valid, lines: valid.lines.slice(1) },
      problem: "step check has no line into it",
    },
    {
      name: "a list whose tasks that leave it end nowhere",
      graph: {
        ...valid,
        events: [...valid.events, { id: "listed", kind: "list", key: "item", leftAs: "gone" }],
        lines: [...valid.lines, line({ event: "listed" }, { end: "approved" })],
      },
      problem: "event listed ends a task that left its list in gone, which is not an end state of the workflow",
    },
    {
      name: "a list no step syncs",
      graph: {
        ...valid,
        events: [...valid.events, { id: "listed", kind: "list", key: "item", leftAs: "rejected" }],
        lines: [...valid.lines, line({ event: "listed" }, { end: "approved" })],
      },
      problem: "list event listed has no step that syncs it",
    },
    {
      name: "a step syncing an event that is no list",
      graph: { ...valid, steps: [{ id: "check", kind: "code", endStates: ["ok", "bad"], syncs: "arrive" }] },
      problem: "step check syncs arrive, which is not a list event of the workflow",
    },
  ];
  const check = nth(valid.steps, 0);
  const declaring = { ...valid, resources: { source: { provider: "git-host", type: "repository" } } };
  cases.push(
    {
      name: "a step using a resource of a workflow that declares none",
      graph: { ...valid, steps: [{ ...check, access: { services: [], resources: ["source"] } }] },
      problem: "step check uses the resource source, which the workflow does not declare",
    },
    {
      name: "a step using a resource the workflow does not declare, beside one it does",
      graph: { ...declaring, steps: [{ ...check, access: { services: [], resources: ["source", "board"] } }] },
      problem: "step check uses the resource board, which the workflow does not declare",
    },
    {
      name: "a step using a name every object has",
      graph: { ...declaring, steps: [{ ...check, access: { services: [], resources: ["toString"] } }] },
      problem: "step check uses the resource toString, which the workflow does not declare",
    },
    {
      name: "a resource Convex could not store",
      graph: { ...valid, resources: { $source: { provider: "git-host", type: "repository" } } },
      problem: "resource $source has a name that is not a letter followed by letters, digits and underscores",
    },
    {
      name: "a step on two compute worker resources",
      graph: {
        ...valid,
        resources: { small: { provider: "compute", type: "worker" }, large: { provider: "compute", type: "worker" } },
        steps: [{ ...check, access: { services: [], resources: ["small", "large"] } }],
      },
      problem: "step check uses more than one compute worker resource",
    },
    {
      name: "a resource of no type",
      graph: { ...valid, resources: { source: { provider: "git-host", type: "" } } },
      problem: "resource source names no provider or no type",
    },
  );
  test("a step using a declared resource has none", () => {
    expect(problemsOf({ ...declaring, steps: [{ ...check, access: { services: [], resources: ["source"] } }] })).toEqual([]);
  });

  test.each(cases)("finds $name", ({ graph, problem }) => {
    expect(problemsOf(graph)).toContain(problem);
  });
});

describe("computeResourcesOf", () => {
  const check = nth(valid.steps, 0);
  test("names each compute worker resource with the code and agent steps that use it, and no other resource", () => {
    const graph: WorkflowGraph = {
      ...valid,
      resources: { machines: { provider: "compute", type: "worker" }, source: { provider: "git-host", type: "repository" } },
      steps: [
        { ...check, access: { services: [], resources: ["machines", "source"] } },
        { id: "child", kind: "workflow", endStates: ["ok"], access: { services: [], resources: ["machines"] } },
        { id: "plain", kind: "code", endStates: ["ok"] },
      ],
    };
    expect(computeResourcesOf(graph)).toEqual([{ resource: "machines", steps: ["check"] }]);
  });
  test("is empty for a workflow that declares none", () => {
    expect(computeResourcesOf(valid)).toEqual([]);
  });
});

describe("a limit on a line out of a step's end state", () => {
  // Check sends a "bad" item back to itself at most twice; the third time it leaves through "gave up".
  const limited: WorkflowGraph = {
    ...valid,
    endStates: ["approved", "rejected"],
    steps: [{ id: "check", kind: "code", endStates: ["ok", "bad", "gave up"] }],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      line({ step: "check", endState: "ok" }, { end: "approved" }),
      { ...line({ step: "check", endState: "bad" }, { step: "check" }), limit: { times: 2, giveUp: "gave up" } },
      line({ step: "check", endState: "gave up" }, { end: "rejected" }),
    ],
  };
  const back = nth(limited.lines, 2);
  const withLimit = (limit: NonNullable<WorkflowGraph["lines"][number]["limit"]>, at = 2): WorkflowGraph => ({
    ...limited,
    lines: limited.lines.map((one, index) => (index === at ? { ...one, limit } : one)),
  });

  test("a limit giving up through another end state of its step is no problem", () => {
    expect(problemsOf(limited)).toEqual([]);
  });

  test.each([
    { name: "a limit of no travels", graph: withLimit({ times: 0, giveUp: "gave up" }), problem: `line ${back.id} lets a flow travel it at least once` },
    {
      name: "a giveUp that is the end state the line leaves",
      graph: withLimit({ times: 2, giveUp: "bad" }),
      problem: `line ${back.id} gives up through the end state it leaves, bad`,
    },
    {
      name: "a giveUp the step doesn't end in",
      graph: withLimit({ times: 2, giveUp: "lost" }),
      problem: `line ${back.id} gives up through lost, which is not an end state of check`,
    },
    {
      name: "a giveUp whose own line has a limit",
      graph: withLimit({ times: 1, giveUp: "ok" }, 3),
      problem: `line ${back.id} gives up through gave up, whose own line has a limit`,
    },
    {
      name: "a limit on a line out of an event",
      graph: withLimit({ times: 1, giveUp: "gave up" }, 0),
      problem: `line ${nth(limited.lines, 0).id} has a limit, which only a line out of a step's end state has`,
    },
  ])("finds $name", ({ graph, problem }) => {
    expect(problemsOf(graph)).toContain(problem);
  });

  test("a flow travels the limited line until it has as often as the limit, then the giveUp's line, counting only limited lines", () => {
    const leave = (travelled: Travelled) => Option.getOrThrow(lineOutOfStep({ graph: limited, step: "check", endState: "bad", travelled }));
    expect(leave([])).toEqual({ endState: "bad", line: back, travelled: [{ line: back.id, times: 1 }], limitReached: Option.none() });
    expect(leave([{ line: back.id, times: 1 }]).travelled).toEqual([{ line: back.id, times: 2 }]);
    expect(leave([{ line: back.id, times: 2 }])).toEqual({
      endState: "gave up",
      line: nth(limited.lines, 3),
      travelled: [{ line: back.id, times: 2 }],
      limitReached: Option.some(back),
    });
    expect(Option.getOrThrow(lineOutOfStep({ graph: limited, step: "check", endState: "ok", travelled: [] })).travelled).toEqual([]);
  });
});
