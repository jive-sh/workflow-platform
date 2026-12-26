import { expect, test } from "bun:test";
import { Option } from "effect";
import type { WorkflowGraph } from "../../src/graph";
import { optionalField } from "../../src/optional-field";
import { type DescriptionElement, showDescription } from "../../dashboard/description";

const graph = (maybeDescription: Option.Option<string>): WorkflowGraph => ({
  name: "skillRefinement",
  endStates: ["done"],
  events: [],
  steps: [],
  lines: [],
  budgets: { agents: 0, cpu: 1 },
  ...optionalField("description", maybeDescription),
});

const shown = (maybeDescription: Option.Option<string>): DescriptionElement => {
  const element: DescriptionElement = { textContent: "the last workflow's words", hidden: false };
  showDescription({ element, graph: graph(maybeDescription) });
  return element;
};

test("a workflow's description shows at the top of its view, as plain text", () => {
  expect(shown(Option.some("  One feedback item becomes a <b>tested</b> change.\n"))).toEqual({
    textContent: "One feedback item becomes a <b>tested</b> change.",
    hidden: false,
  });
});

test.each([
  { name: "has none", maybeDescription: Option.none() },
  { name: "has only blank text", maybeDescription: Option.some("  \n ") },
])("a workflow that $name hides the description, and drops the last workflow's", ({ maybeDescription }) => {
  expect(shown(maybeDescription)).toEqual({ textContent: "", hidden: true });
});
