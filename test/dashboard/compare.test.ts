import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { lineIdOf, type GraphLine, type WorkflowGraph } from "../../src/graph";
import { type Difference, findDifferenceMark, graphDifferences } from "../../dashboard/compare";
import { nth } from "../present";

const line = (from: GraphLine["from"], to: GraphLine["to"]): GraphLine => ({ id: lineIdOf({ from, to }), from, to });

/**
 * Review drafts an item, then a judge decides: a winner is installed, a loser is drafted again at most twice, and an
 * item that gave up waits until its inputs change. Two change events on one field resume different end states.
 */
const reviewGraph: WorkflowGraph = {
  name: "reviewItems",
  endStates: ["installed", "gave up", "failed"],
  budgets: { agents: 1, cpu: 1 },
  events: [
    { id: "arrives", kind: "task" },
    { id: "inputsChangeAfterGaveUp", kind: "change", field: "inputs", resumes: "gave up" },
    { id: "inputsChangeAfterFailed", kind: "change", field: "inputs", resumes: "failed" },
  ],
  steps: [
    { id: "draftChange", kind: "agent", endStates: ["drafted", "failed"], access: { services: [] } },
    { id: "judge", kind: "agent", endStates: ["wins", "loses", "gave up"], access: { services: [] } },
    { id: "install", kind: "code", endStates: ["installed"], access: { services: [] } },
  ],
  lines: [
    line({ event: "arrives" }, { step: "draftChange" }),
    line({ event: "inputsChangeAfterGaveUp" }, { step: "draftChange" }),
    line({ event: "inputsChangeAfterFailed" }, { step: "draftChange" }),
    line({ step: "draftChange", endState: "drafted" }, { step: "judge" }),
    line({ step: "draftChange", endState: "failed" }, { end: "failed" }),
    line({ step: "judge", endState: "wins" }, { step: "install" }),
    { ...line({ step: "judge", endState: "loses" }, { step: "draftChange" }), limit: { times: 2, giveUp: "gave up" } },
    line({ step: "judge", endState: "gave up" }, { end: "gave up" }),
    line({ step: "install", endState: "installed" }, { end: "installed" }),
  ],
};

describe("graphDifferences", () => {
  /** The proposal: Verify case checks each draft before the judge, and Install's failure gets its own end state. */
  const proposed: WorkflowGraph = {
    ...reviewGraph,
    endStates: [...reviewGraph.endStates, "case invalid"],
    steps: [
      nth(reviewGraph.steps, 0),
      { id: "verifyCase", kind: "code", endStates: ["valid", "invalid"], access: { services: [] } },
      nth(reviewGraph.steps, 1),
      { ...nth(reviewGraph.steps, 2), endStates: ["installed", "failed"] },
    ],
    lines: [
      ...reviewGraph.lines.filter((each) => each.id !== "step.draftChange.drafted>step.judge"),
      line({ step: "draftChange", endState: "drafted" }, { step: "verifyCase" }),
      line({ step: "verifyCase", endState: "valid" }, { step: "judge" }),
      line({ step: "verifyCase", endState: "invalid" }, { end: "case invalid" }),
      line({ step: "install", endState: "failed" }, { end: "failed" }),
    ],
  };

  test("finds what a proposal adds, removes and changes, each change in words", () => {
    const differences = graphDifferences({ current: reviewGraph, proposed });
    expect(Option.fromUndefinedOr(differences.get("step:verifyCase"))).toEqual(Option.some({ status: "added" }));
    expect(Option.fromUndefinedOr(differences.get("decision:verifyCase"))).toEqual(Option.some({ status: "added" }));
    expect(Option.fromUndefinedOr(differences.get("end:case invalid"))).toEqual(Option.some({ status: "added" }));
    expect(Option.fromUndefinedOr(differences.get("line:step.draftChange.drafted>step.judge"))).toEqual(Option.some({ status: "removed" }));
    expect(Option.fromUndefinedOr(differences.get("step:install"))).toEqual(Option.some({ status: "changed", changes: ['New end states: "failed".'] }));
    // Install now has two end states, so it gets a decision.
    expect(Option.fromUndefinedOr(differences.get("decision:install"))).toEqual(Option.some({ status: "added" }));
    expect(differences.has("step:judge")).toBe(false);
  });

  test("marks additions only on the proposed side, removals only on the current side, changes on both", () => {
    const maybeTag = (difference: Difference, side: "current" | "proposed") => Option.map(findDifferenceMark({ difference, side }), ({ tag }) => tag);
    expect(maybeTag({ status: "added" }, "proposed")).toEqual(Option.some("NEW"));
    expect(maybeTag({ status: "added" }, "current")).toEqual(Option.none());
    expect(maybeTag({ status: "removed" }, "current")).toEqual(Option.some("REMOVED"));
    expect(maybeTag({ status: "removed" }, "proposed")).toEqual(Option.none());
    expect(maybeTag({ status: "changed", changes: [] }, "current")).toEqual(Option.some("CHANGED"));
    expect(maybeTag({ status: "changed", changes: [] }, "proposed")).toEqual(Option.some("CHANGED"));
  });
});
