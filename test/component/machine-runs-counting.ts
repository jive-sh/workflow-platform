import { Option, Predicate } from "effect";

/*
 * Counts the launch rows a launcher function reads and writes, by wrapping the `db` of each function of its module: what
 * `compute-machine-runs.test.ts` and `compute-machine-failures.test.ts` pin for a machine's life and its failures.
 */

/** The launch rows a launcher function read (each row a query or `get` answered) and wrote (each insert, patch or replace). */
export interface Count {
  reads: number;
  writes: number;
}
const isLaunch = (row: unknown): boolean => Predicate.hasProperty(row, "holder") && Predicate.hasProperty(row, "worker");
/** A query of `computeLaunches` that counts the rows it answers with. */
const countedQuery = (query: object, count: Count): object => {
  return new Proxy(query, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: ReadonlyArray<unknown>) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (property === "take" || property === "collect") {
          return Promise.resolve(result).then((rows: unknown) => {
            if (Array.isArray(rows)) count.reads += rows.length;
            return rows;
          });
        }
        if (property === "first" || property === "unique") {
          return Promise.resolve(result).then((row: unknown) => {
            if (isLaunch(row)) count.reads++;
            return row;
          });
        }
        return Predicate.isObject(result) ? countedQuery(result, count) : result;
      };
    },
  });
};
/** A function's `db`, counting what it reads and writes of `computeLaunches`. */
const countedDb = (db: object, count: Count): object => {
  return new Proxy(db, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property === "query") {
        return (table: string) => {
          const query: unknown = Reflect.apply(value, target, [table]);
          return table === "computeLaunches" && Predicate.isObject(query) ? countedQuery(query, count) : query;
        };
      }
      if (property === "get") {
        return async (id: unknown) => {
          const row: unknown = await Reflect.apply(value, target, [id]);
          if (isLaunch(row)) count.reads++;
          return row;
        };
      }
      if (property === "insert") {
        return (table: string, document: unknown) => {
          if (table === "computeLaunches") count.writes++;
          return Reflect.apply(value, target, [table, document]);
        };
      }
      if (property === "patch" || property === "replace") {
        return async (id: unknown, fields: unknown) => {
          // A peek that isn't counted: only the launcher's own reads are.
          const get: unknown = Reflect.get(target, "get");
          const before: unknown = typeof get === "function" ? await Reflect.apply(get, target, [id]) : Option.none();
          if (isLaunch(before)) count.writes++;
          return Reflect.apply(value, target, [id, fields]);
        };
      }
      return (...args: ReadonlyArray<unknown>) => Reflect.apply(value, target, args);
    },
  });
};
/** A function's context with its `db` counted; an action's, which has none, as it is. */
const countedCtx = (ctx: unknown, count: Count): unknown => {
  if (!Predicate.hasProperty(ctx, "db") || !Predicate.isObject(ctx.db)) return ctx;
  return { ...ctx, db: countedDb(ctx.db, count) };
};
/** The launcher's module with each function's `db` counted. */
export const counted = (functions: Readonly<Record<string, object>>, count: Count): Record<string, object> => {
  const entries = Object.entries(functions).map(([name, registered]): readonly [string, object] => {
    const handler: unknown = Reflect.get(registered, "_handler");
    if (typeof handler !== "function") return [name, registered];
    const countedHandler = (ctx: unknown, args: unknown): unknown => Reflect.apply(handler, registered, [countedCtx(ctx, count), args]);
    return [name, { ...registered, _handler: countedHandler }];
  });
  return Object.fromEntries(entries);
};

/** How many files a function stored and deleted: every call, not only what is left. */
export interface Files {
  stored: number;
  deleted: number;
}
/** A function's `ctx.storage`, counting each file it stores and deletes in `files`. */
export const countedStorage = (storage: object, files: Files): object => {
  return new Proxy(storage, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: ReadonlyArray<unknown>) => {
        if (property === "store") files.stored++;
        if (property === "delete") files.deleted++;
        return Reflect.apply(value, target, args);
      };
    },
  });
};
