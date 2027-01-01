import { Option, Predicate } from "effect";
import type { DatabaseReader } from "../component/_generated/server";

/** One bound a read put on an index field: `eq`, or one side of a range. */
export interface Bound {
  readonly op: "eq" | "gt" | "gte" | "lt" | "lte";
  readonly field: string;
  readonly value: unknown;
}

/** One index range a run read, by its bounds, and the documents it returned. */
export interface RangeRead {
  readonly table: string;
  readonly bounds: ReadonlyArray<Bound>;
  readonly documents: ReadonlyArray<object>;
}

/** What a run read: each index range, and each document it read by its id. */
export interface Reads {
  readonly ranges: Array<RangeRead>;
  readonly ids: Array<string>;
}

export const noReads = (): Reads => ({ ranges: [], ids: [] });

/** What an index range is built with, recording each bound. */
type Bind = (field: string, bound: unknown) => RangeRecorder;
interface RangeRecorder {
  readonly eq: Bind;
  readonly gt: Bind;
  readonly gte: Bind;
  readonly lt: Bind;
  readonly lte: Bind;
}

/**
 * Wraps a component's `db` reader to record each index range and each document by id a run reads through it, as Convex
 * records what a query read: a later write to a row in one of them runs a followed query again.
 */
export const recordRangeReads = <Db extends DatabaseReader>(db: Db, reads: Reads): Db => {
  const ends = new Set<string | symbol>(["first", "unique", "take", "collect"]);
  const documentsIn = (answer: unknown): ReadonlyArray<object> => {
    const all: ReadonlyArray<unknown> = Array.isArray(answer) ? answer : Option.toArray(Option.fromNullishOr(answer));
    return all.filter(Predicate.isObject);
  };
  const wrapRange = (table: string, bounds: ReadonlyArray<Bound>, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function" || !ends.has(prop)) return value;
        return async (...args: ReadonlyArray<unknown>) => {
          const answer: unknown = await value.apply(obj, args);
          reads.ranges.push({ table, bounds, documents: documentsIn(answer) });
          return answer;
        };
      },
    });
  const wrapQuery = (table: string, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (prop !== "withIndex" || typeof value !== "function") return value;
        return (index: unknown, range: (q: object) => unknown) => {
          const bounds: Array<Bound> = [];
          const bind =
            (op: Bound["op"]): Bind =>
            (field, bound) => {
              bounds.push({ op, field, value: bound });
              return recorder;
            };
          const recorder: RangeRecorder = { eq: bind("eq"), gt: bind("gt"), gte: bind("gte"), lt: bind("lt"), lte: bind("lte") };
          range(recorder);
          const ranged: unknown = value.apply(obj, [index, range]);
          return Option.match(Option.fromNullishOr(ranged), {
            onNone: () => ranged,
            onSome: (present) => (typeof present === "object" ? wrapRange(table, bounds, present) : present),
          });
        };
      },
    });
  return new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop === "query") return (table: Parameters<Db["query"]>[0]) => wrapQuery(String(table), obj.query(table));
      const value: unknown = Reflect.get(obj, prop, receiver);
      if (prop !== "get" || typeof value !== "function") return value;
      // A document read by its id is the last argument, whether or not its table is named before it.
      return (...args: ReadonlyArray<unknown>) => {
        reads.ids.push(String(args.at(-1)));
        const answer: unknown = value.apply(obj, args);
        return answer;
      };
    },
  });
};

/** A field of a stored row by its dotted path (`resumeFrom.step`), or none where the row has none. */
export const fieldOf = (row: object, path: string): Option.Option<unknown> => {
  let maybeAt: Option.Option<unknown> = Option.some(row);
  for (const key of path.split(".")) {
    maybeAt = Option.flatMap(Option.filter(maybeAt, Predicate.isObject), (at) => Option.fromUndefinedOr(Reflect.get(at, key)));
  }
  return maybeAt;
};

/** The types of Convex values these tables index, in the order Convex sorts them, after a missing field. */
const TYPE_ORDER: ReadonlyArray<(value: unknown) => boolean> = [
  Predicate.isNull,
  Predicate.isBigInt,
  Predicate.isNumber,
  Predicate.isBoolean,
  Predicate.isString,
];

/** Where a value sorts among Convex values of other types: a missing field first, then null, numbers, booleans and strings. */
const rankOf = (maybeValue: Option.Option<unknown>): number =>
  Option.match(maybeValue, {
    onNone: () => 0,
    onSome: (value) => {
      const index = TYPE_ORDER.findIndex((isOfType) => isOfType(value));
      return index === -1 ? TYPE_ORDER.length + 1 : index + 1;
    },
  });

/** How two index values sort, as Convex sorts them for the types these tables index. */
const compare = (maybeA: Option.Option<unknown>, maybeB: Option.Option<unknown>): number => {
  const byType = rankOf(maybeA) - rankOf(maybeB);
  if (byType !== 0 || Option.isNone(maybeA) || Option.isNone(maybeB)) return byType;
  const a = maybeA.value;
  const b = maybeB.value;
  if (Predicate.isNumber(a) && Predicate.isNumber(b)) return a - b;
  if (Predicate.isBoolean(a) && Predicate.isBoolean(b)) return Number(a) - Number(b);
  if (Predicate.isString(a) && Predicate.isString(b)) return a < b ? -1 : a > b ? 1 : 0;
  return 0;
};

/** Whether a row's field meets a bound; a bound to no value (`gt` of a missing field) is to a missing field. */
const holds = (row: object, { op, field, value }: Bound): boolean => {
  const order = compare(fieldOf(row, field), Option.fromUndefinedOr(value));
  switch (op) {
    case "eq":
      return order === 0;
    case "gt":
      return order > 0;
    case "gte":
      return order >= 0;
    case "lt":
      return order < 0;
    case "lte":
      return order <= 0;
  }
};

/**
 * Whether a version of a row lies in a range a run read. A range is taken as covering every row its bounds match, even
 * past the last document a `take` returned: that can only count more runs than Convex makes, never fewer.
 */
export const liesIn = (range: RangeRead, version: { readonly table: string; readonly row: object }): boolean =>
  range.table === version.table && range.bounds.every((bound) => holds(version.row, bound));

/** Whether a write changed a version of a row that a run read: in one of its ranges, or by its id. */
export const touches = (reads: Reads, versions: ReadonlyArray<{ readonly table: string; readonly row: object }>): boolean =>
  versions.some(
    (version) => reads.ranges.some((range) => liesIn(range, version)) || Option.exists(fieldOf(version.row, "_id"), (id) => reads.ids.includes(String(id))),
  );
