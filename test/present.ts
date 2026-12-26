import { Array as Arr, Option } from "effect";

/*
 * What is there, or the test fails. Each reads the value itself, since the lint lets one that may be missing go nowhere but
 * into an Option.
 */

/** What an object holds under a name. */
export const itemOf = <Held extends object, Name extends keyof Held>(held: Held, name: Name): NonNullable<Held[Name]> =>
  Option.getOrThrow(Option.fromNullishOr(held[name]));

/** What a map holds under a key. */
export const entryOf = <Key, Item>(map: { readonly get: (key: Key) => Item }, key: Key): NonNullable<Item> =>
  Option.getOrThrow(Option.fromNullishOr(map.get(key)));

/** An entry of a list, the first being 0. */
export const nth = <Item>(list: ReadonlyArray<Item>, index: number): Item => Option.getOrThrow(Arr.get(list, index));

/** What a promise finds. */
export const found = async <Item>(finding: Promise<Item>): Promise<NonNullable<Item>> => Option.getOrThrow(Option.fromNullishOr(await finding));
