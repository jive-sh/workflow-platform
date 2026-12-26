import { expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { OLD_NAMES } from "../../../src/definition/old-names";
import * as TaskSchema from "../../../src/definition/task-schema";
import * as Workflow from "../../../src/definition/workflow";

const Group = Schema.Struct({ group: Schema.String });
const task = TaskSchema.make({ fields: Group });
const step = Workflow.stepsOf(task);
const run = function* () {
  return Workflow.outcome("done");
};
const code = { ...Workflow.STEP_DEFAULTS, endStates: ["done"], run } as const;
const only = step.code(code);
const settings = { ...Workflow.WORKFLOW_DEFAULTS, name: "w", task, endStates: ["done"], budgets: { agents: 0, cpu: 1 } } as const;
const arrive = { ...Workflow.EVENT_DEFAULTS, kind: "task" } as const;
const lines = [
  { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "only" } },
  { ...Workflow.LINE_DEFAULTS, from: { step: "only", endState: "done" }, to: { end: "done" } },
] as const;
const workflow = Workflow.make({ ...settings, events: { arrive }, steps: () => ({ only }), lines });

const made = Workflow.make;
/** What an author says under an old name comes in by a spread, which is where the compiler doesn't look. */
const places = {
  workflow: (old) => made({ ...settings, ...old, events: { arrive }, steps: () => ({ only }), lines }),
  inProgress: (old) =>
    made({ ...settings, maybeInProgress: Option.some({ limit: 1, maybePer: Option.none(), ...old }), events: { arrive }, steps: () => ({ only }), lines }),
  event: (old) => made({ ...settings, events: { arrive: { ...arrive, ...old } }, steps: () => ({ only }), lines }),
  line: (old) => made({ ...settings, events: { arrive }, steps: () => ({ only }), lines: lines.map((line) => ({ ...line, ...old })) }),
  step: (old) => {
    const groups = TaskSchema.make({ fields: Schema.Struct({ groups: Schema.Array(Group) }) });
    return Workflow.stepsOf(groups).each({ ...Workflow.STEP_DEFAULTS, workflow, each: "groups", ...old });
  },
  codeStep: (old) => step.code({ ...code, ...old }),
  decisionStep: (old) => {
    const groups = { judging: { kind: "decision", choices: [{ resource: "judge", model: "m" }] } } as const;
    return Workflow.stepsWithModelsOf(task, groups).decision({
      ...code,
      modelGroup: "judging",
      activity: { ...Workflow.ACTIVITY_DEFAULTS, title: "Judge", description: "" },
      ...old,
    });
  },
  activity: (old) => {
    const activity = { ...Workflow.ACTIVITY_DEFAULTS, title: "Do", description: "", ...old };
    return made({ ...settings, events: { arrive }, steps: () => ({ only: step.code({ ...code, maybeActivity: Option.some(activity) }) }), lines });
  },
  task: (old) => TaskSchema.make({ fields: task.fields, ...old }),
} satisfies Record<keyof typeof OLD_NAMES, (old: object) => unknown>;
const makers: Readonly<Record<string, (old: object) => unknown>> = places;

test.each(Object.entries(OLD_NAMES).flatMap(([place, names]) => Object.entries(names).map(([old, now]) => ({ place, old, now }))))(
  "$old of a $place is refused, saying that it is $now",
  ({ place, old, now }) => {
    const make = Option.getOrThrow(Record.get(makers, place));
    expect(() => make({})).not.toThrow();
    expect(() => make({ [old]: "said" })).toThrow(`${old} is ${now} now`);
  },
);

test("each kind of step refuses the retries, the machine and the retention it would lose", () => {
  const read = function* () {
    return "";
  };
  const old = { retries: { limit: 2 }, machine: {}, retention: {} };
  const says = "machine is maybeMachine now, retries is maybeRetries now, retention is maybeRetention now";
  const groups = { writing: { kind: "agent", choices: [{ resource: "writer", model: "m" }] } } as const;
  expect(() => step.code({ ...code, ...old })).toThrow(`a code step is written for version 4 of @jive-sh/workflow-platform: ${says}`);
  expect(() => Workflow.stepsWithModelsOf(task, groups).agent({ ...code, modelGroup: "writing", ...old })).toThrow(says);
  expect(() => step.inputsChanged({ ...Workflow.STEP_DEFAULTS, settledBy: ["done"], read, ...old })).toThrow(says);
  expect(() =>
    step.syncList({
      ...Workflow.STEP_DEFAULTS,
      list: "arrive",
      read: function* () {
        return [];
      },
      ...old,
    }),
  ).toThrow(says);
  expect(() => step.workflow({ ...Workflow.STEP_DEFAULTS, workflow, returns: [], ...old })).toThrow(says);
});
