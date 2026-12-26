import { Schema } from "effect";
import { type GraphLine, type GraphStep, lineIdOf, type LineEnd, type LineStart, type SubWorkflow, type WorkflowGraph } from "../../src/graph";
import { at, DAY, hooks, MINUTE, type Recorded, SECOND, timerHooks } from "./backend";
import { jsonNull } from "../../src/testing/nulls";

/**
 * One run of every kind the component knows. Each scenario plays calls an organization or a worker makes, in an order that
 * reaches the branch it is named for; transcript.json holds what version 4.3.0 answered and stored at each one.
 */

const line = (from: LineStart, to: LineEnd): GraphLine => ({ id: lineIdOf({ from, to }), from, to });

/** A workflow of one code step, `check`, that ends `ok` at `done` or `bad` at `failed`. The others spread it. */
const CHECKING: WorkflowGraph = {
  name: "checking",
  events: [{ id: "arrive", kind: "task" }],
  steps: [{ id: "check", kind: "code", endStates: ["ok", "bad"] }],
  endStates: ["done", "failed"],
  lines: [
    line({ event: "arrive" }, { step: "check" }),
    line({ step: "check", endState: "ok" }, { end: "done" }),
    line({ step: "check", endState: "bad" }, { end: "failed" }),
  ],
  budgets: { agents: 1, cpu: 2 },
};
const CHECK: GraphStep = { id: "check", kind: "code", endStates: ["ok", "bad"] };

const spend = { fresh: 10, cacheWrite: 20, cacheRead: 30, output: 40, requests: 2, costUsd: 0.5, compiles: 3 };
const used = { ownCpuSeconds: 1.5, childCpuSeconds: 2, peakMemoryMb: 64, filesWritten: 1 };
const measurements = { spend, used, files: ["report.json"], transcripts: [{ name: "agent.json", ref: "t1" }] };
const file = (ref: string) => ({ name: "report.json", ref });

const take = (backend: Recorded, workflow: string, step: string, more: Readonly<Record<string, unknown>> = {}, worker = "worker") =>
  backend.mutation("worker:take", { worker, steps: [{ workflow, step, ...more }], leaseMs: MINUTE });
const complete = (backend: Recorded, workflow: string, taken: unknown, endState: string, more: Readonly<Record<string, unknown>> = {}) =>
  backend.mutation("worker:complete", { run: at(taken, "run"), workflow, endState, ...more });
const create = async (backend: Recorded, workflow: string, fields: unknown, more: Readonly<Record<string, unknown>> = {}) => {
  backend.pass(SECOND);
  return String(await backend.mutation("tasks:create", { workflow, fields, ...more }));
};
/** Every read a page or an organization makes of a workflow and one task. */
const readAll = async (backend: Recorded, workflow: string, task: string) => {
  await backend.query("workflows:get", { workflow });
  await backend.query("workflows:counts", { workflow });
  await backend.query("tasks:get", { task });
  await backend.query("tasks:notes", { task });
  await backend.query("steps:activityRuntime", { workflow, asOf: backend.now() });
};
const page = (cursor: unknown = jsonNull, numItems = 2) => ({ paginationOpts: { numItems, cursor } });

const registering = async (backend: Recorded) => {
  const register = (graph: WorkflowGraph, more: Readonly<Record<string, unknown>> = {}) => backend.mutation("workflows:register", { graph, ...more });
  await backend.query("workflows:get", { workflow: "checking" });
  await backend.query("workflows:counts", { workflow: "checking" });
  await register(CHECKING);
  await register(
    { ...CHECKING, title: "Checking", description: "Checks." },
    { package: { name: "checks", version: "1.0.0", repository: "https://example.org" } },
  );
  await register(CHECKING, { package: { name: "checks", version: "1.1.0" }, hooks, paused: true });
  await backend.query("workflows:get", { workflow: "checking" });
  const review = { step: "check", revision: "again", approval: "ok", rejection: "bad", failure: "broken" };
  await register(CHECKING, { review });
  const reviewed: WorkflowGraph = {
    ...CHECKING,
    steps: [{ id: "check", kind: "code", endStates: ["ok", "bad", "again", "broken"] }],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      { ...line({ step: "check", endState: "ok" }, { end: "done" }), guard: "Passed" },
      line({ step: "check", endState: "bad" }, { end: "failed" }),
      { ...line({ step: "check", endState: "again" }, { step: "check" }), limit: { times: 1, giveUp: "broken" } },
      line({ step: "check", endState: "broken" }, { end: "failed" }),
    ],
  };
  await register(reviewed, { review, paused: false });
  for (const endState of ["again", "again", "ok", "bad", "broken"]) {
    await create(backend, "checking", { endState });
    await complete(backend, "checking", await take(backend, "checking", "check"), endState);
  }
  await register(reviewed);
  await backend.mutation("workflows:setBudgets", { workflow: "checking", budgets: { agents: 0, cpu: 0 } });
  await create(backend, "checking", {});
  await take(backend, "checking", "check");
  await backend.mutation("workflows:setBudgets", { workflow: "checking", budgets: { agents: 0, cpu: 1 } });
  await backend.mutation("workflows:setBudgets", { workflow: "missing", budgets: { agents: 0, cpu: 1 } });
  // A replacement that would strand queued or running work is refused, and leaves the registration as it was.
  await register({ ...reviewed, events: [{ id: "arrive", kind: "change", field: "x" }] });
  await register({ ...reviewed, steps: [{ id: "other", kind: "code", endStates: ["ok"] }] });
  const running = await take(backend, "checking", "check");
  await register({ ...reviewed, steps: reviewed.steps.map((step) => ({ ...step, kind: "agent" })) });
  const second = line({ event: "again" }, { step: "check" });
  await register({ ...reviewed, events: [...reviewed.events, { id: "again", kind: "request" }], lines: [...reviewed.lines, second] });
  await complete(backend, "checking", running, "nowhere");
  await complete(backend, "other", running, "ok");
  await complete(backend, "checking", running, "ok");
  await complete(backend, "checking", running, "ok");
  await backend.mutation("workflows:remove", { workflow: "missing" });
  await backend.mutation("workflows:remove", { workflow: "checking" });
};

const refusedGraphs = async (backend: Recorded) => {
  const machine = {
    image: "image",
    command: ["bun", "worker.ts"],
    cpus: 1,
    memoryGib: 1,
    timeoutSeconds: 60,
    network: { kind: "none" as const },
    filesystems: [{ filesystem: "data", path: "data" }],
  };
  const worker = { provider: "compute", type: "worker", permissions: ["run"] };
  const graphs: ReadonlyArray<WorkflowGraph> = [
    { ...CHECKING, lines: [], endStates: ["done", "done"] },
    { ...CHECKING, steps: [{ ...CHECK, endStates: [] }, CHECK] },
    { ...CHECKING, steps: [{ ...CHECK, endStates: ["ok", "ok", " "] }] },
    { ...CHECKING, events: [{ id: "arrive", kind: "timer", everyMs: 1000, fieldsProblem: "no default" }] },
    {
      ...CHECKING,
      events: [
        { id: "arrive", kind: "timer", everyMs: 1000 },
        { id: "changes", kind: "change", field: "a", resumes: "gone" },
      ],
    },
    { ...CHECKING, events: [{ id: "arrive", kind: "list", key: "key", leftAs: "gone" }] },
    { ...CHECKING, steps: [{ ...CHECK, kind: "workflow" }] },
    {
      ...CHECKING,
      steps: [
        {
          ...CHECK,
          kind: "workflow",
          workflow: { name: "child", each: "items", returns: ["a"] },
          access: { services: [] },
          retries: { limit: 0, delayMs: -1, giveUp: "no" },
        },
      ],
    },
    {
      ...CHECKING,
      steps: [{ ...CHECK, access: { services: [], tasks: { read: [""], write: [""] }, resources: ["missing"] }, inputsSettledBy: ["gone"], syncs: "arrive" }],
    },
    { ...CHECKING, steps: [{ ...CHECK, inputsSettledBy: [], retention: { days: -1, keepAtLeastRuns: 0 } }], retention: { days: -1 }, inProgress: { limit: 0 } },
    { ...CHECKING, steps: [{ ...CHECK, machine, modelGroup: "none" }], resources: { "bad-name": { provider: "", type: "", permissions: ["a b", "a", "a"] } } },
    {
      ...CHECKING,
      steps: [
        {
          ...CHECK,
          machine: { ...machine, module: " ", most: -1, image: " ", command: [], cpus: 0 },
          access: { services: ["AgentRunner"], resources: ["machines"] },
        },
      ],
      resources: { machines: worker },
    },
    {
      ...CHECKING,
      steps: [{ ...CHECK, activity: { title: "t", description: "d", kind: "decision" }, access: { services: ["AgentRunner"], resources: ["writer"] } }],
      resources: { writer: { provider: "agentic", type: "generative-inference" } },
      modelGroups: { writing: { kind: "agent", title: " ", choices: [] }, other: { kind: "decision", choices: [{ resource: "writer", model: "" }] } },
    },
    {
      ...CHECKING,
      lines: [
        { ...line({ event: "arrive" }, { step: "check" }), guard: " ", limit: { times: 0, giveUp: "ok" } },
        line({ step: "gone", endState: "x" }, { end: "gone" }),
        line({ end: "gone" }, { step: "gone" }),
      ],
    },
    {
      ...CHECKING,
      lines: [
        line({ event: "arrive" }, { step: "check" }),
        { ...line({ step: "check", endState: "ok" }, { step: "check" }), limit: { times: 0, giveUp: "ok" } },
        { ...line({ step: "check", endState: "bad" }, { step: "check" }), limit: { times: 1, giveUp: "ok" } },
      ],
    },
  ];
  for (const graph of graphs) await backend.mutation("workflows:register", { graph });
};

const tasksAndPlaces = async (backend: Recorded) => {
  const graph = {
    ...CHECKING,
    events: [
      { id: "arrive", kind: "task" },
      { id: "send", kind: "request", source: { resource: "desk", eventTypes: ["sent"] } },
      { id: "renamed", kind: "change", field: "name" },
      { id: "supplied", kind: "change", field: "supply", resumes: "parked" },
    ],
    steps: [
      { id: "check", kind: "code", endStates: ["ok", "bad", "short"] },
      { id: "index", kind: "code", endStates: ["indexed"] },
      { id: "finish", kind: "agent", endStates: ["finished"] },
    ],
    endStates: ["done", "failed", "parked", "ready"],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      { ...line({ event: "send" }, { step: "check" }), guard: "Sent" },
      line({ event: "renamed" }, { step: "index" }),
      line({ event: "supplied" }, { step: "check" }),
      line({ step: "check", endState: "ok" }, { end: "ready" }),
      line({ step: "check", endState: "bad" }, { end: "failed" }),
      line({ step: "check", endState: "short" }, { end: "parked" }),
      line({ step: "index", endState: "indexed" }, { end: "done" }),
      line({ end: "ready" }, { step: "finish" }),
      line({ step: "finish", endState: "finished" }, { end: "done" }),
    ],
  };
  const workflow = "checking";
  await backend.mutation("workflows:register", { graph });
  const first = await create(backend, workflow, { name: "first", group: "a" }, { files: [file("f1")] });
  const second = await create(backend, workflow, { name: "second", group: "b" }, { event: "send" });
  const third = await create(backend, workflow, { name: "third", group: "a", nested: { list: [1, "two", jsonNull] } });
  await create(backend, workflow, {}, { event: "renamed" });
  await create(backend, workflow, {}, { event: "missing" });
  await create(backend, "missing", {});
  await readAll(backend, workflow, first);
  await backend.query("tasks:get", { task: "no id" });
  for (const place of [{ line: "event.arrive>step.check" }, { inFrontOf: "check" }, { step: "check" }, { end: "ready" }]) {
    const reply = await backend.query("places:tasksAt", { workflow, place, ...page() });
    await backend.query("places:tasksAt", { workflow, place, ...page(at(reply, "continueCursor")) });
  }
  for (const place of [{ line: "none" }, { inFrontOf: "none" }]) await backend.query("places:tasksAt", { workflow, place, ...page() });
  await backend.query("places:tasksAt", { workflow, place: { inFrontOf: "check" }, ...page("") });
  await backend.query("places:tasksAt", { workflow, place: { inFrontOf: "check" }, ...page("1:x") });
  await backend.query("places:tasksAt", { workflow: "missing", place: { step: "check" }, ...page() });
  await backend.mutation("tasks:moveToFront", { workflow, tasks: [third, second, "no id"], note: "sooner" });
  const taken = await take(backend, workflow, "check");
  await backend.query("places:tasksAt", { workflow, place: { step: "check" }, ...page() });
  await backend.query("worker:runOf", { run: at(taken, "run") });
  await backend.query("worker:runOf", { run: "no id" });
  await backend.mutation("tasks:moveToFront", { workflow, tasks: [third, first], note: "again" });
  await backend.mutation("tasks:requeue", { task: third, event: "send", note: "too early" });
  // Fields that change while the task is in a step start their event's flow at once.
  await backend.mutation("tasks:setFields", { task: third, fields: { name: "third, renamed", group: "a" }, files: [file("f2")] });
  await backend.mutation("tasks:setFields", { task: third, fields: { name: "third, again", group: "a" } });
  await complete(backend, workflow, taken, "ok", { fields: { name: "third, checked", group: "c" }, files: [file("f3")], measurements, note: "looks right" });
  await backend.query("tasks:find", { workflow, limit: 10 });
  for (const where of [{ group: "a" }, { group: "c", name: "third, checked" }, { missing: 1 }])
    await backend.query("tasks:find", { workflow, where, limit: 10 });
  for (const place of [{ inFrontOf: "check" }, { step: "check" }, { end: "ready" }, { line: "event.send>step.check" }]) {
    await backend.query("tasks:find", { workflow, at: place, where: {}, limit: 1 });
  }
  await backend.query("tasks:find", { workflow: "missing", limit: 1 });
  const finishing = await take(backend, workflow, "finish");
  await complete(backend, workflow, finishing, "finished", { measurements: { ...measurements, agent: "writer", usageIncomplete: true, fingerprint: "f" } });
  const indexing = await take(backend, workflow, "index");
  await complete(backend, workflow, indexing, "indexed", { measurements: { ...measurements, usage: [{ provider: "p", model: "m", unit: "usd", value: 1 }] } });
  await readAll(backend, workflow, third);
  // A task sent back through an event, by itself and with new fields, then one that waits where a change resumes it.
  await backend.mutation("tasks:requeue", { task: third, event: "send", note: "once more" });
  await backend.mutation("tasks:requeue", { task: second, event: "send", fields: { name: "second", group: "z" }, note: "still waiting" });
  await backend.mutation("tasks:requeue", { task: third, event: "renamed", note: "no such event" });
  await backend.mutation("worker:oldestTakeable", {
    steps: [
      { workflow, step: "check" },
      { workflow, step: "finish" },
    ],
  });
  await complete(backend, workflow, await take(backend, workflow, "check"), "short");
  await backend.mutation("tasks:setFields", { task: third, fields: { name: "third, checked", group: "c", supply: 1 } });
  await backend.mutation("tasks:setFields", { task: second, fields: { name: "second", group: "z", supply: 1 } });
  await backend.mutation("tasks:setFields", { task: first, fields: { name: "first", group: "a", supply: 1 } });
  // Another task's run writes here.
  const by = { workflow: "other", step: "write", task: "elsewhere" };
  const write = (task: string, more: Readonly<Record<string, unknown>>) => backend.mutation("tasks:writeOther", { task, note: "seen", by, ...more });
  await write("no id", {});
  await write(first, { fields: { name: "first, seen" }, files: [file("f4")] });
  await write(third, { requeue: { event: "arrive" } });
  await write(third, { requeue: { event: "renamed" } });
  const held = await take(backend, workflow, "check");
  await write(at(held, "task", "id"), { fields: {} });
  await complete(backend, workflow, held, "bad", { skippedOthers: [{ workflow, task: first, reason: "it was in step check" }] });
  await backend.query("steps:stepRuns", { workflow, step: "check", ...page(jsonNull, 10) });
  await backend.query("steps:stepRuns", { workflow, step: "check", since: backend.now(), ...page(jsonNull, 10) });
  await backend.query("steps:recentRuns", { workflow, step: "check", limit: 3 });
  await backend.query("steps:recentRuns", { workflow, step: "check", limit: 11 });
  await backend.query("steps:stepStats", { workflow, step: "check", since: 0 });
  await backend.query("steps:stepStats", { workflow, step: "finish", since: 0, until: backend.now() });
  await backend.query("steps:stepStats", { workflow, step: "none", since: 0 });
  const queued = [line({ event: "arrive" }, { step: "check" }).id, line({ end: "ready" }, { step: "finish" }).id];
  await backend.query("places:pendingForUpgrade", { workflow, lines: queued });
  await backend.query("places:pendingForUpgrade", { workflow, lines: ["none"] });
  await backend.query("places:pendingForUpgrade", { workflow: "missing", lines: queued });
  await readAll(backend, workflow, first);
  await readAll(backend, workflow, second);
  await backend.mutation("workflows:remove", { workflow });
};

const pausing = async (backend: Recorded) => {
  const workflow = "checking";
  await backend.mutation("workflows:register", { graph: CHECKING, paused: true });
  const task = await create(backend, workflow, {});
  await take(backend, workflow, "check");
  await backend.mutation("workflows:setPaused", { workflow, paused: true });
  await backend.mutation("workflows:setPaused", { workflow, paused: false });
  await backend.settle();
  await backend.mutation("workflows:setPaused", { workflow: "missing", paused: true });
  const running = await take(backend, workflow, "check");
  await backend.mutation("workflows:setPaused", { workflow, paused: true });
  await complete(backend, workflow, running, "ok");
  await readAll(backend, workflow, task);
  await backend.mutation("workflows:register", { graph: CHECKING, paused: false });
};

const timers = async (backend: Recorded) => {
  const graph = (name: string): WorkflowGraph => ({
    ...CHECKING,
    name,
    events: [{ id: "tick", kind: "timer", everyMs: 5 * MINUTE, fields: { name: "turn" } }],
    lines: CHECKING.lines.map((one) => ("event" in one.from ? line({ event: "tick" }, one.to) : one)),
    budgets: { agents: 0, cpu: 1 },
  });
  const turns = (workflow: string) => backend.query("events:skippedTimerTurns", { workflow });
  await backend.mutation("workflows:register", { graph: graph("alone") });
  backend.pass(5 * MINUTE);
  await backend.due("events:timerTick");
  await backend.settle();
  await backend.due("events:timerTurn");
  await turns("alone");
  const taken = await take(backend, "alone", "check");
  await backend.due("events:timerTurn");
  await turns("alone");
  // Only a workforce that registered a hook decides on a turn.
  await backend.due("events:timerTurn", "events:startTimerTurn");
  await backend.mutation("events:timerTurn", { workflow: "alone", event: "none" });
  await backend.mutation("events:timerTurn", { workflow: "alone", event: "tick", generation: 1 });
  await backend.mutation("events:timerTick", { workflow: "missing", event: "tick" });
  await complete(backend, "alone", taken, "ok");
  await backend.due("events:timerTurn");
  await backend.mutation("workflows:setPaused", { workflow: "alone", paused: true });
  await backend.due("events:timerTurn");
  await turns("alone");
  // One with declared resources waits for its organization, which starts or refuses each turn.
  const bound = { resources: { source: { provider: "git-host", type: "repository" } } };
  await backend.mutation("workflows:register", { graph: { ...graph("bound"), ...bound } });
  backend.pass(5 * MINUTE);
  await backend.due("events:timerTick");
  await backend.settle();
  await turns("bound");
  await backend.mutation("workflows:register", { graph: { ...graph("bound"), ...bound }, hooks: timerHooks });
  backend.pass(5 * MINUTE);
  await backend.due("events:timerTick");
  await backend.settle();
  await turns("bound");
  await complete(backend, "bound", await take(backend, "bound", "check"), "ok");
  backend.refusedTurns.add("bound");
  await backend.due("events:timerTurn");
  await backend.settle();
  await turns("bound");
  await backend.mutation("events:startTimerTurn", { workflow: "alone", event: "tick" });
  await backend.mutation("events:refuseTimerTurn", { workflow: "alone", event: "tick", reason: "late" });
};

const lists = async (backend: Recorded) => {
  const workflow = "syncing";
  const graph: WorkflowGraph = {
    name: workflow,
    events: [
      { id: "turn", kind: "task" },
      { id: "items", kind: "list", key: "key", leftAs: "left" },
    ],
    steps: [
      { id: "sync", kind: "code", endStates: ["synced"], syncs: "items" },
      { id: "work", kind: "code", endStates: ["worked"] },
    ],
    endStates: ["done", "left"],
    lines: [
      line({ event: "turn" }, { step: "sync" }),
      line({ event: "items" }, { step: "work" }),
      line({ step: "sync", endState: "synced" }, { end: "done" }),
      line({ step: "work", endState: "worked" }, { end: "done" }),
    ],
    budgets: { agents: 0, cpu: 4 },
  };
  await backend.mutation("workflows:register", { graph });
  const sync = async (listed: ReadonlyArray<unknown>) => {
    await create(backend, workflow, {});
    await complete(backend, workflow, await take(backend, workflow, "sync"), "synced", { listed });
    await backend.settle();
  };
  const item = (key: string) => ({ key, size: key.length });
  const many = Array.from({ length: 53 }, (_, index) => item(`k${String(index).padStart(2, "0")}`));
  await sync(many);
  const working = await take(backend, workflow, "work");
  await complete(backend, workflow, await take(backend, workflow, "work"), "worked");
  await complete(backend, workflow, await take(backend, workflow, "work"), "worked");
  // The first is in a step, two have ended, and the rest leave the list.
  await sync([item("k01")]);
  await complete(backend, workflow, working, "worked");
  await sync([item("k00"), item("k02"), item("k03"), item("new")]);
  await complete(backend, workflow, await take(backend, workflow, "work"), "worked", { listed: [] });
  await sync([]);
  await create(backend, workflow, {});
  const refused = await take(backend, workflow, "sync");
  await complete(backend, workflow, refused, "synced");
  await complete(backend, workflow, refused, "synced", { listed: [{ key: 1 }] });
  await complete(backend, workflow, refused, "synced", { listed: ["text"] });
  await create(backend, workflow, item("k99"), { event: "items" });
};

const limits = async (backend: Recorded) => {
  const twoSteps = (name: string): WorkflowGraph => ({
    ...CHECKING,
    name,
    steps: [
      { id: "check", kind: "code", endStates: ["ok"] },
      { id: "finish", kind: "code", endStates: ["finished"] },
    ],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      line({ step: "check", endState: "ok" }, { step: "finish" }),
      line({ step: "finish", endState: "finished" }, { end: "done" }),
    ],
    budgets: { agents: 0, cpu: 5 },
  });
  for (const [name, inProgress] of [
    ["whole", { limit: 2 }],
    ["each", { limit: 1, per: "group" }],
  ] as const) {
    await backend.mutation("workflows:register", { graph: { ...twoSteps(name), inProgress } });
    for (const group of ["a", "a", "b", "c"]) await create(backend, name, { group });
    const first = await take(backend, name, "check");
    await take(backend, name, "check");
    await take(backend, name, "check");
    await take(backend, name, "check");
    await backend.query("workflows:counts", { workflow: name });
    await complete(backend, name, first, "ok");
    await take(backend, name, "check");
    await backend.mutation("workflows:setRunLimit", { workflow: name, limit: 1 });
    await backend.query("workflows:counts", { workflow: name });
    await complete(backend, name, await take(backend, name, "finish"), "finished");
    await take(backend, name, "check");
    await backend.mutation("workflows:setRunLimit", { workflow: name, limit: jsonNull });
    await take(backend, name, "check");
    await backend.query("workflows:counts", { workflow: name });
  }
  for (const limit of [0, 1.5]) await backend.mutation("workflows:setRunLimit", { workflow: "whole", limit });
  await backend.mutation("workflows:setRunLimit", { workflow: "missing", limit: 1 });
  // A loop travelled as often as its limit, then the count starting over when a change resumes the task.
  const loop = {
    ...CHECKING,
    name: "loop",
    events: [
      { id: "arrive", kind: "task" },
      { id: "changed", kind: "change", field: "input", resumes: "failed" },
    ],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      line({ event: "changed" }, { step: "check" }),
      { ...line({ step: "check", endState: "ok" }, { step: "check" }), limit: { times: 2, giveUp: "bad" } },
      line({ step: "check", endState: "bad" }, { end: "failed" }),
    ],
  };
  await backend.mutation("workflows:register", { graph: loop });
  const task = await create(backend, "loop", { input: 1 });
  for (const round of [1, 2, 3]) await complete(backend, "loop", await take(backend, "loop", "check"), "ok", { note: `round ${round}` });
  await backend.mutation("tasks:setFields", { task, fields: { input: 2 } });
  await complete(backend, "loop", await take(backend, "loop", "check"), "ok");
  await readAll(backend, "loop", task);
};

const retries = async (backend: Recorded) => {
  const graph = (name: string, step: GraphStep): WorkflowGraph => ({ ...CHECKING, name, steps: [step] });
  const fail = (taken: unknown, more: Readonly<Record<string, unknown>> = {}) =>
    backend.mutation("worker:fail", { run: at(taken, "run"), error: "it broke", ...more });
  await backend.mutation("workflows:register", { graph: graph("limited", { ...CHECK, retries: { limit: 2, delayMs: MINUTE, giveUp: "bad" } }) });
  const limited = await create(backend, "limited", {});
  await fail(await take(backend, "limited", "check"), { measurements });
  await take(backend, "limited", "check");
  backend.pass(2 * MINUTE);
  await fail(await take(backend, "limited", "check"), { outside: { service: "claude", reason: "a limit" } });
  backend.pass(2 * MINUTE);
  await fail(await take(backend, "limited", "check"), { outside: { service: "claude", reason: "a limit", retryAt: backend.now() + 10 * MINUTE } });
  backend.pass(5 * MINUTE);
  await take(backend, "limited", "check");
  backend.pass(6 * MINUTE);
  await fail(await take(backend, "limited", "check"), { outside: { service: "claude", reason: "a limit", retryAt: 1 } });
  backend.pass(30 * MINUTE);
  await fail(await take(backend, "limited", "check"), { error: "x".repeat(9000) });
  await readAll(backend, "limited", limited);
  await backend.mutation("workflows:register", { graph: graph("unlimited", CHECK) });
  const unlimited = await create(backend, "unlimited", {});
  await create(backend, "unlimited", { later: true });
  for (const wait of [1, 2, 4]) {
    await fail(await take(backend, "unlimited", "check"));
    backend.pass(wait * MINUTE + SECOND);
  }
  const last = await take(backend, "unlimited", "check");
  await complete(backend, "unlimited", last, "ok");
  await fail(last);
  await backend.mutation("worker:releaseRetries", { workflow: "unlimited" });
  await backend.settle();
  await readAll(backend, "unlimited", unlimited);
};

const leases = async (backend: Recorded) => {
  const workflow = "checking";
  await backend.mutation("workflows:register", { graph: CHECKING });
  const task = await create(backend, workflow, {});
  const taken = await take(backend, workflow, "check");
  const run = at(taken, "run");
  backend.pass(30 * SECOND);
  await backend.mutation("worker:heartbeat", { run, leaseMs: MINUTE });
  backend.pass(30 * SECOND);
  // The check of the first lease finds it extended, and is scheduled again for when it ends.
  await backend.due("worker:expireLease");
  backend.pass(31 * SECOND);
  await backend.due("worker:expireLease");
  await backend.due("worker:expireLease");
  await backend.mutation("worker:heartbeat", { run, leaseMs: MINUTE });
  await complete(backend, workflow, taken, "ok");
  await take(backend, workflow, "check", {}, "another");
  backend.pass(MINUTE);
  const again = await take(backend, workflow, "check", {}, "another");
  await complete(backend, workflow, again, "ok");
  await backend.mutation("worker:expireLease", { run: at(again, "run") });
  await readAll(backend, workflow, task);
  const dead = await create(backend, workflow, {});
  const gone = await take(backend, workflow, "check");
  await backend.forgetWorker();
  backend.pass(2 * MINUTE);
  await backend.mutation("worker:expireLease", { run: at(gone, "run") });
  await readAll(backend, workflow, dead);
};

const parentOf = (name: string, workflow: SubWorkflow, endStates: ReadonlyArray<string>): WorkflowGraph => ({
  ...CHECKING,
  name,
  events: [
    { id: "arrive", kind: "task" },
    { id: "collected", kind: "change", field: "results" },
  ],
  steps: [
    { id: "delegate", kind: "workflow", endStates: [...endStates], workflow },
    { id: "count", kind: "code", endStates: ["counted"] },
  ],
  lines: [
    line({ event: "arrive" }, { step: "delegate" }),
    line({ event: "collected" }, { step: "count" }),
    ...endStates.map((endState) => line({ step: "delegate", endState }, { end: "done" })),
    line({ step: "count", endState: "counted" }, { end: "done" }),
  ],
});
const child = {
  ...CHECKING,
  name: "child",
  events: [
    { id: "arrive", kind: "task" },
    { id: "supplied", kind: "change", field: "supply", resumes: "parked" },
  ],
  steps: [{ id: "check", kind: "code", endStates: ["ok", "bad", "short"] }],
  endStates: ["done", "failed", "parked"],
  lines: [...CHECKING.lines, line({ event: "supplied" }, { step: "check" }), line({ step: "check", endState: "short" }, { end: "parked" })],
  budgets: { agents: 0, cpu: 100 },
};

const subWorkflows = async (backend: Recorded) => {
  await backend.mutation("workflows:register", { graph: child, hooks });
  await backend.mutation("workflows:register", { graph: parentOf("parent", { name: "child", returns: ["answer", "missing"] }, ["done", "failed"]), hooks });
  const parent = await create(backend, "parent", { question: 1 }, { files: [file("f1")] });
  await backend.query("tasks:subWorkflowTasks", { task: parent });
  await backend.settle();
  await backend.query("tasks:subWorkflowTasks", { task: parent });
  const taken = await take(backend, "child", "check");
  const kid = at(taken, "task", "id");
  await complete(backend, "child", taken, "short");
  await backend.settle();
  await backend.mutation("tasks:setFields", { task: kid, fields: { question: 1, supply: 1 } });
  await complete(backend, "child", await take(backend, "child", "check"), "ok", { fields: { question: 1, answer: 42 } });
  await backend.settle();
  await readAll(backend, "parent", parent);
  // Re-opened after its parent moved on: its new end is kept on the parent as a note.
  await backend.mutation("tasks:requeue", { task: kid, event: "arrive", note: "wrong" });
  await complete(backend, "child", await take(backend, "child", "check"), "bad");
  await backend.settle();
  await backend.query("tasks:notes", { task: parent });
  // Sent back into the step, the parent waits on a new child: the old one ending again is no end of that entry.
  await backend.mutation("tasks:requeue", { task: parent, event: "arrive", note: "again" });
  await backend.settle();
  backend.pass(SECOND);
  await backend.mutation("tasks:requeue", { task: kid, event: "arrive", note: "and again" });
  const both = [await take(backend, "child", "check"), await take(backend, "child", "check")];
  for (const one of [...both].reverse()) {
    await complete(backend, "child", one, "ok", { fields: { answer: at(one, "run") } });
    await backend.settle();
    await backend.query("tasks:subWorkflowTasks", { task: parent });
  }
  await readAll(backend, "parent", parent);
  await backend.query("steps:subWorkflowSpend", { parent: { workflow: "parent", step: "delegate" }, since: 0 });
  await backend.query("steps:subWorkflowSpend", { parent: { workflow: "parent", step: "delegate" }, since: 0, until: 1 });
  await backend.query("tasks:subWorkflowTaskOf", { flow: "no id", entryIndex: 0 });
  await backend.mutation("workflows:register", { graph: { ...child, name: "alone" }, paused: true });
  await backend.mutation("workflows:register", { graph: parentOf("unhooked", { name: "child" }, ["done", "failed"]) });
  await create(backend, "unhooked", {});
};

const fanOut = async (backend: Recorded) => {
  await backend.mutation("workflows:register", { graph: child, hooks });
  const each = { name: "child", each: "items", collect: { endState: "done", into: "results" } };
  await backend.mutation("workflows:register", { graph: parentOf("many", each, ["ended"]), hooks });
  await create(backend, "many", { items: [] });
  await create(backend, "many", { items: "no list" });
  const small = await create(backend, "many", { items: [{ n: 1 }, { n: 2 }, { n: 3 }], results: "replaced" });
  await backend.settle();
  for (const endState of ["ok", "bad", "ok"]) {
    await complete(backend, "child", await take(backend, "child", "check"), endState, { measurements });
    await backend.settle();
  }
  await readAll(backend, "many", small);
  await complete(backend, "many", await take(backend, "many", "count"), "counted");
  const large = await create(backend, "many", { items: Array.from({ length: 28 }, (_, n) => ({ n })) });
  await backend.query("tasks:subWorkflowTasks", { task: large });
  await backend.settle();
  await backend.query("workflows:counts", { workflow: "child" });
  await backend.query("steps:subWorkflowSpend", { parent: { workflow: "many", step: "delegate" }, since: 0 });
};

const lostHooks = async (backend: Recorded) => {
  // Hooks that never make their tasks, as when the scheduler lost them.
  const nowhere = { startSubWorkflowTasks: "function://;workforce:lost", subWorkflowTaskEnded: "function://;workforce:lost" };
  await backend.mutation("workflows:register", { graph: parentOf("many", { name: "child", each: "items" }, ["ended"]), hooks: nowhere });
  const task = await create(backend, "many", { items: Array.from({ length: 27 }, (_, n) => ({ n })) });
  const sweep = (olderThanMs: number, upTo: number) => backend.mutation("tasks:sweepSubWorkflowSteps", { workflow: "many", olderThanMs, upTo });
  await sweep(MINUTE, 10);
  backend.pass(2 * MINUTE);
  await sweep(MINUTE, 10);
  await sweep(MINUTE, 0);
  await backend.mutation("workflows:register", { graph: child, hooks });
  await backend.mutation("workflows:register", { graph: parentOf("many", { name: "child", each: "items" }, ["ended"]), hooks });
  await sweep(MINUTE, 100);
  await backend.settle();
  await backend.query("tasks:subWorkflowTasks", { task });
  await sweep(MINUTE, 100);
};

const fingerprints = async (backend: Recorded) => {
  const workflow = "gated";
  const graph = {
    ...CHECKING,
    name: workflow,
    steps: [
      { id: "gate", kind: "code", endStates: ["changed", "unchanged"], inputsSettledBy: ["done"] },
      { id: "check", kind: "code", endStates: ["ok", "bad"] },
    ],
    endStates: ["done", "failed", "same"],
    lines: [
      line({ event: "arrive" }, { step: "gate" }),
      line({ step: "gate", endState: "changed" }, { step: "check" }),
      line({ step: "gate", endState: "unchanged" }, { end: "same" }),
      line({ step: "check", endState: "ok" }, { end: "done" }),
      line({ step: "check", endState: "bad" }, { end: "failed" }),
    ],
  };
  await backend.mutation("workflows:register", { graph });
  for (const [fingerprint, endState] of [
    ["one", "bad"],
    ["one", "ok"],
    ["two", "bad"],
    ["one", "ok"],
  ] as const) {
    await create(backend, workflow, {});
    await complete(backend, workflow, await take(backend, workflow, "gate"), "changed", { measurements: { ...measurements, fingerprint } });
    await complete(backend, workflow, await take(backend, workflow, "check"), endState);
  }
  await create(backend, workflow, {});
  await complete(backend, workflow, await take(backend, workflow, "gate"), "unchanged");
};

const models = async (backend: Recorded) => {
  const workflow = "modelled";
  const generation = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
  const graph = {
    ...CHECKING,
    name: workflow,
    resources: { primary: generation, backup: generation, judge: { provider: "classifier", type: "classifier", permissions: ["classify"] } },
    modelGroups: {
      writing: {
        kind: "agent",
        title: "Drafting",
        choices: [
          { resource: "primary", model: "writer" },
          { resource: "backup", model: "writer" },
        ],
      },
      checking: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
    },
    steps: [
      { id: "write", kind: "agent", modelGroup: "writing", access: { services: ["AgentRunner"], resources: ["primary", "backup"] }, endStates: ["written"] },
      {
        id: "check",
        kind: "code",
        modelGroup: "checking",
        access: { services: ["Resources"], resources: ["judge"] },
        activity: { kind: "decision", title: "Check", description: "Checks the draft", question: "Is it good?" },
        endStates: ["ok"],
      },
    ],
    endStates: ["done"],
    lines: [
      line({ event: "arrive" }, { step: "write" }),
      line({ step: "write", endState: "written" }, { step: "check" }),
      line({ step: "check", endState: "ok" }, { end: "done" }),
    ],
  };
  const primary = { resource: "primary", model: "writer", connector: "First" };
  const judge = { resource: "judge", model: "jev", connector: "Reviewer" };
  await backend.mutation("workflows:register", { graph });
  const task = await create(backend, workflow, {});
  for (const modelChoice of [judge, { ...primary, model: "other" }, { ...primary, connector: "/private" }, { ...primary, resource: "missing" }]) {
    await take(backend, workflow, "write", { modelChoice });
  }
  await take(backend, workflow, "write");
  const written = await take(backend, workflow, "write", { modelChoice: primary });
  const run = at(written, "run");
  await backend.query("worker:runOf", { run });
  await backend.mutation("worker:heartbeat", { run, leaseMs: MINUTE });
  // Past the lease, a run may not use its account any more, though nothing has ended it yet.
  backend.pass(MINUTE + SECOND);
  await backend.query("worker:runOf", { run });
  await backend.mutation("worker:heartbeat", { run, leaseMs: MINUTE });
  await complete(backend, workflow, written, "written", { measurements: { ...measurements, agent: "writer" } });
  await take(backend, workflow, "check", { modelChoice: primary });
  await complete(backend, workflow, await take(backend, workflow, "check", { modelChoice: judge }), "ok");
  await backend.query("steps:recentRuns", { workflow, step: "write", limit: 1 });
  await readAll(backend, workflow, task);
};

const draining = async (backend: Recorded) => {
  const workflow = "checking";
  const graph = {
    ...CHECKING,
    steps: [
      { id: "check", kind: "code", endStates: ["ok"] },
      { id: "finish", kind: "code", endStates: ["finished"] },
    ],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      line({ step: "check", endState: "ok" }, { step: "finish" }),
      line({ step: "finish", endState: "finished" }, { end: "done" }),
    ],
  };
  await backend.mutation("workflows:register", { graph });
  await create(backend, workflow, {});
  const steps = ["check", "finish"].map((step) => ({ workflow, step, drainOnly: true }));
  await backend.mutation("worker:oldestTakeable", { steps });
  await take(backend, workflow, "check", { drainOnly: true });
  await complete(backend, workflow, await take(backend, workflow, "check"), "ok");
  await backend.mutation("worker:oldestTakeable", { steps });
  await complete(backend, workflow, await take(backend, workflow, "finish", { drainOnly: true }), "finished");
  await backend.mutation("worker:oldestTakeable", { steps: [{ workflow, step: "missing" }] });
  await backend.mutation("worker:oldestTakeable", { steps: [{ workflow: "missing", step: "check" }] });
};

const machines = async (backend: Recorded) => {
  const workflow = "computed";
  const machine = {
    image: "image",
    command: ["bun", "worker.ts"],
    cpus: 1,
    memoryGib: 1,
    timeoutSeconds: 60,
    network: { kind: "addresses" as const, addresses: ["192.0.2.1"], ports: [443] },
    filesystems: [],
  };
  const access = { services: [], resources: ["machines"] };
  const graph = {
    ...CHECKING,
    name: workflow,
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    steps: [
      { id: "check", kind: "code", endStates: ["ok"], machine: { ...machine, most: 3 }, access },
      { id: "write", kind: "agent", endStates: ["written"], machine: { ...machine, most: 3, module: "m/workflows" }, access },
    ],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      line({ step: "check", endState: "ok" }, { step: "write" }),
      line({ step: "write", endState: "written" }, { end: "done" }),
    ],
    budgets: { agents: 1, cpu: 3 },
  };
  await backend.mutation("workflows:register", { graph });
  const steps = ["check", "write"];
  const demand = (more: Readonly<Record<string, unknown>> = {}) =>
    backend.mutation("worker:machineDemand", { workflow, live: [], available: [{ resource: "machines", most: 3, steps }], ...more });
  const live = (worker: string, more: Readonly<Record<string, unknown>> = {}) => ({ worker, resource: "machines", step: "check", ...more });
  await demand();
  for (const n of [1, 2, 3, 4]) await create(backend, workflow, { n });
  await demand();
  await demand({ available: [{ resource: "machines", steps }] });
  await demand({ available: [] });
  await demand({ live: [live("pool/a"), live("pool/b", { draining: true }), { worker: "pool/c", resource: "machines" }] });
  await demand({ live: [live("pool/a", { proposed: true }), live("pool/b", { proposed: true })], confirm: "pool/a" });
  await demand({ live: [live("pool/a", { proposed: true }), live("pool/b", { proposed: true })], confirm: "pool/z" });
  await demand({ live: [live("pool/a"), live("pool/b", { step: "write" })], refreshOnly: true });
  const taken = await take(backend, workflow, "check", {}, "compute:pool/a");
  await demand({ live: [live("pool/a"), live("pool/b")] });
  await complete(backend, workflow, taken, "ok");
  await demand({ live: [live("pool/a"), live("pool/b"), live("pool/c"), live("pool/d", { step: "write" }), live("pool/e", { step: "write" })] });
  const failing = await take(backend, workflow, "check");
  await backend.mutation("worker:fail", { run: at(failing, "run"), error: "again" });
  await demand();
  backend.pass(2 * MINUTE);
  await demand();
  await backend.mutation("workflows:setRunLimit", { workflow, limit: 1 });
  await demand();
  await backend.mutation("workflows:setPaused", { workflow, paused: true });
  await demand({ live: [live("pool/a")] });
};

const importing = async (backend: Recorded) => {
  const workflow = "imported";
  const graph = {
    ...CHECKING,
    name: workflow,
    events: [
      { id: "arrive", kind: "task" },
      { id: "items", kind: "list", key: "key", leftAs: "failed" },
      { id: "changed", kind: "change", field: "x" },
    ],
    steps: [
      { id: "check", kind: "code", endStates: ["ok", "bad"], retries: { limit: 3, delayMs: MINUTE, giveUp: "bad" } },
      { id: "sync", kind: "code", endStates: ["synced"], syncs: "items" },
    ],
    lines: [
      line({ event: "arrive" }, { step: "check" }),
      line({ event: "items" }, { step: "sync" }),
      line({ event: "changed" }, { step: "check" }),
      { ...line({ step: "check", endState: "ok" }, { step: "check" }), limit: { times: 2, giveUp: "bad" } },
      line({ step: "check", endState: "bad" }, { end: "failed" }),
      line({ step: "sync", endState: "synced" }, { end: "done" }),
    ],
  };
  await backend.query("tasks:migrationOwner", { workflow });
  await backend.mutation("workflows:register", { graph });
  const owner = await backend.query("tasks:migrationOwner", { workflow });
  const enteredAt = backend.now() - DAY;
  const load = (sourceId: string, more: Readonly<Record<string, unknown>> = {}) =>
    backend.mutation("tasks:importTask", {
      workflow,
      sourceId,
      fields: { key: sourceId },
      startedBy: "arrive",
      at: { end: "done" },
      enteredAt,
      notes: [],
      owner,
      ...more,
    });
  await load("a");
  await backend.mutation("workflows:setPaused", { workflow, paused: true });
  await load("a", { createdAt: enteredAt - 5 });
  await load("a", { createdAt: enteredAt - 5 });
  await load("a", { createdAt: enteredAt - 6 });
  const loop = line({ step: "check", endState: "ok" }, { step: "check" }).id;
  const queue = line({ event: "arrive" }, { step: "check" }).id;
  await load("b", {
    key: "bee",
    sourceKeys: ["b1", "b2"],
    at: { line: queue },
    files: [file("f1")],
    travelled: [{ line: loop, times: 1 }],
    priorFailures: 2,
    notBefore: backend.now() + MINUTE,
  });
  await load("c", {
    at: { step: "check", from: queue },
    notes: [
      { at: 20, note: "second", step: "check" },
      { at: 10, note: "first", ordinal: 5, by: { workflow: "w", step: "s", task: "t" } },
      { at: 20, note: "third", ordinal: 0 },
    ],
  });
  await load("d", { startedBy: "items", at: { line: line({ event: "items" }, { step: "sync" }).id } });
  for (const refused of [
    { owner: { workflow, id: "x", version: "y", generation: 0 } },
    { sourceKeys: ["b1"] },
    { sourceKeys: ["a", "a"] },
    { startedBy: "changed" },
    { startedBy: "none" },
    { startedBy: "items", key: "other" },
    { startedBy: "items", key: "d", fields: { key: "d" } },
    { at: { end: "none" } },
    { at: { line: "none" } },
    { at: { step: "sync", from: queue } },
    { travelled: [{ line: loop, times: 3 }] },
    {
      travelled: [
        { line: loop, times: 1 },
        { line: loop, times: 1 },
      ],
    },
    { priorFailures: 3, at: { line: queue } },
    { priorFailures: -1, at: { line: queue } },
    { notes: [{ at: 1, note: "n", ordinal: -1 }] },
  ]) {
    await load("e", refused);
  }
  await backend.query("steps:activityRuntime", { workflow, asOf: backend.now() });
  await backend.mutation("workflows:setPaused", { workflow, paused: false });
  const resumed = await take(backend, workflow, "check");
  await backend.mutation("worker:fail", { run: at(resumed, "run"), error: "once" });
  backend.pass(2 * MINUTE);
  await backend.mutation("worker:fail", { run: at(await take(backend, workflow, "check"), "run"), error: "the third in a row" });
  await backend.query("steps:activityRuntime", { workflow, asOf: backend.now() });
  await backend.query("tasks:find", { workflow, limit: 10 });
};

const retention = async (backend: Recorded) => {
  const workflow = "kept";
  const graph = {
    ...CHECKING,
    name: workflow,
    events: [
      { id: "arrive", kind: "task" },
      { id: "tick", kind: "timer", everyMs: MINUTE, fields: { turn: true } },
    ],
    lines: [...CHECKING.lines, line({ event: "tick" }, { step: "check" })],
    retention: { days: 1, keepAtLeastRuns: 1 },
    budgets: { agents: 0, cpu: 5 },
  };
  await backend.mutation("workflows:register", { graph });
  for (const n of [1, 2, 3]) {
    await create(backend, workflow, { n });
    await complete(backend, workflow, await take(backend, workflow, "check"), "ok", n === 1 ? { note: "kept as a task note" } : {});
    await backend.due("events:timerTick");
    await backend.settle();
    await complete(backend, workflow, await take(backend, workflow, "check"), "bad", { note: "goes with its task" });
  }
  const waiting = await create(backend, workflow, { n: 4 });
  await backend.mutation("worker:fail", { run: at(await take(backend, workflow, "check"), "run"), error: "not ended" });
  await backend.action("retention:pruneNow", { workflow });
  await backend.action("retention:pruneNow", { workflow, now: backend.now() + 3 * DAY });
  await backend.action("retention:pruneNow", { workflow: "missing" });
  backend.pass(3 * DAY);
  await backend.action("retention:scheduledPass", { workflow });
  await readAll(backend, workflow, waiting);
  await backend.mutation("workflows:register", { graph: { ...graph, retention: {}, steps: graph.steps.map((step) => ({ ...step, retention: { days: 0 } })) } });
  await backend.action("retention:pruneNow", { workflow, now: backend.now() + DAY });
  await backend.mutation("workflows:remove", { workflow });
};

/** The activity page over a week: old and new runs, a queue whose line went, a run in progress and a flow without its admission time. */
const activity = async (backend: Recorded) => {
  const workflow = "watched";
  const graph = {
    ...CHECKING,
    name: workflow,
    title: "Watched",
    events: [
      { id: "arrive", kind: "task" },
      { id: "done", kind: "request" },
    ],
    lines: [...CHECKING.lines, line({ event: "done" }, { step: "check" })],
    budgets: { agents: 0, cpu: 9 },
  };
  await backend.mutation("workflows:register", { graph });
  const usage = [
    { provider: "p", model: "m", unit: "percent", subscription: "s", window: "5h", value: 2 },
    { provider: "p", model: "m", unit: "usd", value: 0.25 },
  ];
  for (const n of [1, 2, 3, 4]) {
    await create(backend, workflow, { n }, n % 2 === 0 ? { event: "done" } : {});
    const taken = await take(backend, workflow, "check");
    backend.pass(n * MINUTE);
    if (n === 3) {
      await backend.mutation("worker:fail", { run: at(taken, "run"), error: "once" });
      backend.pass(2 * MINUTE);
      await complete(backend, workflow, await take(backend, workflow, "check"), "bad", { measurements });
    } else await complete(backend, workflow, taken, "ok", { measurements: { ...measurements, usage } });
    backend.pass(2 * DAY);
  }
  await backend.query("steps:activityRuntime", { workflow, asOf: backend.now() });
  await create(backend, workflow, { n: 5 });
  await take(backend, workflow, "check");
  await backend.forgetAdmission();
  await create(backend, workflow, { n: 6 });
  const renamed = line({ event: "sent" }, { step: "check" });
  await backend.mutation("worker:take", { worker: "w", steps: [{ workflow, step: "check" }], leaseMs: MINUTE });
  await backend.mutation("workflows:register", {
    graph: { ...graph, events: [...graph.events, { id: "sent", kind: "request" }], lines: [...graph.lines, renamed] },
  });
  await backend.query("steps:activityRuntime", { workflow, asOf: backend.now() });
  await backend.query("steps:activityRuntime", { workflow, asOf: backend.now() - 3 * DAY });
  await backend.query("steps:activityRuntime", { workflow: "missing", asOf: 0 });
  await backend.query("steps:stepStats", { workflow, step: "check", since: 0 });
};

export const scenarios: Readonly<Record<string, (backend: Recorded) => Promise<void>>> = {
  registering,
  refusedGraphs,
  tasksAndPlaces,
  pausing,
  timers,
  lists,
  limits,
  retries,
  leases,
  subWorkflows,
  fanOut,
  lostHooks,
  fingerprints,
  models,
  draining,
  machines,
  importing,
  retention,
  activity,
};

/** The transcript file: each scenario's entries, in order. */
export const Transcript = Schema.Record(Schema.String, Schema.Array(Schema.Struct({ step: Schema.String, value: Schema.Unknown })));
