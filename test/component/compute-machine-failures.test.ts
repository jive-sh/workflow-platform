import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Option } from "effect";
import { CREATE_SETTLE_MS, HOURLY_MS } from "../../src/compute/machine-runs";
import { fixture } from "./machine-runs-fixture";
import { dueIn, field, has, started } from "./machine-runs-reading";
import { ACCOUNT, DEPLOYMENT, MINUTE, OTHER, OWN, pool, START } from "./machine-runs-setup";

/** Each failure the DigitalOcean connector handled before 8.0.0, handled by the launch row against a stand-in stateless connector. */

beforeEach(() => {
  process.env["CONVEX_CLOUD_URL"] = DEPLOYMENT;
  setSystemTime(new Date(START));
});
afterEach(() => {
  delete process.env["CONVEX_CLOUD_URL"];
  setSystemTime();
});

describe("each failure the DigitalOcean connector handled, now handled by the launch row", () => {
  test("a create whose answer was lost finds its machine by its label and carries on", async () => {
    const f = await fixture();
    f.stand.create = "lost after making";
    const launch = await started(f);
    expect({ state: launch.state, dispatched: has(launch, "dispatchedAt"), result: has(launch, "result") }).toEqual({
      state: "starting",
      dispatched: true,
      result: false,
    });
    await f.minute();
    expect((await f.row()).state).toBe("running");
    expect(f.calls.filter(({ operation }) => operation === "createMachine")).toHaveLength(1);
  });

  test("a create whose answer was lost and that made nothing settles only once an empty listing can be trusted", async () => {
    const f = await fixture();
    f.stand.create = "lost before making";
    const launch = await started(f);
    await f.minute();
    // An empty listing this soon may only mean the cloud hasn't listed the machine yet.
    expect({ state: (await f.row()).state, gone: has(await f.row(), "machineGoneAt") }).toEqual({ state: "starting", gone: false });
    f.moveTo(Option.getOrThrow(Option.fromUndefinedOr(launch.dispatchedAt)) + CREATE_SETTLE_MS);
    await f.minute();
    const ended = await f.row();
    expect({ state: ended.state, result: field(ended, "result"), gone: has(ended, "machineGoneAt") }).toEqual({
      state: "ended",
      result: "not started: create unanswered",
      gone: true,
    });
    expect(f.calls.filter(({ operation }) => operation === "createMachine")).toHaveLength(1);
  });

  test("a half-made machine that the connector refused is still destroyed", async () => {
    const f = await fixture();
    f.stand.create = "refused half made";
    const launch = await started(f);
    expect({ state: launch.state, result: field(launch, "result"), due: has(launch, "removalDueAt") }).toEqual({
      state: "ended",
      result: "not started: the droplet could not be made",
      due: true,
    });
    await f.minute();
    expect(f.cloud.has(launch.worker)).toBe(false);
    expect(has(await f.row(), "machineGoneAt")).toBe(true);
  });

  test("a report that never comes ends the launch at its deadline and removes its machine; the report is refused after", async () => {
    const f = await fixture();
    const launch = await started(f);
    await f.minute();
    f.moveTo(launch.deadline);
    await f.minute();
    const ended = await f.row();
    expect({ state: ended.state, result: field(ended, "result"), gone: has(ended, "machineGoneAt"), secret: has(ended, "reportSecretHash") }).toEqual({
      state: "ended",
      result: "past its deadline",
      gone: true,
      secret: false,
    });
    expect(await f.report({ worker: launch.worker, secret: Option.none(), exitCode: 0, timedOut: true, output: "" })).toBe(403);
  });

  test("a removal that leaves something is tried again, longer each time, shown to members, and never given up", async () => {
    const f = await fixture();
    const launch = await started(f);
    await f.minute();
    await f.work(launch.worker);
    f.stand.destroyLeaves = 2;
    expect(await f.report({ worker: launch.worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "" })).toBe(204);
    const first = await f.row();
    const firstRemoval = { state: first.state, attempts: field(first, "removalAttempts"), due: dueIn(first, f.now()) };
    expect(firstRemoval).toEqual({ state: "ended", attempts: 1, due: MINUTE });
    const shown = `succeeded (exit 0); the machine may still be running: through ${OWN}: a firewall is still attached`;
    expect(Option.map(await f.failure(), ({ reason }) => reason)).toEqual(Option.some(shown));
    const stuck = f.counting();
    await f.minute();
    // A removal due reads its launch and nothing else: no claim of the workflow.
    expect(stuck()).toEqual({ reads: 4, writes: 2 });
    const second = await f.row();
    expect({ attempts: field(second, "removalAttempts"), due: dueIn(second, f.now()) }).toEqual({ attempts: 2, due: 2 * MINUTE });
    await f.minute();
    expect(field(await f.row(), "removalAttempts")).toBe(2);
    await f.minute();
    const gone = await f.row();
    expect({ gone: has(gone, "machineGoneAt"), attempts: has(gone, "removalAttempts"), failure: has(gone, "removalFailure") }).toEqual({
      gone: true,
      attempts: false,
      failure: false,
    });
    expect(f.cloud.has(launch.worker)).toBe(false);
  });

  test("a machine whose connection was disconnected is removed through another connection to the same account", async () => {
    const f = await fixture();
    const launch = await started(f);
    await f.minute();
    f.stand.failing.add(OWN);
    f.moveTo(launch.deadline);
    await f.minute();
    const pending = await f.row();
    expect({ state: pending.state, failure: field(pending, "removalFailure"), gone: has(pending, "machineGoneAt") }).toEqual({
      state: "ended",
      failure: `through ${OWN}: the call failed`,
      gone: false,
    });
    f.stand.others = [OTHER, OWN];
    await f.minute();
    expect(has(await f.row(), "machineGoneAt")).toBe(true);
    const destroys = f.calls.filter(({ operation, worker }) => operation === "destroyMachine" && worker === launch.worker);
    expect(destroys.map(({ connection }) => connection)).toEqual([OWN, OWN, OTHER]);
    // Both removals asked for the connections to the machine's account that reach its pool.
    expect(f.accountsAsked.map(({ account, pool: asked }) => `${account} in ${asked}`)).toEqual([`${ACCOUNT} in ${pool}`, `${ACCOUNT} in ${pool}`]);
  });

  test("a second report is refused, and its file deleted", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    await f.work(worker);
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "first" })).toBe(204);
    expect(await f.report({ worker, secret: Option.none(), exitCode: 1, timedOut: false, output: "second" })).toBe(403);
    expect({ result: field(await f.row(), "result"), files: await f.files() }).toEqual({ result: "succeeded", files: 1 });
  });

  test("a forged report is refused: a wrong secret, an unknown machine, a timeout its machine wasn't given, and one too big", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    expect(await f.report({ worker, secret: Option.some("0".repeat(64)), exitCode: 0, timedOut: false, output: "" })).toBe(403);
    expect(await f.report({ worker: `${pool}/reports-unknown`, secret: Option.some("0".repeat(64)), exitCode: 0, timedOut: false, output: "" })).toBe(403);
    const { _id } = await f.row();
    await f.t.run((ctx) => ctx.db.patch(_id, { timed: false }));
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: true, output: "" })).toBe(403);
    const oversized = await f.t.fetch("/connectors/compute/digitalocean/worker-report", { method: "POST", body: "x".repeat(128 * 1024 + 1) });
    expect(oversized.status).toBe(413);
    // Nothing was stored at any moment for a report nobody would take, not only nothing left.
    expect({ result: has(await f.row(), "result"), files: await f.files(), calls: f.fileCalls }).toEqual({
      result: false,
      files: 0,
      calls: { stored: 0, deleted: 0 },
    });
    // The real report is still taken afterwards.
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "" })).toBe(204);
  });

  test("a report whose mutation fails leaves no file, and the machine can report again", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    f.stand.failReport = true;
    const reporting = f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "done" });
    // The route fails with the mutation: a 500, whether convex-test answers one or throws.
    const failed = await reporting.catch(() => 500);
    expect(failed).toBe(500);
    expect({ files: await f.files(), calls: f.fileCalls, result: has(await f.row(), "result") }).toEqual({
      files: 0,
      calls: { stored: 1, deleted: 1 },
      result: false,
    });
    f.stand.failReport = false;
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "done" })).toBe(204);
  });

  test("a create whose answer was lost learns its account from a later read, so another connection removes it once its own is gone", async () => {
    const f = await fixture();
    f.stand.create = "lost after making";
    const launch = await started(f);
    expect(has(launch, "account")).toBe(false);
    await f.minute();
    expect(field(await f.row(), "account")).toBe(ACCOUNT);
    f.stand.failing.add(OWN);
    f.stand.others = [OTHER];
    f.moveTo(launch.deadline);
    await f.minute();
    expect(has(await f.row(), "machineGoneAt")).toBe(true);
    const destroys = f.calls.filter(({ operation, worker }) => operation === "destroyMachine" && worker === launch.worker);
    expect(destroys.map(({ connection }) => connection)).toEqual([OWN, OTHER]);
    expect(f.accountsAsked.map(({ account, pool: asked }) => `${account} in ${asked}`)).toEqual([`${ACCOUNT} in ${pool}`]);
  });

  test("a deadline that passed while the server was down is enforced by the first wake after it", async () => {
    const f = await fixture();
    const launch = await started(f);
    await f.minute();
    // No wake ran for an hour past the deadline.
    f.moveTo(launch.deadline + 60 * MINUTE);
    await f.minute();
    const ended = await f.row();
    expect({ result: field(ended, "result"), gone: has(ended, "machineGoneAt") }).toEqual({ result: "past its deadline", gone: true });
    expect(f.cloud.has(launch.worker)).toBe(false);
  });

  test("a machine listed after it was confirmed gone is removed again within the hour, and one with no launch is left alone", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    await f.work(worker);
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "" })).toBe(204);
    // A droplet whose create answered late, and one another launcher made in this pool.
    f.cloud.set(worker, { state: "running", resources: 1, createdAt: f.now(), deployment: DEPLOYMENT });
    f.cloud.set(`${pool}/someone-else`, { state: "running", resources: 1, createdAt: f.now(), deployment: DEPLOYMENT });
    f.moveTo(Math.ceil(f.now() / HOURLY_MS) * HOURLY_MS - MINUTE);
    await f.minute();
    await f.minute();
    expect([...f.cloud.keys()]).toEqual([`${pool}/someone-else`]);
    expect(has(await f.row(), "machineGoneAt")).toBe(true);
    expect(f.calls.filter(({ operation, worker: asked }) => operation === "destroyMachine" && asked !== worker)).toEqual([]);
  });

  test("a launch the bound contract started before 8.0.0 is still read and removed through the bound operations", async () => {
    const f = await fixture();
    await f.legacy();
    await f.minute();
    const ended = await f.row();
    expect({ state: ended.state, result: field(ended, "result") }).toEqual({ state: "ended", result: "succeeded" });
    expect(f.calls.map(({ operation }) => operation)).toEqual(["getBound", "removeBound"]);
  });
});
