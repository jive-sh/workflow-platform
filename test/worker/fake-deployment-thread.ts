/**
 * A test's stand-in for a Convex deployment, in a thread of its own so it answers while the test's own thread is held:
 * every mutation succeeds, and each one's arrival time, path and authorization are kept. Messages in: `times`, answered with them,
 * and `withdraw`, after which every heartbeat answers that its run's task was withdrawn to `retracted`.
 */
import { Option, Schema } from "effect";

declare const self: {
  addEventListener: (kind: "message", listen: (event: { readonly data: "times" | "withdraw" }) => void) => void;
  postMessage: (message: unknown) => void;
};

const Called = Schema.Struct({ path: Schema.String, args: Schema.Tuple([Schema.Struct({ sessionToken: Schema.OptionFromOptionalKey(Schema.String) })]) });
/** What a mutation that returns nothing answers. */
const answered = Schema.encodeSync(Schema.Struct({ value: Schema.OptionFromNullOr(Schema.Never) }))({ value: Option.none() });
/** What a heartbeat answers once its run's task was withdrawn (`runAnswerValidator`). */
const withdrawn = { value: { withdrawn: { endState: "retracted" } } };
const arrived: Array<{ readonly path: string; readonly at: number; readonly by: string }> = [];
let isWithdrawn = false;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const body = Schema.decodeUnknownSync(Called)(await request.json());
    arrived.push({
      path: body.path,
      at: Date.now(),
      by: Option.getOrElse(Option.fromNullOr(request.headers.get("authorization")), () => Option.getOrElse(body.args[0].sessionToken, () => "nobody")),
    });
    const isHeartbeat = body.path.endsWith(":heartbeat");
    return Response.json({ status: "success", ...(isWithdrawn && isHeartbeat ? withdrawn : answered), logLines: [] });
  },
});

self.addEventListener("message", (event) => {
  if (event.data === "withdraw") isWithdrawn = true;
  else self.postMessage({ kind: "times", arrived });
});
self.postMessage({ kind: "ready", url: server.url.origin });
