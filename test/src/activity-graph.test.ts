import { expect, test } from "bun:test";
import { Array as Arr, Option, Schema } from "effect";
import { jev } from "../../src/activity";
import { activityOfGraph } from "../../src/activity-graph";
import { AgentRunner } from "../../src/definition/agent-runner";
import * as TaskSchema from "../../src/definition/task-schema";
import * as Workflow from "../../src/definition/workflow";
import { problemsOf } from "../../src/graph";
import { nth } from "../present";

test("the executable definition keeps package-defined inputs, effects, guards, IDs and model order", () => {
  const generation = { provider: "agentic", type: "generative-inference" };
  const { graph } = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "example",
    maybeTitle: Option.some("Example"),
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    resources: { spare: generation, primary: generation },
    modelGroups: {
      writing: {
        kind: "agent",
        choices: [
          { resource: "primary", model: "First" },
          { resource: "spare", model: "Second" },
        ],
      },
    },
    events: { draft: { ...Workflow.EVENT_DEFAULTS, kind: "task", maybeSource: Option.some({ resource: "chess.match", eventTypes: ["castled"] }) } },
    endStates: ["draft"],
    budgets: { cpu: 1, agents: 1 },
    steps: (step) => ({
      draft: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "writing",
        endStates: [{ id: "ready", label: "Yes" }],
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner] },
        maybeActivity: Option.some({
          ...Workflow.ACTIVITY_DEFAULTS,
          title: "Draft",
          description: "Describe the match",
          maybeQuestion: Option.some("Ready?"),
          effects: [{ op: "action", resource: "chess.match", name: "annotate" }],
        }),
        run: function* () {
          return Workflow.outcome("ready");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "draft" }, to: { step: "draft" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "ready" }, to: { end: "draft" } },
    ],
  });
  const primary = { icon: "a", name: "First", credential: "secret" };
  const activity = activityOfGraph(graph, { primary, spare: { icon: "b", name: "Second" } });
  expect(Arr.get(activity.inputs, 0)).toEqual(
    Option.some({ id: "event:draft", originalId: "draft", name: "event", resource: "chess.match", eventTypes: ["castled"] }),
  );
  expect(Option.fromUndefinedOr(nth(activity.steps, 0).models)).toEqual(
    Option.some([
      { icon: "a", name: "First" },
      { icon: "b", name: "Second" },
    ]),
  );
  expect(nth(Option.getOrThrow(Option.fromUndefinedOr(nth(activity.steps, 0).effects)), 0)).toEqual({
    op: "action",
    resource: "chess.match",
    name: "annotate",
  });
  expect(nth(activity.edges, 1)).toMatchObject({ from: "draft", to: "end:draft", guard: "Yes" });
  const step = nth(graph.steps, 0);
  step.activity = { title: "Judge", description: "Check the text", kind: "decision" };
  expect(problemsOf(graph)).toContain("decision step draft cannot use generative inference");
  expect(Option.fromUndefinedOr(nth(activityOfGraph(graph, { primary }).steps, 0).models)).toEqual(Option.some([]));
  step.activity.classifiers = [jev];
  expect(Option.fromUndefinedOr(nth(activityOfGraph(graph).steps, 0).models)).toEqual(Option.some([jev]));
});
