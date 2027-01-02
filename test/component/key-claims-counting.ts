import type { DatabaseWriter } from "../../component/_generated/server";
import { type Read, recordReads } from "../reads";

/* How the tests of `tasks.claimKey` count the reads a claim makes. */

/** A database that records its index reads (`recordReads`) and counts the documents it gets by id. */
export const counting = (db: DatabaseWriter, reads: Array<Read>, gets: { count: number }): DatabaseWriter =>
  new Proxy(recordReads(db, reads), {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (property !== "get" || typeof value !== "function") return value;
      return (...args: ReadonlyArray<unknown>) => {
        gets.count += 1;
        return Reflect.apply(value, target, args);
      };
    },
  });
export const tablesOf = (reads: ReadonlyArray<Read>) => reads.map(({ table, documents }) => ({ table, documents }));
