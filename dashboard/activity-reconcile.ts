import { Array as Arr, Option } from "effect";
import { isSame } from "./dom";

/** The ways a diagram's elements listen, which an element takes over from the one that replaces it. */
const handlers = ["onclick", "onkeydown", "onpointerenter", "onpointerleave", "onfocus", "onblur"] as const;
const handOver = <Name extends (typeof handlers)[number]>(current: HTMLElement, next: HTMLElement, name: Name) => {
  current[name] = next[name];
};

/** What else an element takes over from the one that replaces it. */
export type Adopt = (current: Element, next: Element) => void;
export const adoptNothing: Adopt = () => {};

/** What a text or comment says. An element says nothing itself. */
const textOf = (node: Node) => Option.getOrElse(Option.fromNullOr(node.nodeValue), () => "");
const attributeOf = (element: Element, name: string) => Option.fromNullOr(element.getAttribute(name));

/** Siblings that show the same thing before and after an update, even when an optional one appears between them. */
const identity = (node: Node) =>
  node instanceof Element
    ? [
        node.tagName,
        ...[Option.fromUndefinedOr(node.classList[0]), attributeOf(node, "data-outcome"), attributeOf(node, "data-icon"), attributeOf(node, "data-choice")].map(
          (maybeText) => Option.getOrElse(maybeText, () => ""),
        ),
      ].join(" ")
    : node.nodeName;

/** Bring an element up to date without replacing it, so focus, a press in progress and its image stay as they are. */
export function reconcile({ current, next, adopt }: { current: Element; next: Element; adopt: Adopt }) {
  adopt(current, next);
  for (const { name } of Array.from(current.attributes)) if (!next.hasAttribute(name)) current.removeAttribute(name);
  for (const { name, value } of Array.from(next.attributes)) {
    if (!Option.contains(attributeOf(current, name), value)) current.setAttribute(name, value);
  }
  if (current instanceof HTMLElement && next instanceof HTMLElement) {
    for (const name of handlers) handOver(current, next, name);
  }
  reconcileChildren({ current, next, adopt });
}

export function reconcileChildren({ current, next, adopt }: { current: Element; next: Element; adopt: Adopt }) {
  const existing = Map.groupBy(Array.from(current.childNodes), identity);
  /** The first element shown that shows the same thing and isn't taken yet. */
  const take = (node: Node) => Option.flatMap(Option.fromUndefinedOr(existing.get(identity(node))), (alike) => Option.fromUndefinedOr(alike.shift()));
  const pairs = Array.from(next.childNodes, (node) => ({ node, maybeMatch: take(node) }));
  // Remove first, so the elements that stay keep their place in the document and their focus.
  for (const unmatched of existing.values()) for (const node of unmatched) node.remove();
  // What is left stands in the order it had. Each kept node goes before the first of them that isn't placed yet.
  const waiting = Array.from(current.childNodes);
  for (const { node, maybeMatch } of pairs) {
    const kept = Option.getOrElse(maybeMatch, () => node);
    const maybeCursor = Arr.head(waiting);
    if (isSame(maybeCursor, kept)) waiting.shift();
    else {
      Option.match(maybeCursor, {
        onNone: () => current.append(kept),
        onSome: (cursor) => {
          current.insertBefore(kept, cursor);
        },
      });
      const place = waiting.findIndex((one) => one === kept);
      if (place >= 0) waiting.splice(place, 1);
    }
    if (Option.isNone(maybeMatch)) continue;
    const match = maybeMatch.value;
    if (match instanceof Element && node instanceof Element) reconcile({ current: match, next: node, adopt });
    else if (textOf(match) !== textOf(node)) match.nodeValue = textOf(node);
  }
}
