import { setSystemTime } from "bun:test";
import { makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Predicate, Schema, Struct } from "effect";
import { join } from "node:path";
import schema from "../../component/schema";

/** One call of a scenario: which function, what it answered, and every document it wrote, changed or deleted. */
export interface Entry {
  readonly step: string;
  readonly value: unknown;
}

/** The clock at the start of every scenario. A scenario moves it itself, so each run stores the same times. */
export const START = Date.UTC(2026, 11, 1);
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const DAY = 24 * 60 * MINUTE;

const COMPONENT = join(import.meta.dir, "../../component");

/** Loads a module of the component by its path. A test of two versions passes a loader that picks one per call. */
export type LoadModule = (path: string) => Promise<unknown>;
export const thisVersion: LoadModule = (path) => import(join(COMPONENT, path));

/** The component's module files, as Convex finds them. */
export const modulePaths = (): ReadonlyArray<string> =>
  [...new Bun.Glob("**/*.ts").scanSync(COMPONENT)].filter((path) => !path.endsWith(".test.ts") && !path.endsWith("tsconfig.json")).sort();

const tables = [
  "workflows",
  "tasks",
  "flows",
  "stepRuns",
  "leases",
  "taskNotes",
  "subWorkflowTasks",
  "skippedTimerTurns",
  "reviews",
  "taskImports",
  "importSources",
] as const;

const json = Schema.fromJsonString(Schema.Unknown);
const parse = Schema.decodeSync(json);
/** What a value is once it has been through JSON, as Convex sends it: a field without a value is left out. */
const sent = (value: unknown): unknown => parse(JSON.stringify(value));

/** JSON's null, for an argument that takes one. */
export const jsonNull: unknown = parse("null");

/** The first line of an error, without the stack that names this machine's files, and the data a ConvexError carries. */
const refusal = (error: unknown) => ({
  thrown: Arr.takeWhile(String(error).split("\n"), (_line, index) => index === 0),
  ...(Predicate.hasProperty(error, "data") ? { data: error.data } : {}),
});

/** The value at a path of a reply, which the scenario needs for its next call. */
export const at = (reply: unknown, ...path: ReadonlyArray<string>): string => {
  let value = reply;
  for (const key of path) {
    if (!Predicate.hasProperty(value, key)) throw new Error(`no ${path.join(".")} in ${JSON.stringify(reply)}`);
    value = value[key];
  }
  if (typeof value !== "string") throw new Error(`${path.join(".")} is no string in ${JSON.stringify(reply)}`);
  return value;
};

/**
 * Writes down calls: what each answered or threw, and every document that was written or deleted since the call before, as
 * `readDocuments` finds them by id.
 */
export const journal = (readDocuments: () => Promise<ReadonlyMap<string, string>>) => {
  const entries: Array<Entry> = [];
  let before: ReadonlyMap<string, string> = new Map<string, string>();
  const note = async (step: string, run: () => Promise<unknown>): Promise<unknown> => {
    const answer = await run().then(
      (reply) => ({ reply }),
      (error: unknown) => refusal(error),
    );
    const after = await readDocuments();
    const written = [...after].filter(([id, text]) => !Option.contains(Option.fromUndefinedOr(before.get(id)), text)).map(([, text]) => parse(text));
    const deleted = [...before.keys()].filter((id) => !after.has(id));
    before = after;
    entries.push({ step, value: sent({ ...answer, ...(written.length > 0 ? { written } : {}), ...(deleted.length > 0 ? { deleted } : {}) }) });
    return "reply" in answer ? answer.reply : answer;
  };
  return { entries, note };
};

type Arguments = Readonly<Record<string, unknown>>;
const mutationNamed = (name: string) => makeFunctionReference<"mutation", Record<string, unknown>, unknown>(name);
const queryNamed = (name: string) => makeFunctionReference<"query", Record<string, unknown>, unknown>(name);

/**
 * An organization's part: the hooks that carry tasks between workflows and decide on a timer's turn, as
 * jive-abstract-organization has them. `refuse` names the workflows whose turns it refuses.
 */
const workforce = (refuse: ReadonlySet<string>) => {
  const entries = v.array(v.object({ entryIndex: v.number(), fields: v.any(), files: v.any() }));
  return {
    startSubWorkflowTasks: mutationGeneric({
      args: { parent: v.any(), workflow: v.string(), entries },
      handler: async (ctx, args) => {
        const parent = Schema.decodeUnknownSync(Schema.Struct({ flow: Schema.String, workflow: Schema.String, step: Schema.String, task: Schema.String }))(
          args.parent,
        );
        for (const { entryIndex, fields, files } of args.entries) {
          const recorded = await ctx.runQuery(queryNamed("tasks:subWorkflowTaskOf"), { flow: parent.flow, entryIndex });
          if (!Predicate.isObject(recorded) || "task" in recorded) continue;
          const task = await ctx.runMutation(mutationNamed("tasks:create"), { workflow: args.workflow, fields, files, parent: { ...parent, entryIndex } });
          await ctx.runMutation(mutationNamed("tasks:recordSubWorkflowTask"), { flow: parent.flow, entryIndex, task });
        }
      },
    }),
    subWorkflowTaskEnded: mutationGeneric({
      args: { parent: v.any(), task: v.string(), workflow: v.string(), endState: v.string(), fields: v.any() },
      handler: async (ctx, { parent, ...ended }) => {
        const { flow, entryIndex } = Schema.decodeUnknownSync(Schema.Struct({ flow: Schema.String, entryIndex: Schema.Number }))(parent);
        // A child parked where a change event resumes it hasn't ended: its parent hears of it only when it has.
        if (ended.endState.startsWith("parked")) return;
        await ctx.runMutation(mutationNamed("tasks:subWorkflowTaskEnded"), { flow, entryIndex, ...ended });
      },
    }),
    timerTurnDue: mutationGeneric({
      args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
      handler: async (ctx, args) => {
        if (refuse.has(args.workflow)) await ctx.runMutation(mutationNamed("events:refuseTimerTurn"), { ...args, reason: "a resource is unbound" });
        else await ctx.runMutation(mutationNamed("events:startTimerTurn"), args);
      },
    }),
  };
};

/** The hooks' names, as Convex's function handles write them. */
export const hooks = {
  startSubWorkflowTasks: "function://;workforce:startSubWorkflowTasks",
  subWorkflowTaskEnded: "function://;workforce:subWorkflowTaskEnded",
};
export const timerHooks = { ...hooks, timerTurnDue: "function://;workforce:timerTurnDue" };

/** The component on an in-memory Convex, writing down each reply and what each call did to the tables. */
export function recorded(load: LoadModule) {
  setSystemTime(new Date(START));
  let now = START;
  const refusedTurns = new Set<string>();
  const backend = convexTest(schema, {
    ...Object.fromEntries(modulePaths().map((path) => [`/convex/${path}`, () => load(path)])),
    "/convex/workforce.ts": async () => workforce(refusedTurns),
  });
  const readTables = async () => {
    const documents = await backend.run(async ({ db }) => {
      const found: Array<{ readonly id: string; readonly text: string }> = [];
      for (const table of tables) for (const row of await db.query(table).collect()) found.push({ id: row._id, text: JSON.stringify({ table, ...row }) });
      for (const row of await db.system.query("_scheduled_functions").collect()) {
        found.push({ id: row._id, text: JSON.stringify({ table: "_scheduled_functions", ...row }) });
      }
      return found;
    });
    return new Map(documents.map(({ id, text }) => [id, text]));
  };
  const { entries, note } = journal(readTables);

  /** Runs what was scheduled to run at once, and what that schedules in turn. */
  const settle = () => note("what was scheduled runs", () => backend.finishAllScheduledFunctions(() => {}));

  return {
    entries,
    refusedTurns,
    settle,
    mutation: (name: string, args: Arguments) => note(name, () => backend.mutation(mutationNamed(name), { ...args })),
    query: (name: string, args: Arguments) => note(name, () => backend.query(queryNamed(name), { ...args })),
    action: (name: string, args: Arguments) =>
      note(name, () => backend.action(makeFunctionReference<"action", Record<string, unknown>, unknown>(name), { ...args })),
    now: () => now,
    /** Moves the clock on. Nothing scheduled runs by itself: `due` runs it. */
    pass: (ms: number) => {
      now += ms;
      setSystemTime(new Date(now));
    },
    /** Runs the last job scheduled under `name` with the arguments it was scheduled with, or another function with them. */
    due: async (name: string, run = name) => {
      const jobs = await backend.run(async ({ db }) => await db.system.query("_scheduled_functions").collect());
      const maybeJob = Arr.findLast(jobs, (job) => job.name === name);
      return Option.match(maybeJob, {
        onNone: () => Promise.reject(new Error(`nothing is scheduled as ${name}`)),
        onSome: ({ args }) =>
          note(`${run}, as ${name} was scheduled`, () =>
            backend.mutation(mutationNamed(run), Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(args[0])),
          ),
      });
    },
    /** Takes the time a flow was admitted off the newest one, as versions before it was recorded left them. */
    forgetAdmission: () =>
      note("the newest flow has no admission time", () =>
        backend.run(async ({ db }) => {
          const maybeFlow = Arr.last(await db.query("flows").collect());
          if (Option.isSome(maybeFlow)) await db.replace(maybeFlow.value._id, Struct.omit(maybeFlow.value, ["admittedAt"]));
        }),
      ),
    /** Takes the worker off the newest run, whose lease then ends without a name to give. */
    forgetWorker: () =>
      note("the newest run names no worker", () =>
        backend.run(async ({ db }) => {
          const maybeRun = Arr.last(await db.query("stepRuns").collect());
          if (Option.isSome(maybeRun)) await db.replace(maybeRun.value._id, Struct.omit(maybeRun.value, ["worker"]));
        }),
      ),
  };
}
export type Recorded = ReturnType<typeof recorded>;

/** What Convex reads off a function when an app is deployed. Its types leave these out. */
const isRegistered = (value: unknown): value is { exportArgs(): string; exportReturns(): string } =>
  Predicate.hasProperty(value, "exportArgs") &&
  Predicate.isFunction(value.exportArgs) &&
  Predicate.hasProperty(value, "exportReturns") &&
  Predicate.isFunction(value.exportReturns);
const isExported = (value: unknown): value is { export(): string } => Predicate.hasProperty(value, "export") && Predicate.isFunction(value.export);

/** The validators of each function, which decide what an organization may send and what it gets, and the tables' own. */
export async function declarations(load: LoadModule): Promise<ReadonlyArray<Entry>> {
  const entries: Array<Entry> = [];
  for (const path of modulePaths().filter((one) => !one.startsWith("_generated"))) {
    const loaded = await load(path);
    if (!Predicate.isObject(loaded)) throw new Error(`${path} exports nothing`);
    for (const [name, value] of Object.entries(loaded)) {
      if (!isRegistered(value)) continue;
      const kind = ["isQuery", "isMutation", "isAction", "isPublic", "isInternal"].filter((flag) => flag in value);
      entries.push({
        step: `declares ${path.replace(/\.ts$/, "")}:${name}`,
        value: { kind, args: parse(value.exportArgs()), returns: parse(value.exportReturns()) },
      });
    }
  }
  const tablesModule = await load("schema.ts");
  const maybeTables = Predicate.hasProperty(tablesModule, "default") ? Option.liftPredicate(tablesModule.default, isExported) : Option.none();
  if (Option.isNone(maybeTables)) throw new Error("Convex can't export the tables");
  return [...entries, { step: "declares the tables", value: parse(maybeTables.value.export()) }];
}
