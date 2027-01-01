import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Option } from "effect";
import { MACHINE_OUTPUT_KEPT_MS } from "../../src/compute/machine-runs";
import { fixture } from "./machine-runs-fixture";
import { field, has, started } from "./machine-runs-reading";
import { ACCOUNT, DEPLOYMENT, OWN, START } from "./machine-runs-setup";

/** A machine's life on the stateless machine contract, and the launch rows each phase of it reads and writes. */

beforeEach(() => {
  process.env["CONVEX_CLOUD_URL"] = DEPLOYMENT;
  setSystemTime(new Date(START));
});
afterEach(() => {
  delete process.env["CONVEX_CLOUD_URL"];
  setSystemTime();
});

describe("a machine's life on the machine contract", () => {
  test("is created with a report secret only its machine holds, read, reported, removed and ended, in 14 launch reads and 7 writes", async () => {
    const f = await fixture();
    const claimed = f.counting();
    const launch = await started(f);
    // The claim reads no launch and inserts one; the start reads it four times, and writes the dispatch and the account.
    expect(claimed()).toEqual({ reads: 4, writes: 3 });
    expect(field(launch, "account")).toBe(ACCOUNT);
    const { worker } = launch;
    expect(f.calls).toEqual([{ operation: "createMachine", worker, connection: OWN }]);
    const given = Option.getOrThrow(Option.fromUndefinedOr(f.given.get(worker)));
    expect(given.url).toBe("https://fixture.convex.site/connectors/compute/digitalocean/worker-report");
    // Only the hash is kept, written with the dispatch; the create came with no timeout removed, as the machine is timed.
    expect(field(launch, "reportSecretHash")).not.toBe(given.secret);
    const dispatch = { dispatched: has(launch, "dispatchedAt"), timed: field(launch, "timed"), state: launch.state };
    expect(dispatch).toEqual({ dispatched: true, timed: true, state: "starting" });

    const refreshed = f.counting();
    await f.minute();
    expect(refreshed()).toEqual({ reads: 5, writes: 2 });
    expect((await f.row()).state).toBe("running");

    await f.work(worker);
    const reported = f.counting();
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "done\n" })).toBe(204);
    // The check before anything is stored, the report and the removal it starts at once: no wake waits between them.
    expect(reported()).toEqual({ reads: 5, writes: 2 });
    const ended = await f.row();
    expect({ state: ended.state, result: field(ended, "result"), exitCode: field(ended, "exitCode"), gone: has(ended, "machineGoneAt") }).toEqual({
      state: "ended",
      result: "succeeded",
      exitCode: 0,
      gone: true,
    });
    expect({ secret: has(ended, "reportSecretHash"), due: has(ended, "removalDueAt"), file: has(ended, "outputFile") }).toEqual({
      secret: false,
      due: false,
      file: true,
    });
    // Kept from when the report was taken, to the second: the launcher's clock moves on while it runs.
    expect(Math.floor((Number(field(ended, "outputExpiresAt")) - f.now()) / 1000) * 1000).toBe(MACHINE_OUTPUT_KEPT_MS);
    expect(f.cloud.size).toBe(0);
    expect(f.calls.map(({ operation }) => operation)).toEqual(["createMachine", "getMachine", "destroyMachine"]);
  });

  test("an idle minute reads and writes no launch once the machine is gone", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    await f.work(worker);
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "" })).toBe(204);
    const idle = f.counting();
    for (let minutes = 0; minutes < 5; minutes++) await f.minute();
    expect(idle()).toEqual({ reads: 0, writes: 0 });
  });

  test("an expired output file is deleted by the next wake, not only on the hour", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    await f.work(worker);
    expect(await f.report({ worker, secret: Option.none(), exitCode: 0, timedOut: false, output: "done" })).toBe(204);
    expect(await f.files()).toBe(1);
    // Seven days on, at ten past the hour.
    f.moveTo(f.now() + MACHINE_OUTPUT_KEPT_MS);
    await f.minute();
    expect({ files: await f.files(), kept: has(await f.row(), "outputFile") }).toEqual({ files: 0, kept: false });
  });

  test("keeps the output of a machine that ended before taking a task, with session tokens removed", async () => {
    const f = await fixture();
    const { worker } = await started(f);
    await f.minute();
    expect(await f.report({ worker, secret: Option.none(), exitCode: 1, timedOut: false, output: "bun add failed for jive_org_abc123\n" })).toBe(204);
    const ended = await f.row();
    expect({ result: field(ended, "result"), before: field(ended, "endedBeforeTask"), output: field(ended, "output") }).toEqual({
      result: "failed",
      before: true,
      output: "bun add failed for [session token removed]",
    });
    expect(await f.files()).toBe(1);
  });
});
