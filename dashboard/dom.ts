import { Option } from "effect";

/** The first element in another that matches. */
export const findIn = (parent: ParentNode, selector: string): Option.Option<HTMLElement> => Option.fromNullOr(parent.querySelector<HTMLElement>(selector));

/** The element another is in, where the caller put it there. */
export const parentOf = (child: Element): HTMLElement => Option.getOrThrow(Option.fromNullOr(child.parentElement));

/** Whether an element, or one around it, matches. */
export const isWithin = (element: Element, selector: string): boolean => Option.isSome(Option.fromNullOr(element.closest(selector)));

/** The element an event is on; none for one on the page or a text. */
export const targetOf = (event: Event): Option.Option<Element> =>
  Option.filter(Option.fromNullOr(event.target), (target): target is Element => target instanceof Element);

/** Whether it is this very object. Effect's own comparison takes two alike for one, such as two elements of a kind. */
export const isSame = <Item extends object>(maybeItem: Option.Option<Item>, item: Item): boolean => Option.exists(maybeItem, (one) => one === item);

/** Whether an event is on this very element, not on one inside it. */
export const isOn = (event: Event, element: Element): boolean => isSame(targetOf(event), element);
