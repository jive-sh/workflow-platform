/**
 * A test's stand-in for a Convex deployment, in a thread of its own so it answers while the test's own thread is held:
 * every mutation succeeds, and each one's arrival time, path and authorization are kept. Messages in: `times`, answered with them.
 */
import { Option } from "effect"

declare const self: { onmessage: ((event: { readonly data: "times" }) => void) | null; postMessage: (message: unknown) => void }

const arrived: Array<{ readonly path: string; readonly at: number; readonly by: string }> = []

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const body = (await request.json()) as { readonly path: string }
    arrived.push({ path: body.path, at: Date.now(), by: Option.getOrElse(Option.fromNullOr(request.headers.get("authorization")), () => "nobody") })
    return Response.json({ status: "success", value: null, logLines: [] })
  },
})

self.onmessage = () => self.postMessage({ kind: "times", arrived })
self.postMessage({ kind: "ready", url: `http://127.0.0.1:${server.port}` })
