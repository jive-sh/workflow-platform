import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Option, Schema } from "effect";
import { convexTest } from "convex-test";
import { lineIdOf, type OutsideFailure, type WorkflowGraph } from "../src/graph";
import { optionalField } from "../src/optional-field";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { failureDelayMs } from "./engine";
import schema from "./schema";

const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((path) => !path.endsWith(".test.ts")).map((path) => [`./${path}`, () => import(`./${path}`)]),
);
const workflow = "refine";
/** One code step that gives up through `failed` after 2 failed runs in a row, a minute apart. */
const graph: WorkflowGraph = {
  name: workflow,
  events: [{ id: "arrives", kind: "task" }],
  steps: [{ id: "draft", kind: "code", endStates: ["drafted", "failed"], retries: { limit: 2, delayMs: 60_000, giveUp: "failed" } }],
  endStates: ["drafted", "failed"],
  lines: (
    [
      { from: { event: "arrives" }, to: { step: "draft" } },
      { from: { step: "draft", endState: "drafted" }, to: { end: "drafted" } },
      { from: { step: "draft", endState: "failed" }, to: { end: "failed" } },
    ] as const
  ).map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 0, cpu: 1 },
};

const START = Date.parse("2026-12-14T09:00:00Z");
let now = START;
/**
 * Moves the clock to `at`. convex-test runs each transaction at least a millisecond after the last commit when the
 * clock stands still, so the engine's own times can be ahead of `now`: count waits from the time the engine recorded.
 */
const waitUntil = (at: number) => {
  now = at;
  setSystemTime(new Date(now));
};

afterEach(() => {
  now = START;
  setSystemTime();
});

const limited: OutsideFailure = { service: "claude", reason: "You've hit your weekly limit" };

async function fixture() {
  setSystemTime(new Date(now));
  const backend = convexTest(schema, modules);
  await backend.mutation(api.workflows.register, { graph });
  return {
    create: (item: string) => backend.mutation(api.tasks.create, { workflow, fields: { item } }),
    /** The item of the task `draft` gives a worker now, or none when none may be taken. */
    take: async () => {
      const maybeTaken = Option.fromNullOr(await backend.mutation(api.worker.take, { worker: "test", steps: [{ workflow, step: "draft" }], leaseMs: 60_000 }));
      return Option.map(maybeTaken, ({ run, task }) => ({ run, ...Schema.decodeUnknownSync(Schema.Struct({ item: Schema.String }))(task.fields) }));
    },
    /** Fails the run and returns when the engine recorded the failure, the time its task's wait counts from. */
    fail: async (run: Id<"stepRuns">, maybeOutside: Option.Option<OutsideFailure> = Option.none()) => {
      const error = Option.match(maybeOutside, { onNone: () => "the draft did not parse", onSome: (outside) => `${outside.service}: ${outside.reason}` });
      await backend.mutation(api.worker.fail, { run, error, ...optionalField("outside", maybeOutside) });
      return await backend.run(async (ctx) => Option.getOrThrow(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await ctx.db.get(run))).endedAt)));
    },
    finish: (run: Id<"stepRuns">) => backend.mutation(api.worker.complete, { workflow, run, endState: "drafted" }),
    task: (id: Id<"tasks">) => backend.query(api.tasks.get, { task: id }),
  };
}

test("a task an outside service failed keeps its place ahead of tasks that entered after it", async () => {
  const f = await fixture();
  await f.create("first");
  waitUntil(now + 1);
  await f.create("second");
  const taken = Option.getOrThrow(await f.take());
  expect(taken.item).toBe("first");
  waitUntil((await f.fail(taken.run, Option.some(limited))) + failureDelayMs(1));
  expect(Option.getOrThrow(await f.take()).item).toBe("first");
});

test("a task an outside service failed is not taken before the retry time the service stated", async () => {
  const f = await fixture();
  await f.create("first");
  const taken = Option.getOrThrow(await f.take());
  const retryAt = now + 3 * 60 * 60_000;
  await f.fail(taken.run, Option.some({ ...limited, retryAt }));
  waitUntil(retryAt - 1);
  expect(await f.take()).toEqual(Option.none());
  waitUntil(retryAt);
  expect(Option.getOrThrow(await f.take()).item).toBe("first");
});

test("outside failures never reach the step's retry limit, and wait longer each time when no retry time is stated", async () => {
  const f = await fixture();
  const id = await f.create("first");
  for (let failures = 1; failures <= 5; failures++) {
    const taken = Option.getOrThrow(await f.take());
    expect(taken.item).toBe("first");
    const failedAt = await f.fail(taken.run, Option.some(limited));
    waitUntil(failedAt + failureDelayMs(failures) - 1);
    expect(await f.take()).toEqual(Option.none());
    waitUntil(failedAt + failureDelayMs(failures));
  }
  await f.finish(Option.getOrThrow(await f.take()).run);
  const task = Option.getOrThrow(Option.fromNullOr(await f.task(id)));
  expect(Option.fromUndefinedOr(task.endedAs)).toEqual(Option.some("drafted"));
  expect(task.stepRuns.filter((run) => run.status === "failed")).toHaveLength(5);
});

test("a failure of the step's own still counts, and an outside failure between two of them neither counts nor resets them", async () => {
  const f = await fixture();
  const id = await f.create("first");
  waitUntil((await f.fail(Option.getOrThrow(await f.take()).run)) + 60_000);
  waitUntil((await f.fail(Option.getOrThrow(await f.take()).run, Option.some(limited))) + failureDelayMs(1));
  await f.fail(Option.getOrThrow(await f.take()).run);
  expect(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(await f.task(id))).endedAs)).toEqual(Option.some("failed"));
  expect(await f.take()).toEqual(Option.none());
});
