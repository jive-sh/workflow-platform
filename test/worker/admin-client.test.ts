import { expect, test } from "bun:test";
import { Option } from "effect";
import { makeFunctionReference } from "convex/server";
import { answerFetch } from "../fetch";
import { adminClient, adminFetch } from "../../worker/admin-client";

interface Arrived {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: string;
}

/**
 * What a real server receives from `send`: each request's method, path, every header and the raw body. The server's port
 * and the version of Bun in its user agent are masked; every other byte is kept.
 */
const arrivedFrom = async (send: (origin: string) => Promise<void>): Promise<ReadonlyArray<Arrived>> => {
  const arrived: Array<Arrived> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const headers = [...request.headers.entries()]
        .sort(([one], [other]) => one.localeCompare(other))
        .map(
          ([name, value]) =>
            [name, name === "host" ? "127.0.0.1:<port>" : name === "user-agent" ? value.replace(/^Bun\/.+$/, "Bun/<version>") : value] as const,
        );
      arrived.push({ method: request.method, path: new URL(request.url).pathname, headers, body: await request.text() });
      return new Response('{"status":"success","value":null,"logLines":[]}', { headers: { "content-type": "application/json" } });
    },
  });
  try {
    await send(server.url.origin);
  } finally {
    await server.stop(true);
  }
  return arrived;
};

/** The headers Bun's fetch adds to each request, with those the Convex client and the admin key add. */
const EVERY_REQUEST_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["accept", "*/*"],
  ["accept-encoding", "gzip, deflate, br, zstd"],
  ["authorization", "Convex test-admin-key"],
  ["connection", "keep-alive"],
  ["content-type", "application/json"],
  ["convex-client", "npm-1.51.0"],
  ["host", "127.0.0.1:<port>"],
  ["user-agent", "Bun/<version>"],
];
const sentHeaders = (more: ReadonlyArray<readonly [string, string]>) => [...EVERY_REQUEST_HEADERS, ...more].sort(([one], [other]) => one.localeCompare(other));

const QUERY_BODY = '{"path":"workforce:counts","format":"convex_encoded_json","args":[{"workflow":"w"}]}';
const MUTATION_BODY = '{"path":"workforce:heartbeat","format":"convex_encoded_json","args":[{"leaseMs":300,"run":"r"}]}';

test("a query and a mutation of the admin client reach the wire as 8.8.0 sent them: the key once, a Content-Length, no trace header", async () => {
  const arrived = await arrivedFrom(async (origin) => {
    const client = adminClient({ url: origin, adminKey: "test-admin-key" });
    await client.query(makeFunctionReference<"query">("workforce:counts"), { workflow: "w" });
    await client.mutation(makeFunctionReference<"mutation">("workforce:heartbeat"), { run: "r", leaseMs: 300 });
  });
  expect(arrived).toEqual([
    { method: "POST", path: "/api/query", headers: sentHeaders([["content-length", String(QUERY_BODY.length)]]), body: QUERY_BODY },
    { method: "POST", path: "/api/mutation", headers: sentHeaders([["content-length", String(MUTATION_BODY.length)]]), body: MUTATION_BODY },
  ]);
});

test("a POST without a body, as the Convex client asks for a timestamp, keeps its Content-Type and gets the key", async () => {
  const arrived = await arrivedFrom(async (origin) => {
    await adminFetch("test-admin-key")(`${origin}/api/query_ts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Convex-Client": "npm-1.51.0" },
    });
  });
  expect(arrived).toEqual([{ method: "POST", path: "/api/query_ts", headers: sentHeaders([["content-length", "0"]]), body: "" }]);
});

test("a request that can't be sent rejects with the global fetch's own error, which holds none of its headers or body", async () => {
  const KEY_MARKER = "marker-key-5d81c2";
  const ARGUMENT_MARKER = "marker-argument-e40b97";
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const origin = closed.url.origin;
  await closed.stop(true);
  const rejection = (sent: Promise<unknown>) =>
    sent.then(
      () => Option.none<unknown>(),
      (error: unknown) => Option.some(error),
    );
  const caught = Option.getOrThrow(
    await rejection(
      adminClient({ url: origin, adminKey: KEY_MARKER }).mutation(makeFunctionReference<"mutation">("workforce:heartbeat"), { run: ARGUMENT_MARKER }),
    ),
  );
  // What 8.8.0's admin client rejected with: the global fetch's own error for the same request.
  const fromFetch = Option.getOrThrow(
    await rejection(fetch(`${origin}/api/mutation`, { method: "POST", headers: { Authorization: `Convex ${KEY_MARKER}` }, body: ARGUMENT_MARKER })),
  );
  expect(String(caught)).toBe(String(fromFetch));
  const shown = [Bun.inspect(caught), String(caught), caught instanceof Error ? Bun.inspect(caught.cause) : ""].join("\n");
  expect({ key: shown.includes(KEY_MARKER), argument: shown.includes(ARGUMENT_MARKER) }).toEqual({ key: false, argument: false });
});

test("every query, mutation and action an admin client sends carries the admin key as Convex reads it", async () => {
  const seen: Array<{ readonly path: string; readonly maybeAuthorization: Option.Option<string> }> = [];
  answerFetch(async (request) => {
    seen.push({ path: new URL(request.url).pathname, maybeAuthorization: Option.fromNullOr(request.headers.get("Authorization")) });
    return new Response('{"status":"success","value":null,"logLines":[]}', { headers: { "content-type": "application/json" } });
  });
  const client = adminClient({ url: "http://127.0.0.1:3250", adminKey: "test-admin-key" });
  await client.query(makeFunctionReference<"query">("workforce:counts"), {});
  await client.mutation(makeFunctionReference<"mutation">("workforce:heartbeat"), {});
  await client.action(makeFunctionReference<"action">("workforce:register"), {});
  expect(seen).toEqual([
    { path: "/api/query", maybeAuthorization: Option.some("Convex test-admin-key") },
    { path: "/api/mutation", maybeAuthorization: Option.some("Convex test-admin-key") },
    { path: "/api/action", maybeAuthorization: Option.some("Convex test-admin-key") },
  ]);
});
