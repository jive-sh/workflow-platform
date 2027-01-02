import { afterAll, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { Record } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { PLATFORM_VERSION } from "../../src/platform-version";

/**
 * The compute worker as a machine runs it, a process of its own, whose exit code is its result: 0 once no task is left, 1
 * when it could not work. Its deployment answers every call with nothing: no budgets, and no task to take.
 */
const deployment = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => new Response('{"status":"success","value":null,"logLines":[]}', { headers: { "content-type": "application/json" } }),
});
afterAll(() => deployment.stop(true));

/** This process's environment, without a JIVE_ variable a runner may set. */
const outsideJive = Record.filter(currentEnvironment(), (_value, name) => !name.startsWith("JIVE_"));

const runWorker = async (launcherSets: Record.ReadonlyRecord<string, string>) => {
  const child = Bun.spawn(["bun", fileURLToPath(new URL("../../worker/compute-worker.ts", import.meta.url))], {
    env: { ...outsideJive, ...launcherSets },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  return { exitCode, stdout: await new Response(child.stdout).text() };
};

test("a compute worker that finds no task left exits with code 0", async () => {
  const { exitCode, stdout } = await runWorker({
    JIVE_ORGANIZATION_URL: deployment.url.origin,
    JIVE_ORGANIZATION_SITE_URL: deployment.url.origin,
    JIVE_WORKER_MODULE: "workers",
    JIVE_ORG_SESSION_TOKEN: "jive_org_machine",
    JIVE_WORKER_ID: "compute:pool/one",
    JIVE_WORKFLOW: "entry",
    JIVE_WORKFLOW_MODULE: fileURLToPath(new URL("./compute-entry.fixture.ts", import.meta.url)),
    JIVE_COMPUTE_RESOURCE: "machines",
    JIVE_PLATFORM_VERSION: PLATFORM_VERSION,
  });
  expect({ exitCode, said: stdout.includes("found no more tasks of entry after 0 runs") }).toEqual({ exitCode: 0, said: true });
}, 20_000);

test("a compute worker whose environment lacks what the launcher sets exits with code 1, saying why", async () => {
  const { exitCode, stdout } = await runWorker({});
  expect({ exitCode, said: stdout.includes("its environment lacks a JIVE_ variable the launcher sets") }).toEqual({ exitCode: 1, said: true });
}, 20_000);
