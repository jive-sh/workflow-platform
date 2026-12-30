import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { currentEnvironment } from "jive-abstract-library";

/** Runs the fixture in `mode`, and says the deadline it printed, when it ended (milliseconds since the epoch) and how. */
const runFixture = async (mode: string) => {
  const child = Bun.spawn(["bun", fileURLToPath(new URL("./session-watchdog.fixture.ts", import.meta.url)), mode], {
    env: currentEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  const endedAt = Date.now();
  const [deadline = "", ...rest] = (await new Response(child.stdout).text()).trim().split("\n");
  return { exitCode, endedAt, deadline: Number(deadline), rest, stderr: await new Response(child.stderr).text() };
};

/** How long after its deadline a process may take to end: the thread's timer, and the time this process takes to see it. */
const ENDS_WITHIN_MS = 1500;

test("a step that blocks the main thread past the session's deadline still ends the process, with exit code 1", async () => {
  const run = await runFixture("blocked");
  expect({ exitCode: run.exitCode, rest: run.rest }).toEqual({ exitCode: 1, rest: [] });
  expect(run.stderr).toContain("passed its deadline without a renewal");
  expect(run.endedAt).toBeGreaterThanOrEqual(run.deadline);
  expect(run.endedAt - run.deadline).toBeLessThan(ENDS_WITHIN_MS);
}, 20_000);

test("a successful renewal moves the limit: the process outlives the first deadline and ends at the moved one", async () => {
  const run = await runFixture("moved");
  expect({ exitCode: run.exitCode, rest: run.rest }).toEqual({ exitCode: 1, rest: [] });
  expect(run.endedAt).toBeGreaterThanOrEqual(run.deadline);
  expect(run.endedAt - run.deadline).toBeLessThan(ENDS_WITHIN_MS);
}, 20_000);

test("a machine whose renewals fail ends at its session's deadline, and not before", async () => {
  const run = await runFixture("failedRenewal");
  expect({ exitCode: run.exitCode, endedOnItsOwn: run.rest.includes("the loop ended on its own") }).toEqual({ exitCode: 1, endedOnItsOwn: false });
  expect(run.rest.some((line) => line.includes("could not renew the machine's session"))).toBe(true);
  expect(run.endedAt).toBeGreaterThanOrEqual(run.deadline);
  expect(run.endedAt - run.deadline).toBeLessThan(ENDS_WITHIN_MS);
}, 20_000);
