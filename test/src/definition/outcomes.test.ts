import { expect, test } from "bun:test";
import { Option, pipe, Schema } from "effect";
import { activityOfGraph } from "../../../src/activity-graph";
import { activityInputTitle } from "../../../src/activity";
import { inputPlacesOf, problemsOf, type WorkflowGraph } from "../../../src/graph";
import { outcomeLabel } from "../../../src/outcome-labels";
import * as TaskSchema from "../../../src/definition/task-schema";
import * as Workflow from "../../../src/definition/workflow";
import { itemOf, nth } from "../../present";

const task = TaskSchema.make({ fields: Schema.Struct({}) });
const step = Workflow.stepsOf(task);
const check = step.code({
  ...Workflow.STEP_DEFAULTS,
  endStates: [{ id: "yes", label: "Tests passed" }, "skip", "retry", "failed"],
  maybeRetries: Option.some({ limit: 2, delayMs: 100, giveUp: "failed" } as const),
  run: function* () {
    return Workflow.outcome("yes");
  },
});

const { graph } = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "checks",
  task,
  budgets: { agents: 0, cpu: 1 },
  events: {
    manual: { ...Workflow.EVENT_DEFAULTS, kind: "request", maybeTitle: Option.some("Run checks") },
    push: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeSource: Option.some({ resource: "git", eventTypes: ["push"] }) },
    timer: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 300_000 },
  },
  endStates: ["published", "stopped"],
  steps: () => ({
    check: Workflow.withOutcomeLabels(check, { skip: "Already checked" }),
    publish: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["sent"],
      run: function* () {
        return Workflow.outcome("sent");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "manual" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "push" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "timer" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "yes" }, to: { step: "publish" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "skip" }, to: { step: "publish" } },
    {
      ...Workflow.LINE_DEFAULTS,
      from: { step: "check", endState: "retry" },
      to: { step: "check" },
      maybeLimit: Option.some({ times: 2, giveUp: "failed" } as const),
    },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "failed" }, to: { end: "stopped" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "publish", endState: "sent" }, to: { end: "published" } },
  ],
});

test("each outcome names its own queue, including converging paths, retries and terminal outcomes", () => {
  expect(problemsOf(graph)).toEqual([]);
  expect(check.endStates).toEqual(["yes", "skip", "retry", "failed"]);
  expect(check.outcomeLabels.has("skip")).toBe(false);
  expect(inputPlacesOf(graph, "publish")).toEqual(["line:step.check.yes>step.publish", "line:step.check.skip>step.publish"]);
  expect(activityOfGraph(graph).edges.map((edge) => [edge.id, itemOf(edge, "guard")])).toEqual([
    ["event.manual>step.check", "Run checks"],
    ["event.push>step.check", "On push"],
    ["event.timer>step.check", "Every 5 minutes"],
    ["step.check.yes>step.publish", "Tests passed"],
    ["step.check.skip>step.publish", "Already checked"],
    ["step.check.retry>step.check", "retry"],
    ["step.check.failed>end.stopped", "failed"],
    ["step.publish.sent>end.published", "sent"],
  ]);
});

const unlabelled: WorkflowGraph = {
  ...graph,
  steps: [...graph.steps, { id: "reply", kind: "code", endStates: ["givenUp", "drafted"] }],
  lines: [...graph.lines, { id: "reply.givenUp", from: { step: "reply", endState: "givenUp" }, to: { end: "stopped" } }],
};
test.each([
  { step: "check", endState: "yes", label: "Tests passed" },
  { step: "check", endState: "skip", label: "Already checked" },
  { step: "check", endState: "retry", label: "retry" },
  { step: "reply", endState: "givenUp", label: "given Up" },
  { step: "reply", endState: "drafted", label: "drafted" },
  { step: "publish", endState: "yes", label: "yes" },
])("the panel names $step ending $endState as the diagram does: $label", ({ step, endState, label }) => {
  expect(outcomeLabel({ graph: unlabelled, step, endState })).toBe(label);
});

test("every outcome a line leaves from has the words of that line in the diagram", () => {
  const edges = new Map(activityOfGraph(unlabelled).edges.map((edge) => [edge.id, itemOf(edge, "guard")]));
  for (const line of unlabelled.lines) {
    if (!("step" in line.from)) continue;
    expect(Option.some(outcomeLabel({ graph: unlabelled, step: line.from.step, endState: line.from.endState }))).toEqual(
      Option.fromUndefinedOr(edges.get(line.id)),
    );
  }
});

test("legacy activity inputs and stored guards keep their names without a second queue definition", () => {
  expect(activityInputTitle({ id: "a", name: "enqueue" })).toBe("Manual trigger");
  expect(activityInputTitle({ id: "b", name: "event", resource: "slack", eventTypes: ["Slack.message"] })).toBe("On Slack message");
  const legacy = { ...graph, lines: graph.lines.map((line) => ({ ...line, guard: "Legacy name" })) };
  expect(activityOfGraph(legacy).edges.every((edge) => Option.contains(Option.fromUndefinedOr(edge.guard), "Legacy name"))).toBe(true);
});

test("a second name or a label for a nonexistent outcome fails at the declaration", () => {
  expect(() => Workflow.withOutcomeLabels(check, { yes: "Again" })).toThrow("already has a label");
  expect(() => Workflow.withOutcomeLabels(check, { retry: " " })).toThrow("nonempty");
  // Generated labels refer to actual outcomes, even on prebuilt steps. The compiler refuses this too.
  expect(() => Reflect.apply(Workflow.withOutcomeLabels, Workflow, [check, { unknown: "Lost" }])).toThrow("unknown outcome");
});

test("what a step returns holds what it changed, and everything else is as it was", () => {
  expect(Workflow.outcome("checked")).toMatchObject({
    endState: "checked",
    maybeFields: Option.none(),
    files: [],
    used: Workflow.NOTHING_USED,
    maybeNote: Option.none(),
    maybeFingerprint: Option.none(),
    maybeListed: Option.none(),
    others: [],
  });
  const file = (name: string) => ({ name, bytes: new Uint8Array() });
  const write = pipe(
    Workflow.writeTo({ taskId: "t", note: "sent back" }),
    Workflow.inWorkflow("other"),
    Workflow.settingFields({ x: 1 }),
    Workflow.addingFiles([file("a")]),
    Workflow.addingFiles([file("b")]),
    Workflow.requeuedBy("again"),
  );
  expect(write).toEqual({
    taskId: "t",
    note: "sent back",
    maybeWorkflow: Option.some("other"),
    maybeFields: Option.some({ x: 1 }),
    files: [file("a"), file("b")],
    maybeRequeue: Option.some({ event: "again" }),
  });
  expect(
    pipe(
      Workflow.outcome("checked"),
      Workflow.withFields({ machine: "a", tries: 1 }),
      Workflow.withFields({ machine: "b" }),
      Workflow.withFiles([file("a")]),
      Workflow.withFiles([file("b")]),
      Workflow.withNote("ok"),
      Workflow.withFingerprint("f"),
      Workflow.withUsed({ ...Workflow.NOTHING_USED, compiles: 2 }),
      Workflow.withOthers([write]),
      Workflow.withListed([{ machine: "c" }]),
    ),
  ).toMatchObject({
    endState: "checked",
    maybeFields: Option.some({ machine: "b", tries: 1 }),
    files: [file("a"), file("b")],
    maybeNote: Option.some("ok"),
    maybeFingerprint: Option.some("f"),
    used: { childCpuSeconds: 0, compiles: 2, usage: [] },
    others: [write],
    maybeListed: Option.some([{ machine: "c" }]),
  });
});

test("registration rejects malformed outcome sets and incomplete or duplicate routes", () => {
  const problems = (endStates: string[]) => problemsOf({ ...graph, steps: [{ ...nth(graph.steps, 0), endStates }, nth(graph.steps, 1)] });
  expect(problems([])).toContain("step check has no outcomes");
  expect(problems(["yes", "yes"])).toContain("step check declares an outcome twice");
  expect(problems([" "])).toContain("step check has an empty outcome ID");
  expect(problemsOf({ ...graph, lines: graph.lines.slice(0, -1) })).toContain("end state sent of step publish has nowhere to go");
  expect(problemsOf({ ...graph, lines: [...graph.lines, nth(graph.lines, 3)] })).toContain("two lines leave step.check.yes");
});

test("an incomplete handwritten definition fails before any registration", () => {
  expect(() =>
    Workflow.make({
      ...Workflow.WORKFLOW_DEFAULTS,
      name: "incomplete",
      task,
      budgets: { agents: 0, cpu: 1 },
      endStates: ["finished"],
      events: { manual: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
      steps: () => ({ check }),
      lines: [{ ...Workflow.LINE_DEFAULTS, from: { event: "manual" }, to: { step: "check" } }],
    }),
  ).toThrow("end state yes of step check has nowhere to go");
});
