import { Option } from "effect";
import type { DatabaseReader } from "../component/_generated/server";

/** One read of a workflow's component: its table, and how many documents and JSON characters it returned. */
export interface Read {
  readonly table: string;
  readonly documents: number;
  readonly bytes: number;
}

/** Wraps a component's `db` reader to record each index read made through it. */
export const recordReads = <Db extends DatabaseReader>(db: Db, reads: Array<Read>): Db => {
  const ends = new Set<string | symbol>(["first", "unique", "take", "collect"]);
  const record = (table: string, answer: unknown) => {
    const documents: ReadonlyArray<unknown> = Array.isArray(answer) ? answer : Option.toArray(Option.fromNullishOr(answer));
    reads.push({ table, documents: documents.length, bytes: documents.reduce<number>((sum, document) => sum + JSON.stringify(document).length, 0) });
  };
  const wrapRange = (table: string, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== "function" || !ends.has(prop)) return value;
        return async (...args: ReadonlyArray<unknown>) => {
          const answer: unknown = await value.apply(obj, args);
          record(table, answer);
          return answer;
        };
      },
    });
  const wrapQuery = (table: string, target: object): object =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (prop !== "withIndex" || typeof value !== "function") return value;
        return (...args: ReadonlyArray<unknown>) => {
          const ranged: unknown = value.apply(obj, args);
          return Option.match(Option.fromNullishOr(ranged), {
            onNone: () => ranged,
            onSome: (present) => (typeof present === "object" ? wrapRange(table, present) : present),
          });
        };
      },
    });
  return new Proxy(db, {
    get(obj, prop, receiver) {
      if (prop !== "query") return Reflect.get(obj, prop, receiver);
      return (table: Parameters<Db["query"]>[0]) => wrapQuery(String(table), obj.query(table));
    },
  });
};
