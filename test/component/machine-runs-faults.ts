/**
 * The launcher's module with its `report` mutation failing while `fails()` says so, as a mutation that throws would: what
 * a report route must survive without leaving a file behind.
 */
export const failingReport = (functions: Readonly<Record<string, object>>, fails: () => boolean): Record<string, object> => {
  const entries = Object.entries(functions).map(([name, registered]): readonly [string, object] => {
    const handler: unknown = Reflect.get(registered, "_handler");
    if (name !== "report" || typeof handler !== "function") return [name, registered];
    const failing = (ctx: unknown, args: unknown): unknown => {
      if (fails()) throw new Error("the report could not be recorded");
      return Reflect.apply(handler, registered, [ctx, args]);
    };
    return [name, { ...registered, _handler: failing }];
  });
  return Object.fromEntries(entries);
};
