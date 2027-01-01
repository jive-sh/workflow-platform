import { expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Schema, Struct } from "effect";
import { problemsOf, TaskSchema, versionOf, Workflow } from "../../src";

// Typed as the worker tests type theirs, so any fields `turnWith` names compile and only the checks below judge them.
const Checks: TaskSchema.TaskSchema<Schema.Codec<Readonly<Record<string, unknown>>>> = TaskSchema.make({
  fields: Schema.Struct({
    projects: Schema.Array(Schema.Struct({ tabId: Schema.NonEmptyString })),
    tries: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(3))),
  }),
});

/** A compiled workflow whose two timers name their turns, and whose task event brings tasks of its own. */
const checks = (hourFields: Workflow.TurnFields<never>, dayFields: Workflow.TurnFields<never> = Workflow.turnWith({ projects: [{ tabId: "daily" }] })) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "checks",
    task: Checks,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: {
      arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
      hour: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 3_600_000, turnFields: hourFields },
      day: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 86_400_000, turnFields: dayFields },
    },
    steps: (step) => ({
      check: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "check" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "hour" }, to: { step: "check" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "day" }, to: { step: "check" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
    ],
  });

const compiled = checks(Workflow.turnWith({ projects: [] }));
const named = { projects: [{ tabId: "t.0" }, { tabId: "t.1" }] };

test("an organization's fields replace one timer's turn, as Workflow.make would have written them", () => {
  const set = Workflow.withTurnFields(compiled, "hour", named);
  expect(set.graph).toEqual(checks(Workflow.turnWith(named)).graph);
  expect(versionOf(set.graph)).toBe(versionOf(checks(Workflow.turnWith(named)).graph));
  expect(set.graph.events).toEqual([
    { id: "arrive", kind: "task" },
    { id: "hour", kind: "timer", everyMs: 3_600_000, fields: { projects: named.projects, tries: 3 } },
    { id: "day", kind: "timer", everyMs: 86_400_000, fields: { projects: [{ tabId: "daily" }], tries: 3 } },
  ]);
  expect(problemsOf(set.graph)).toEqual([]);
});

test("nothing else of the workflow changes, and the workflow it was given keeps its own turn", () => {
  const set = Workflow.withTurnFields(compiled, "hour", named);
  expect(Struct.omit(set.graph, ["events"])).toEqual(Struct.omit(compiled.graph, ["events"]));
  expect(Struct.omit(set, ["graph"])).toEqual(Struct.omit(compiled, ["graph"]));
  expect(Arr.get(compiled.graph.events, 1)).toEqual(Option.some({ id: "hour", kind: "timer", everyMs: 3_600_000, fields: { projects: [], tries: 3 } }));
});

test.each([
  { name: "an unknown event", eventId: "minute", message: "Cannot set the turn fields of unknown event minute of workflow checks" },
  { name: "a task event", eventId: "arrive", message: "Cannot set the turn fields of task event arrive of workflow checks; only a timer starts a turn task" },
])("$name fails, naming it", ({ eventId, message }) => {
  expect(() => Workflow.withTurnFields(compiled, eventId, named)).toThrow(message);
});

test.each([
  { name: "leave out a field with no default", fields: { tries: 1 }, problem: "Missing key" },
  { name: "name a field the task schema doesn't have", fields: { ...named, projcts: [] }, problem: "projcts" },
  { name: "break a field's own rule", fields: { projects: [{ tabId: "" }] }, problem: "tabId" },
])("fields that $name fail where they are set, saying why", ({ fields, problem }) => {
  const setting = () => Workflow.withTurnFields(compiled, "hour", fields);
  expect(setting).toThrow(
    "Cannot set the turn fields of timer event hour of workflow checks: its task schema cannot make a task from the fields the timer names",
  );
  expect(setting).toThrow(problem);
});
