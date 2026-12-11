import type { WorkflowGraph } from "../src/graph"

/** The part of an element the description writes: its text, and whether it shows. */
export interface DescriptionElement {
  textContent: string | null
  hidden: boolean
}

/**
 * Shows the drawn workflow's description (`graph.description`) in `element`, at the top of its view, as plain text; a
 * workflow with none, or only blank text, hides the element so no empty line takes its place.
 */
export const showDescription = (input: { readonly element: DescriptionElement; readonly graph: WorkflowGraph }): void => {
  const description = input.graph.description?.trim() ?? ""
  input.element.textContent = description
  input.element.hidden = description === ""
}
