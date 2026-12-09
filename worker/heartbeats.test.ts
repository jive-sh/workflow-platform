import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

test("a process whose only work is one run with threaded heartbeats finishes that run, and then ends", async () => {
  const deployment = new Worker(new URL("./fake-deployment-thread.ts", import.meta.url).href)
  const { url } = await new Promise<{ readonly url: string }>((resolve) => (deployment.onmessage = (event) => resolve(event.data)))
  try {
    const child = Bun.spawn(["bun", fileURLToPath(new URL("./lone-run.fixture.ts", import.meta.url))], { env: { ...process.env, FAKE_DEPLOYMENT_URL: url }, stdout: "pipe", stderr: "pipe" })
    const exitCode = await child.exited
    expect({ exitCode, stdout: await new Response(child.stdout).text() }).toEqual({ exitCode: 0, stdout: "ran: completed\n" })
  } finally {
    deployment.terminate()
  }
}, 20_000)
