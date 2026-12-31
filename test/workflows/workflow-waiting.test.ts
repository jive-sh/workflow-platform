import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import type { WorkflowGraph } from "../../src/graph";
import { graphHashOf } from "../../src/registration-summary";
import { couldHandOut, findWaitedStep } from "../../src/workflows/waiting";
import { graphOf, SERVER, start, type Server, tally } from "./workflow-server";

/**
 * What a long-lived worker watches between takes (`workflowFunctions`' `waiting`): of the steps it serves, those that
 * could hand out a task now, each with the flows at the head of its queues and nothing else.
 */
const WRITE = { workflow: "review", step: "write" };
const COUNT = { workflow: "tally", step: "count" };
const free = { paused: false, heads: ["f1"], running: 0, limit: 1 };

/** What the app says of `steps` from the graph it installs, beside the steps it names (`readTakeableSteps`). */
const installedOf = (graph: WorkflowGraph, steps: ReadonlyArray<string>) => ({
  graphHash: graphHashOf(graph),
  steps: steps.flatMap((step) => Option.toArray(Option.map(findWaitedStep(graph, step), ({ budget, places }) => ({ step, budget, places: [...places] })))),
});

const waiting = async (stepStates: Server["stepStates"], steps: ReadonlyArray<object>) => {
  const started = await start({ ...SERVER, stepStates });
  return started.read("waiting", { steps });
};

describe("a step a waiting worker serves", () => {
  test("is answered with its workflow, its step and the flows at its heads, and nothing of a task", async () => {
    const answer = await waiting({ "review/write": { ...free, heads: ["f1", "f2"], inProgress: 3 } }, [WRITE]);
    expect(answer).toEqual([{ workflow: "review", step: "write", heads: ["f1", "f2"] }]);
  });

  test("is answered in the order asked, of every installed workflow", async () => {
    const answer = await waiting({ "review/write": free, "tally/count": { ...free, heads: ["f9"] } }, [COUNT, WRITE]);
    expect(answer).toEqual([
      { workflow: "tally", step: "count", heads: ["f9"] },
      { workflow: "review", step: "write", heads: ["f1"] },
    ]);
  });

  test.each([
    { name: "while its workflow is paused", state: { ...free, paused: true } },
    { name: "while no task waits at it", state: { ...free, heads: [] } },
    { name: "while its budget is full", state: { ...free, running: 1 } },
    { name: "while its budget is 0", state: { ...free, limit: 0 } },
  ])("is left out $name", async ({ state }) => {
    expect(await waiting({ "review/write": state }, [WRITE])).toEqual([]);
  });

  test("is left out when it isn't registered, or its workflow isn't installed here", async () => {
    expect(await waiting({}, [WRITE, { workflow: "elsewhere", step: "write" }])).toEqual([]);
  });

  test("is asked of its workflow's component once, together with the other steps named of that workflow", async () => {
    const server = { ...SERVER, stepStates: { "review/write": free, "review/check": free } };
    const started = await start(server);
    const answer = await started.read("waiting", { steps: [WRITE, COUNT, { workflow: "review", step: "check" }] });
    expect(answer).toEqual([
      { workflow: "review", step: "write", heads: ["f1"] },
      { workflow: "review", step: "check", heads: ["f1"] },
    ]);
    expect(started.asked("takeableSteps")).toEqual([
      { workflow: "review", steps: ["write", "check"], installed: installedOf(graphOf(server), ["write", "check"]) },
      { workflow: "tally", steps: ["count"], installed: installedOf(tally.graph, ["count"]) },
    ]);
  });

  test("that it doesn't name is never answered", async () => {
    expect(await waiting({ "review/write": free, "tally/count": free }, [COUNT])).toEqual([{ workflow: "tally", step: "count", heads: ["f1"] }]);
  });
});

describe("whether a step could hand out a task", () => {
  test.each([
    { name: "a free step with a task", state: free, could: true },
    { name: "a paused one", state: { ...free, paused: true }, could: false },
    { name: "one with no task", state: { ...free, heads: [] }, could: false },
    { name: "one whose budget is full", state: { ...free, running: 2, limit: 2 }, could: false },
    { name: "one with room left", state: { ...free, running: 1, limit: 2 }, could: true },
  ])("is $could for $name", ({ state, could }) => {
    expect(couldHandOut(state)).toBe(could);
  });
});
