import { Option } from "effect";
import type { WorkflowGraph } from "../src/graph";

/**
 * The part of an element the description writes: its text, and whether it shows. It is the DOM's own, so a host passes
 * a real element whichever DOM types it compiles with (TypeScript 6's `hidden` is `boolean | "until-found"`).
 */
export type DescriptionElement = Pick<HTMLElement, "textContent" | "hidden">;

/**
 * Shows the drawn workflow's description (`graph.description`) in `element`, at the top of its view, as plain text; a
 * workflow with none, or only blank text, hides the element so no empty line takes its place.
 */
export const showDescription = (input: { readonly element: DescriptionElement; readonly graph: WorkflowGraph }): void => {
  const description = Option.match(Option.fromUndefinedOr(input.graph.description), { onNone: () => "", onSome: (text) => text.trim() });
  input.element.textContent = description;
  input.element.hidden = description === "";
};
