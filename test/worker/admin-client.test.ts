import { expect, onTestFinished, test } from "bun:test";
import { Option } from "effect";
import { makeFunctionReference } from "convex/server";
import { answerFetch } from "../fetch";
import { adminClient } from "../../worker/admin-client";

test("every query, mutation and action an admin client sends carries the admin key as Convex reads it", async () => {
  const seen: Array<{ readonly path: string; readonly maybeAuthorization: Option.Option<string> }> = [];
  const fetching = answerFetch(async (request) => {
    seen.push({ path: new URL(request.url).pathname, maybeAuthorization: Option.fromNullOr(request.headers.get("Authorization")) });
    return new Response('{"status":"success","value":null,"logLines":[]}', { headers: { "content-type": "application/json" } });
  });
  onTestFinished(() => {
    fetching.mockRestore();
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
