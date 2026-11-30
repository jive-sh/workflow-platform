import { afterEach, expect, test } from "bun:test"
import { makeFunctionReference } from "convex/server"
import { adminClient } from "./admin-client"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

test("every query, mutation and action an admin client sends carries the admin key as Convex reads it", async () => {
  const seen: Array<{ readonly path: string; readonly authorization: string | null }> = []
  globalThis.fetch = (async (request: string | URL | Request, init?: RequestInit) => {
    seen.push({ path: new URL(String(request)).pathname, authorization: new Headers(init?.headers).get("Authorization") })
    return new Response(JSON.stringify({ status: "success", value: null, logLines: [] }), { headers: { "content-type": "application/json" } })
  }) as typeof globalThis.fetch
  const client = adminClient({ url: "http://127.0.0.1:3250", adminKey: "test-admin-key" })
  await client.query(makeFunctionReference<"query">("workforce:counts"), {})
  await client.mutation(makeFunctionReference<"mutation">("workforce:heartbeat"), {})
  await client.action(makeFunctionReference<"action">("workforce:register"), {})
  expect(seen).toEqual([
    { path: "/api/query", authorization: "Convex test-admin-key" },
    { path: "/api/mutation", authorization: "Convex test-admin-key" },
    { path: "/api/action", authorization: "Convex test-admin-key" },
  ])
})
