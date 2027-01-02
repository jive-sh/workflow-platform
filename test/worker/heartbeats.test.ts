import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { Effect, Result } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { startThreadedHeartbeats } from "../../worker/heartbeats";

test("a process whose only work is one run with threaded heartbeats finishes that run, and then ends", async () => {
  const deployment = new Worker(new URL("./fake-deployment-thread.ts", import.meta.url).href);
  const { url } = await new Promise<{ readonly url: string }>((resolve) => (deployment.onmessage = (event) => resolve(event.data)));
  try {
    const child = Bun.spawn(["bun", fileURLToPath(new URL("./lone-run.fixture.ts", import.meta.url))], {
      env: { ...currentEnvironment(), FAKE_DEPLOYMENT_URL: url },
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await child.exited;
    expect({ exitCode, stdout: await new Response(child.stdout).text() }).toEqual({ exitCode: 0, stdout: "ran: completed\n" });
  } finally {
    deployment.terminate();
  }
}, 20_000);

test("heartbeats that can't start, as for a malformed deployment address, are lost at once instead of never", async () => {
  const heartbeats = await Effect.runPromise(
    startThreadedHeartbeats({ url: "not-an-address", heartbeat: "workers:heartbeat", workflow: "w", run: "run with no address", leaseMs: 60_000 }),
  );
  const ended = await Effect.runPromise(Effect.result(heartbeats.withdrawnOrLost));
  await Effect.runPromise(heartbeats.stop);
  expect(Result.match(ended, { onSuccess: () => "withdrawn", onFailure: (failure) => `${failure.call}: ${String(failure.cause)}` })).toStartWith(
    "heartbeat: heartbeats could not start: ",
  );
});

test.each([
  { name: "the worker's session token", credentials: { sessionToken: "jive_org_machine" }, by: "jive_org_machine" },
  { name: "the deployment's admin key", credentials: { adminKey: "a-key" }, by: "Convex a-key" },
  { name: "nothing where the client has neither", credentials: {}, by: "nobody" },
])("a run's heartbeats carry $name", async ({ credentials, by }) => {
  const deployment = new Worker(new URL("./fake-deployment-thread.ts", import.meta.url).href);
  const message = () =>
    new Promise<{ readonly url: string; readonly arrived: ReadonlyArray<{ readonly path: string; readonly by: string }> }>(
      (resolve) => (deployment.onmessage = (event) => resolve(event.data)),
    );
  const { url } = await message();
  const heartbeats = await Effect.runPromise(
    startThreadedHeartbeats({ url, heartbeat: "workers:heartbeat", workflow: "w", run: `run by ${by}`, leaseMs: 300, ...credentials }),
  );
  await Bun.sleep(350);
  await Effect.runPromise(heartbeats.stop);
  const answered = message();
  deployment.postMessage("times");
  const { arrived } = await answered;
  deployment.terminate();
  expect(arrived.length).toBeGreaterThan(0);
  expect([...new Set(arrived.map((one) => `${one.path} by ${one.by}`))]).toEqual([`workers:heartbeat by ${by}`]);
});
