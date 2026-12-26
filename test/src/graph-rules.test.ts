import { expect, test } from "bun:test";
import { defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Predicate } from "effect";
import { COMPUTE_WORKER_ENTRY, machineCommand, runsBundledWorker } from "../../src/compute/command";
import {
  defaultRetention,
  findEntryStep,
  generativeResourceNames,
  type GraphStep,
  isModelAlternative,
  lineIdOf,
  problemsOf,
  retentionOf,
  workflowRetentionOf,
  type WorkflowGraph,
} from "../../src/graph";
import { taskMigration } from "../../src/migration";

const writer = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
const agent = (id: string, resources: Array<string>, more: object): GraphStep => ({
  id,
  kind: "agent",
  endStates: ["ok"],
  access: { services: ["AgentRunner"], resources },
  ...more,
});
/** Tasks arrive at an end state that serves as the queue of `write`. */
const GRAPH: WorkflowGraph = {
  name: "ruled",
  events: [
    { id: "arrive", kind: "task", source: { resource: "desk", eventTypes: ["sent"] } },
    { id: "ask", kind: "request" },
  ],
  steps: [agent("write", ["first", "second"], { modelGroup: "writers" })],
  endStates: ["waiting", "done"],
  lines: [
    { from: { event: "arrive" }, to: { end: "waiting" } },
    { from: { event: "ask" }, to: { end: "done" } },
    { from: { end: "waiting" }, to: { step: "write" } },
    { from: { step: "write", endState: "ok" }, to: { end: "done" } },
  ].map((line) => ({ ...line, id: lineIdOf(line) })),
  budgets: { agents: 1, cpu: 1 },
  resources: { first: writer, second: writer, desk: writer },
  modelGroups: {
    writers: {
      kind: "agent",
      choices: [
        { resource: "first", model: "m" },
        { resource: "second", model: "m" },
        { resource: "desk", model: "m" },
      ],
    },
    judges: { kind: "decision", choices: [{ resource: "first", model: "m" }] },
  },
};

test("a step keeps its own records' time, else its workflow's, else the platform's", () => {
  const graph = { ...GRAPH, retention: { days: 3 }, steps: [agent("write", [], { retention: { keepAtLeastRuns: 5 } }), agent("other", [], {})] };
  expect(retentionOf(graph, "write")).toEqual({ days: 3, keepAtLeastRuns: 5 });
  expect(retentionOf(graph, "other")).toEqual({ days: 3, keepAtLeastRuns: defaultRetention.keepAtLeastRuns });
  expect(retentionOf(GRAPH, "write")).toEqual(defaultRetention);
  expect(workflowRetentionOf(graph)).toEqual({ days: 3, keepAtLeastRuns: defaultRetention.keepAtLeastRuns });
  expect(workflowRetentionOf(GRAPH)).toEqual(defaultRetention);
});

test("an event's entry step is found through the end state its tasks wait at", () => {
  const maybeStep = (event: string) => Option.map(findEntryStep(GRAPH, event), ({ id }) => id);
  expect(maybeStep("arrive")).toEqual(Option.some("write"));
  expect(maybeStep("ask")).toEqual(Option.none());
  expect(maybeStep("missing")).toEqual(Option.none());
});

test("a resource may stay unbound only when every step that lists it can choose another model", () => {
  expect(isModelAlternative(GRAPH, "second")).toBe(true);
  // An event's source must be bound, whatever else names it.
  const listed = { ...GRAPH, steps: [agent("write", ["first", "second", "desk"], { modelGroup: "writers" })] };
  expect(isModelAlternative(listed, "desk")).toBe(false);
  const needed = { ...GRAPH, steps: [...GRAPH.steps, agent("copy", ["second"], {})] };
  expect(isModelAlternative(needed, "second")).toBe(false);
  expect(isModelAlternative(GRAPH, "unused")).toBe(false);
});

test("a step writes only with a writers' group, or, in a graph without groups, with what its runner is given", () => {
  const namesOf = (step: GraphStep) => generativeResourceNames(GRAPH, step);
  expect(namesOf(agent("write", ["first"], { modelGroup: "writers" }))).toEqual(["first", "second", "desk"]);
  expect(namesOf(agent("write", ["first"], { modelGroup: "judges" }))).toEqual([]);
  expect(namesOf(agent("write", ["first"], {}))).toEqual(["first"]);
  expect(namesOf(agent("write", ["first"], { access: { services: ["Resources"], resources: ["first"] } }))).toEqual([]);
});

test("steps on one worker resource name one machine limit", () => {
  const on = (id: string, limit: object): GraphStep => ({
    id,
    kind: "code",
    endStates: ["ok"],
    access: { services: [], resources: ["pool"] },
    machine: { image: "i", command: ["c"], cpus: 1, memoryGib: 1, timeoutSeconds: 1, network: { kind: "none" }, filesystems: [], ...limit },
  });
  const pool = { provider: "compute", type: "worker", permissions: ["run"] };
  const problems = (limits: ReadonlyArray<object>) =>
    problemsOf({ ...GRAPH, steps: limits.map((limit, index) => on(`s${index}`, limit)), resources: { pool } });
  const disagree = "steps using compute worker pool must agree on its machine limit";
  expect(problems([{ most: 1 }, { most: 2 }])).toContain(disagree);
  expect(problems([{ most: 1 }, {}])).toContain(disagree);
  expect(problems([{ most: 1 }, { most: 1 }])).not.toContain(disagree);
  expect(problems([{}, {}])).not.toContain(disagree);
});

test("the bundled worker is recognized behind bun's options, and a machine installs only names with versions", () => {
  expect(runsBundledWorker(["bun", "--smol", "run", COMPUTE_WORKER_ENTRY])).toBe(true);
  expect(runsBundledWorker(["bun", "run", "own-worker.ts"])).toBe(false);
  expect(() => machineCommand(["a; b@1.0.0", "@jive-sh/workflow-platform@4.3.0"])).toThrow('"a; b@1.0.0" is no package name and version a machine may install');
});

test("a migration refuses the snapshot of another workflow before it reaches the component", async () => {
  const component: unknown = { tasks: { importTask: makeFunctionReference<"mutation">("nowhere:importTask") } };
  const isComponent = (value: unknown): value is Parameters<typeof taskMigration>[0] => Predicate.hasProperty(value, "tasks");
  if (!isComponent(component)) throw new Error("no component");
  const migrate = taskMigration(component, { workflow: "ruled", id: "i", version: "v", generation: 1 });
  const backend = convexTest(defineSchema({}), { "./_generated/api.ts": async () => ({}), "./migration.ts": async () => ({ migrate }) });
  const snapshot = { workflow: "other", sourceId: "s", fields: {}, startedBy: "arrive", at: { end: "done" }, enteredAt: 1, notes: [] };
  const answered = backend.mutation(makeFunctionReference<"mutation">("migration:migrate"), snapshot);
  await expect(answered).rejects.toThrow("Wrong migration owner");
});
