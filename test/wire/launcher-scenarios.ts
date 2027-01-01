import { Option, Record, Struct } from "effect";
import { boundMachines } from "../../src/compute/bindings";
import type { Launch } from "../../src/compute/tables";
import { type Entry, MINUTE, SECOND } from "./backend";
import { FIXTURE, type FixtureOptions, found, inOwnContext, type Launching, launching, outsideEveryScenario, POOL } from "./launcher-fixture";
import { jsonNull } from "../nulls";

/**
 * A machine's life as the launcher records it, from the turn that reserves it to the receipt it leaves, and each point where
 * the launcher must not start, read or delete one. launcher-transcript.json holds what version 4.3.0 stored and asked.
 */

/** The newest machine's worker id, and its device as its token names it. */
const newest = async (org: Launching) => {
  const rows = await org.rows();
  return Option.match(Option.fromUndefinedOr(rows.at(-1)), { onNone: () => `${POOL}/none`, onSome: ({ worker }) => worker });
};
const startOne = async (org: Launching, event = "arrive") => {
  await org.enqueue(event);
  await org.launch();
  return await newest(org);
};
const refresh = (org: Launching, worker: string) => org.worker({ worker, operation: "refresh" });

/** A machine starts, takes its task, reports, ends and is deleted, and what it said can be read until ten minutes after. */
const aMachine = async (org: Launching) => {
  await org.activate();
  await org.activate();
  const worker = await startOne(org);
  await org.launched({});
  await org.launched({ worker });
  await org.launched({ active: true });
  await org.launched({ worker: `${POOL}/none` });
  await org.launch();
  await org.worker({ worker });
  await org.worker({ worker, operation: "start" });
  const taken = await org.take(`compute:${worker}`, "render");
  await org.take(`compute:${worker}`, "publish");
  await org.take(`compute:${POOL}/none`, "render");
  await org.take(worker, "render");
  await org.take("compute:elsewhere/one", "render");
  await org.take(`compute:${worker}`, "render", "other");
  await org.complete(taken);
  org.control.answers = { ...org.control.answers, getBound: found("succeeded", 0) };
  await refresh(org, worker);
  await org.take(`compute:${worker}`, "render");
  await refresh(org, worker);
  await org.worker({ worker });
  org.pass(20 * MINUTE - SECOND);
  await org.worker({ worker });
  org.pass(2 * SECOND);
  await org.worker({ worker });
  await org.launch();
};

/** Every step that has a machine starts one, up to its budget and its most, and a turn goes on where the last one stopped. */
const everyStep = async (org: Launching) => {
  for (const event of ["arrive", "arrive", "arrive", "send", "ask", "ask", "other"]) await org.enqueue(event);
  await org.launch();
  await org.launch();
  await org.claim({ after: `${POOL}/reports-00000002`, refreshOnly: true });
  await org.claim({ after: `${POOL}/reports-00000002` });
  await org.claim({ startsAfter: 100 });
  await org.claim({ startsAfter: 0 });
  await org.claim({ workflow: "missing" });
  await org.launch({ resume: { workflow: "reports", refreshOnly: true } });
  await org.pause(true);
  await org.launch();
};

/** A workflow the organization installed and hasn't registered yet starts nothing, and no machine takes its tasks. */
const notRegistered = async (org: Launching) => {
  await org.launch();
  await org.leave({ receipt, assignment, step: "render" });
  await org.take(`compute:${POOL}/left`, "render");
  await org.launch();
};

/** What the organization says of models, spending and bindings decides which machines may start. */
const whatMayStart = async (org: Launching) => {
  const { control } = org;
  const bindings = control.bindings;
  for (const event of ["arrive", "send", "ask"]) await org.enqueue(event);
  const without = (name: string, reason = "nobody bound it") => ({ ...bindings, [name]: { name, status: "unbound" as const, reason } });
  const changed = (name: string, more: object) =>
    Record.map(bindings, (one, key) => (key === name && one.status === "bound" ? { ...one, binding: { ...one.binding, ...more } } : one));
  const withoutImmutableId = () =>
    Record.map(bindings, (one, key) => (key === "data" && one.status === "bound" ? { ...one, binding: Struct.omit(one.binding, ["immutableId"]) } : one));
  const cases: Readonly<Record<string, () => void>> = {
    "the workflow isn't installed any more": () => (control.bindings = {}),
    "the machines aren't bound": () => (control.bindings = without("machines")),
    "one model isn't bound": () => (control.bindings = without("writer")),
    "the machines are another connector's": () => (control.bindings = changed("machines", { connection: "other:main" })),
    "the other machines are another connector's": () => (control.bindings = changed("spare", { connection: "other:main" })),
    "the machines are of any connection": () => (control.bindings = changed("machines", { connection: "compute:" })),
    "the machines are of another pool": () => (control.bindings = changed("machines", { instance: "another" })),
    "the machines are every pool": () => (control.bindings = changed("spare", { instance: "*" })),
    "the files are another connection's": () => (control.bindings = changed("data", { connection: "compute:second" })),
    "the files are another pool's": () => (control.bindings = changed("data", { instance: "another/data" })),
    "the files are a whole pool's": () => (control.bindings = changed("data", { instance: `${POOL}/` })),
    "the files are of another type": () => (control.bindings = changed("data", { type: "worker" })),
    "the files have no immutable ID": () => (control.bindings = withoutImmutableId()),
    "the files have an empty immutable ID": () => (control.bindings = changed("data", { immutableId: "" })),
    "the organization permits none": () => (control.permitted = false),
    "no model is free, and the limit is reached": () => {
      control.models = [];
      control.holdsAgents = true;
    },
    "no model is free": () => (control.models = []),
    "the second model is free": () => (control.models = ["second"]),
  };
  for (const [what, change] of Object.entries(cases)) {
    Object.assign(control, { bindings, permitted: true, holdsAgents: false, models: ["writer", "second"] });
    change();
    await org.note(what, async () => what);
    await org.launch();
  }
};

/** Between its reservation and its creation a machine is checked again, and is created at most once. */
const beforeCreation = async (org: Launching) => {
  const { control } = org;
  control.siteUrl = Option.none();
  const nameless = await startOne(org);
  await org.worker({ worker: nameless, operation: "start" });
  await org.claim({ beforeCreate: nameless, workflow: "other" });
  control.siteUrl = Option.some("https://organization-site.example");
  await org.claim({ beforeCreate: `${POOL}/none` });
  const bindings = control.bindings;
  // Another share now behind the files' name: the reservation's machine would mount another, so it isn't created.
  const rebound = () =>
    Record.map(bindings, (one, key) => (key === "data" && one.status === "bound" ? { ...one, binding: { ...one.binding, immutableId: "share-other" } } : one));
  control.bindings = rebound();
  await org.claim({ beforeCreate: nameless });
  control.bindings = bindings;
  control.whileResolvingSession = () => (control.permitted = false);
  await org.worker({ worker: nameless, operation: "start" });
  Object.assign(control, { permitted: true, whileResolvingSession: () => {} });
  control.answers = { ...control.answers, createBound: { status: "refused", reason: "no room" } };
  await startOne(org, "send");
  control.answers = { ...control.answers, createBound: { status: "failed" } };
  await startOne(org, "send");
  control.answers = { ...control.answers, createBound: { status: "inProgress" } };
  const slow = await startOne(org, "send");
  await org.claim({ beforeCreate: slow });
  control.answers = { ...control.answers, createBound: { status: "ready", resource: { id: `${POOL}/sibling` } } };
  await org.enqueue("ask");
  await org.launch();
  control.answers = { ...control.answers, createBound: new Error("the line dropped") };
  await org.enqueue("arrive");
  await org.launch();
  await refresh(org, await newest(org));
};

/** What the connector says of a running machine, and what the launcher then keeps, deletes or leaves to the connector. */
const whileRunning = async (org: Launching) => {
  const { control } = org;
  const running = control.answers;
  const cases: Readonly<Record<string, object>> = {
    "it is still starting": { getBound: { status: "inProgress" } },
    "it is another worker's": { getBound: { status: "found", resource: { state: "running", id: `${POOL}/sibling` } } },
    "it can't be read": { getBound: new Error("no answer") },
    "it failed, and isn't deleted": { getBound: found("failed", 3), removeBound: { status: "inProgress" } },
    "it timed out, and is gone": { getBound: found("timedOut"), removeBound: { status: "missing" } },
  };
  const worker = await startOne(org);
  for (const [what, answers] of Object.entries(cases)) {
    control.answers = { ...running, ...answers };
    await org.note(what, async () => what);
    await refresh(org, worker);
    await org.worker({ worker });
  }
  control.answers = { ...running, getBound: { status: "missing" } };
  await refresh(org, await startOne(org));
  control.answers = { ...running, getBound: { status: "refused", reason: "not permitted" } };
  const refused = await startOne(org);
  await refresh(org, refused);
  await refresh(org, refused);
  await org.launch();
  org.pass(10 * MINUTE + SECOND);
  await org.launch();
  control.answers = { ...running, removeBound: { status: "refused", reason: "not permitted" } };
  const kept = await startOne(org, "send");
  await org.launch();
  org.pass(10 * MINUTE + SECOND);
  await org.launch();
  await refresh(org, kept);
  control.answers = { ...running, getBound: new Error("no answer") };
  const late = await startOne(org, "ask");
  await org.launch();
  org.pass(10 * MINUTE + SECOND);
  await refresh(org, late);
};

/** A binding taken back while a machine runs: its own row still names where it runs, and it is still read and removed there. */
const takenBack = async (org: Launching) => {
  const { control } = org;
  const bindings = control.bindings;
  const changes: Readonly<Record<string, () => void>> = {
    "no permission": () => (control.permitted = false),
    "another connection": () =>
      (control.bindings = Record.map(bindings, (one) =>
        one.name === "machines" && one.status === "bound" ? { ...one, binding: { ...one.binding, connection: "compute:second" } } : one,
      )),
    "nothing bound": () => (control.bindings = { machines: { name: "machines", status: "unbound", reason: "taken back" } }),
  };
  for (const [what, change] of Object.entries(changes)) {
    Object.assign(control, { bindings, permitted: true });
    const worker = await startOne(org);
    await org.launch();
    change();
    await org.note(what, async () => what);
    await org.take(`compute:${worker}`, "render");
    await org.worker({ worker });
    await refresh(org, worker);
    await org.launch();
    org.pass(11 * MINUTE);
    await org.launch();
  }
};

const assignment = {
  mount: "compute",
  module: "reports/workflows",
  identity: "another",
  machine: { image: "i", command: ["c"], cpus: 1, memoryGib: 1, timeoutSeconds: 60, network: { kind: "none" }, filesystems: [] },
};
const receipt = { organization: "org", pool: POOL, getBound: "function://;compute:other", removeBound: "function://;compute:other" };
/** The receipt 6.13.1 wrote: the connector functions 7.0.0 still reads and removes a machine through. */
const sixThirteen = { organization: "org", pool: POOL, getBound: "function://compute;workers:getBound", removeBound: "function://compute;workers:removeBound" };
const receiptOf = (row: Launch, more: object) => ({
  receipt: Option.match(Option.fromUndefinedOr(row.receipt), { onNone: () => ({}), onSome: (one) => ({ ...one, ...more }) }),
});
const assignmentOf = (row: Launch, more: object) => ({
  assignment: Option.match(Option.fromUndefinedOr(row.assignment), { onNone: () => ({}), onSome: (one) => ({ ...one, ...more }) }),
});
/** A running machine that is off in one point. */
const oneThingOff: Readonly<Record<string, (row: Launch, now: number) => object>> = {
  nothing: () => ({}),
  "it is over": () => ({ state: "ended" }),
  "it said how it ended": () => ({ result: "succeeded" }),
  "it drains": () => ({ draining: true }),
  "its time is up": (_row, now) => ({ deadline: now }),
  "it isn't created yet": () => ({ awaitingCreate: true }),
  "its cleanup isn't confirmed": () => ({ cleanupUnconfirmed: true }),
  "it is another workflow's": () => ({ workflow: "other" }),
  "it is another step's": () => ({ step: "publish" }),
  "it is on another resource": () => ({ resource: "spare" }),
  "it is on another connection": () => ({ connection: "second" }),
  "it is another holder's": () => ({ holder: "somebody else" }),
  "it is in another pool": (row) => receiptOf(row, { pool: "another" }),
  "it is another organization's": (row) => receiptOf(row, { organization: "other" }),
  "another function reads it": (row) => receiptOf(row, { getBound: "function://;compute:other" }),
  "another function deletes it": (row) => receiptOf(row, { removeBound: "function://;compute:other" }),
  "it is mounted elsewhere": (row) => assignmentOf(row, { mount: "other" }),
  "it runs another module": (row) => assignmentOf(row, { module: "other/workflows" }),
  "it has another fingerprint": (row) => assignmentOf(row, { identity: "another" }),
  "it has files outside the pool": (row) =>
    assignmentOf(row, {
      machine: Option.match(Option.fromUndefinedOr(row.assignment), {
        onNone: () => ({}),
        onSome: ({ machine }) => ({ ...machine, filesystems: [{ filesystem: "another/data", path: "/data" }] }),
      }),
    }),
};
/** What a running machine may do, and what may be done to it, while it is off in one point. */
const offWhileRunning = (change: (row: Launch, now: number) => object) => async (org: Launching) => {
  const worker = await startOne(org);
  await org.launch();
  await org.enqueue("arrive");
  await org.change(worker, (row) => change(row, org.now()));
  const rows = await org.rows();
  for (const { _id: launch } of rows) {
    for (const operation of ["getBound", "removeBound"]) await org.claim({ beforeWorkerAction: { launch, operation } });
    await org.claim({ workflow: "other", beforeWorkerAction: { launch, operation: "getBound" } });
  }
  await org.take(`compute:${worker}`, "render");
  await org.take(`managed:${worker}`, "render");
  await org.launch();
};
/** The same machine before it is created. */
const offBeforeCreation = (change: (row: Launch, now: number) => object) => async (org: Launching) => {
  await org.enqueue("arrive");
  await org.reserve();
  const worker = await newest(org);
  await org.change(worker, (row) => change(row, org.now()));
  await org.claim({ beforeCreate: worker });
  await org.worker({ worker, operation: "start" });
  await org.settle();
};

/** Rows other versions and installations left. None of them may start, read or delete a machine that isn't theirs. */
const leftRows: Readonly<Record<string, object>> = {
  "a row without a receipt": { worker: `${POOL}/a` },
  "a row without a workflow": { worker: `${POOL}/b`, workflow: jsonNull, resource: jsonNull, receipt },
  "a row without a step": { worker: `${POOL}/c`, receipt, assignment },
  "a row of another machine": { worker: `${POOL}/d`, receipt, assignment, step: "render" },
  "a row of another organization": { worker: `${POOL}/e`, receipt: { ...receipt, organization: "other" }, assignment, step: "render" },
  "a row of another connector": { worker: `${POOL}/f`, receipt, assignment: { ...assignment, mount: "other" }, step: "render" },
  "a row of another pool": { worker: "another/g", receipt: { ...receipt, pool: "another" }, assignment, step: "render" },
  "a row whose name isn't its pool's": { worker: `${POOL}/h`, receipt: { ...receipt, pool: "another" }, assignment, step: "render" },
  "a row before its creation": { worker: `${POOL}/i`, receipt, assignment, step: "render", awaitingCreate: true, state: "starting" },
  "a row that is over": { worker: `${POOL}/j`, receipt, assignment, step: "render", state: "ended", endedAt: 5, result: "succeeded", exitCode: 0 },
  "a row that never started": { worker: `${POOL}/k`, receipt, assignment, step: "render", state: "ended", endedAt: 5, result: "not started: no room" },
  "a row being cleaned up": { worker: `${POOL}/l`, receipt, assignment, step: "render", draining: true, cleanupUnconfirmed: true },
  "a row without a receipt, of a workflow that went": { worker: `${POOL}/n`, workflow: "long gone" },
  "a row of a workflow that went": { worker: `${POOL}/m`, workflow: "gone", receipt, assignment, step: "render" },
  "a row of a person's machine": { worker: `${POOL}/o`, holder: "account:alice", receipt: sixThirteen, assignment, step: "render" },
  "a row of another workflow's owner": { worker: `${POOL}/p`, holder: "workflow:other", receipt: sixThirteen, assignment, step: "render" },
  "a machine 6.13.1 started": { worker: `${POOL}/q`, receipt: sixThirteen, assignment: { ...assignment, platformVersion: "6.13.1" }, step: "render" },
  "a machine 6.13.1 started for a workflow that went": {
    worker: `${POOL}/r`,
    workflow: "went",
    holder: "workflow:went",
    receipt: sixThirteen,
    assignment,
    step: "render",
  },
};
const oldRows = async (org: Launching) => {
  for (const [what, row] of Object.entries(leftRows)) {
    await org.note(what, async () => what);
    await org.leave(row);
    const worker = await newest(org);
    await org.take(`compute:${worker}`, "render");
    await org.worker({ worker });
    await org.worker({ worker, operation: "start" });
    await refresh(org, worker);
  }
  await org.launched({});
  await org.enqueue("arrive");
  await org.launch();
  org.pass(11 * MINUTE);
  await org.launch();
};

/** Each way a row can be settled. */
const settling = async (org: Launching) => {
  const row = { receipt, assignment, step: "render" };
  const cases: Readonly<Record<string, readonly [object, object]>> = {
    "a start is seen": [{ state: "starting" }, { ended: false }],
    "a running one is seen": [{}, { ended: false }],
    "a result is kept": [{}, { ended: false, result: "failed", exitCode: 1 }],
    "a result without a code is kept": [{}, { ended: false, result: "failed" }],
    "a first result stays": [
      { result: "failed", exitCode: 2 },
      { ended: true, result: "removed", exitCode: jsonNull },
    ],
    "it ends before its creation": [
      { awaitingCreate: true, state: "starting" },
      { ended: true, result: "not started: no room", exitCode: jsonNull, pendingOnly: true },
    ],
    "one that was created isn't pending": [{}, { ended: true, result: "not started: no room", pendingOnly: true }],
    "one that ended stays": [{ state: "ended" }, { ended: true, result: "removed" }],
    "one without a receipt stays": [
      { receipt: { ...receipt, pool: "another" }, worker: "another/x" },
      { ended: true, result: "removed" },
    ],
    "its cleanup isn't confirmed": [{}, { ended: false, cleanupUnconfirmed: true }],
    "its cleanup isn't confirmed at its deadline": [{ deadline: org.now() }, { ended: false, cleanupUnconfirmed: true }],
    "a result stays while its cleanup isn't confirmed": [
      { deadline: org.now(), result: "failed", exitCode: 2 },
      { ended: true, result: "removed", cleanupUnconfirmed: true },
    ],
    "a cleanup that wasn't confirmed ends at its deadline": [{ deadline: org.now(), cleanupUnconfirmed: true, draining: true }, { ended: false }],
  };
  for (const [index, [what, [left, args]]] of Object.entries(cases).entries()) {
    await org.note(what, async () => what);
    await org.leave({ ...row, worker: `${POOL}/${index}`, ...left });
    await org.settleRow({ worker: await newest(org), ...args });
  }
};

/** The recurring wake: one chain per module, whose stale wakes stop. */
const waking = async (org: Launching) => {
  await org.activate();
  await org.wake("another");
  await org.wake("00000001-0000-4000-8000-000000000000");
  await org.settle();
  await org.wake("00000001-0000-4000-8000-000000000000");
  org.pass(MINUTE);
  await org.activate();
};

/** Which of a workflow's steps may have a machine now, and the fingerprint of what each would run. */
const fingerprints = async (org: Launching) => {
  const { definition } = org;
  const registered = { graph: definition.graph, package: { name: "reports", version: "1.0.0" } };
  const requirements = Object.values(org.control.bindings);
  /** The same workflow with some resources and steps otherwise, registered as it is. */
  const withGraph = (resources: object, changes: Readonly<Record<string, object>>) => {
    const graph = {
      ...definition.graph,
      resources: { ...Option.getOrElse(Option.fromUndefinedOr(definition.graph.resources), () => ({})), ...resources },
      steps: definition.graph.steps.map((step) => ({ ...step, ...Option.getOrElse(Record.get(changes, step.id), () => ({})) })),
    };
    return { definition: { ...definition, graph }, maybeRegistered: Option.some({ ...registered, graph }) };
  };
  const pool = { provider: "compute", type: "worker" };
  const machine = { image: "i", command: ["c"], cpus: 1, memoryGib: 1, timeoutSeconds: 60, network: { kind: "none" as const }, filesystems: [] };
  const inputs: Readonly<Record<string, object>> = {
    "machines nobody may run": withGraph({ machines: pool, spare: pool }, {}),
    "files nobody may mount": withGraph({ data: { provider: "compute", type: "filesystem" } }, {}),
    "files the step doesn't list": withGraph({}, { render: { access: { services: [], resources: ["machines"] } } }),
    "a limit on the first step only": withGraph(
      {},
      { publish: { machine: { ...machine, module: "m", most: 3 } }, write: { machine: { ...machine, module: "m" } } },
    ),
    everything: {},
    "agents held back": { holdAgents: true },
    "no pool of its own": { maybeScopedPool: Option.none() },
    "no model": { maybeModelAvailable: Option.some(async () => false), maybeModelChoiceAvailable: Option.some(async () => false) },
    "nobody to ask for a choice": { maybeModelChoiceAvailable: Option.none() },
    "another version registered": { maybeRegistered: Option.some({ ...registered, graph: { ...definition.graph, name: "other" } }) },
    "none registered": { maybeRegistered: Option.none() },
    "no package": { maybeRegistered: Option.some(Struct.omit(registered, ["package"])) },
    "a package with a repository": { maybeRegistered: Option.some({ ...registered, package: { ...registered.package, repository: "https://example.org" } }) },
    "a pinned filesystem": {
      requirements: requirements.map((one) =>
        one.name === "data" && one.status === "bound" ? { ...one, binding: { ...one.binding, immutableId: "share-1" } } : one,
      ),
    },
  };
  for (const [what, more] of Object.entries(inputs)) {
    await org.note(`machines with ${what}`, async () => {
      const given = {
        definition,
        maybeRegistered: Option.some(registered),
        requirements,
        mount: "compute",
        holdAgents: false,
        maybeScopedPool: Option.some(POOL),
        maybeModelAvailable: Option.some(async () => true),
        maybeModelChoiceAvailable: Option.some(async () => true),
        ...more,
      };
      const { available, byStep } = await boundMachines(given);
      return { available, byStep: Object.fromEntries(byStep) };
    });
  }
};

/** Plays a scenario once for each point a machine can be off in, in an organization of its own. */
const playEach = async (scenario: (change: (row: Launch, now: number) => object) => (org: Launching) => Promise<void>): Promise<ReadonlyArray<Entry>> => {
  const entries: Array<Entry> = [];
  for (const [what, change] of Object.entries(oneThingOff)) entries.push({ step: what, value: what }, ...(await play(scenario(change))));
  return entries;
};
/**
 * Plays a scenario in a context of its own, and `besides` once its fixture is up, as a call of no scenario: a job another
 * test left behind. None of what `besides` asks for moves a name the transcript records.
 */
const playBeside = (scenario: (org: Launching) => Promise<void>, options: FixtureOptions, besides: () => void): Promise<ReadonlyArray<Entry>> =>
  inOwnContext(async (own) => {
    const org = await launching(options, own);
    outsideEveryScenario(besides);
    await scenario(org);
    return org.entries;
  });
const play = (scenario: (org: Launching) => Promise<void>, options: FixtureOptions = FIXTURE): Promise<ReadonlyArray<Entry>> =>
  playBeside(scenario, options, () => {});

/** `aMachine`, with `besides` started as a job another test left behind would run (`playBeside`). */
export const aMachineBeside = (besides: () => void): Promise<ReadonlyArray<Entry>> => playBeside(aMachine, FIXTURE, besides);
export const launcherScenarios: Readonly<Record<string, () => Promise<ReadonlyArray<Entry>>>> = {
  aMachine: () => play(aMachine),
  everyStep: () => play(everyStep),
  whatMayStart: () => play(whatMayStart),
  whatMayStartWithoutGroups: () => play(whatMayStart, { ...FIXTURE, groups: "legacy" }),
  whatMayStartWithoutChoices: () => play(whatMayStart, { ...FIXTURE, answersChoices: false }),
  whatMayStartWithoutPool: () => play(whatMayStart, { ...FIXTURE, scope: Option.none() }),
  aWorkflowNobodyRegistered: () => play(notRegistered, { ...FIXTURE, registered: false }),
  beforeCreation: () => play(beforeCreation),
  whileRunning: () => play(whileRunning),
  takenBack: () => play(takenBack),
  offWhileRunning: () => playEach(offWhileRunning),
  offBeforeCreation: () => playEach(offBeforeCreation),
  oldRows: () => play(oldRows),
  oldRowsWithoutPool: () => play(oldRows, { ...FIXTURE, scope: Option.none() }),
  settling: () => play(settling),
  waking: () => play(waking),
  fingerprints: () => play(fingerprints),
  fingerprintsWithoutGroups: () => play(fingerprints, { ...FIXTURE, groups: "legacy" }),
};
