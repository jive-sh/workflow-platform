import { Array as Arr, Option, Record } from "effect";

/** What a record holds under a name. The test fails where it holds nothing. */
export const itemOf = <Item>(record: Readonly<Record<string, Item>>, name: string): Item => Option.getOrThrow(Record.get(record, name));

/** An entry of a list, the first being 0. The test fails where there is none. */
export const nth = <Item>(list: ReadonlyArray<Item>, index: number): Item => Option.getOrThrow(Arr.get(list, index));
