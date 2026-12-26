import { expect, test } from "bun:test";
import { Option } from "effect";
import type { GraphStep, WorkflowGraph } from "../../src/graph";
import { acceptsModel, type SelectedModel } from "../../src/model-selection";

const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
const classifier = { provider: "classifier", type: "classifier", permissions: ["classify"] };
const write: GraphStep = { id: "write", kind: "agent", endStates: ["ok"], modelGroup: "writing", access: { services: [], resources: ["primary"] } };
const judge: GraphStep = {
  id: "judge",
  kind: "code",
  endStates: ["ok"],
  modelGroup: "checking",
  access: { services: [], resources: ["judge"] },
  activity: { title: "Judge", description: "Judges", kind: "decision" },
};
const graph: WorkflowGraph = {
  name: "drafting",
  events: [],
  endStates: [],
  lines: [],
  budgets: { agents: 1, cpu: 1 },
  steps: [write, judge],
  resources: { primary: generation, backup: generation, judge: classifier },
  modelGroups: {
    writing: {
      kind: "agent",
      choices: [
        { resource: "primary", model: "writer" },
        { resource: "backup", model: "writer" },
      ],
    },
    checking: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
  },
};
const primary: SelectedModel = { resource: "primary", model: "writer", connector: "First" };
const reviewer: SelectedModel = { resource: "judge", model: "jev", connector: "Reviewer" };
const accepts = (step: GraphStep, choice: SelectedModel, of: WorkflowGraph = graph) => acceptsModel({ graph: of, step, maybeChoice: Option.some(choice) });

test("a step takes the model its group lists, on a resource it may use", () => {
  expect(accepts(write, primary)).toBe(true);
  expect(accepts(judge, reviewer)).toBe(true);
});

test("a step with a group takes no task without a choice, and one without a group none with a choice", () => {
  const { modelGroup: _group, ...ungrouped } = write;
  expect(acceptsModel({ graph, step: write, maybeChoice: Option.none() })).toBe(false);
  expect(acceptsModel({ graph, step: ungrouped, maybeChoice: Option.none() })).toBe(true);
  expect(accepts(ungrouped, primary)).toBe(false);
});

const { permissions: _generate, ...undeclared } = generation;
const refused: ReadonlyArray<{ readonly name: string; readonly step: GraphStep; readonly choice: SelectedModel; readonly of: WorkflowGraph }> = [
  { name: "a resource the step's access doesn't list", step: write, choice: { ...primary, resource: "backup" }, of: graph },
  { name: "a resource outside the group", step: write, choice: { ...primary, resource: "judge" }, of: graph },
  { name: "a model outside the group", step: write, choice: { ...primary, model: "other" }, of: graph },
  { name: "a blank model", step: write, choice: { ...primary, model: " " }, of: graph },
  { name: "a connector's path for its name", step: write, choice: { ...primary, connector: "/private/account" }, of: graph },
  { name: "a group the workflow doesn't declare", step: { ...write, modelGroup: "gone" }, choice: primary, of: graph },
  { name: "a resource declared without permissions", step: write, choice: primary, of: { ...graph, resources: { primary: undeclared } } },
  {
    name: "a resource declared with another permission",
    step: write,
    choice: primary,
    of: { ...graph, resources: { primary: { ...generation, permissions: ["read"] } } },
  },
  { name: "a resource of another provider", step: write, choice: primary, of: { ...graph, resources: { primary: { ...generation, provider: "other" } } } },
  { name: "a resource that isn't declared", step: write, choice: primary, of: { ...graph, resources: {} } },
  { name: "an agent's group on a code step", step: { ...write, kind: "code" }, choice: primary, of: graph },
  {
    name: "a decision's group on a step that makes none",
    step: { ...judge, activity: { title: "Judge", description: "Judges" } },
    choice: reviewer,
    of: graph,
  },
  {
    name: "a classifier without its permission",
    step: judge,
    choice: reviewer,
    of: { ...graph, resources: { judge: { ...classifier, permissions: ["read"] } } },
  },
];
test.each([...refused])("a claim is refused for $name", ({ step, choice, of }) => {
  expect(accepts(step, choice, of)).toBe(false);
});
