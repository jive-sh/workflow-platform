import { expect, test } from "bun:test"
import type { WorkflowGraph } from "../src/graph"
import { type DescriptionElement, showDescription } from "./description"

const graph = (description?: string): WorkflowGraph => ({
  name: "skillRefinement",
  endStates: ["done"],
  events: [],
  steps: [],
  lines: [],
  budgets: { agents: 0, cpu: 1 },
  ...(description === undefined ? {} : { description }),
})

const shown = (description?: string): DescriptionElement => {
  const element: DescriptionElement = { textContent: "the last workflow's words", hidden: false }
  showDescription({ element, graph: graph(description) })
  return element
}

test("a workflow's description shows at the top of its view, as plain text", () => {
  expect(shown("  One feedback item becomes a <b>tested</b> change.\n")).toEqual({ textContent: "One feedback item becomes a <b>tested</b> change.", hidden: false })
})

test.each([
  { name: "has none", description: undefined },
  { name: "has only blank text", description: "  \n " },
])("a workflow that $name hides the description, and drops the last workflow's", ({ description }) => {
  expect(shown(description)).toEqual({ textContent: "", hidden: true })
})
