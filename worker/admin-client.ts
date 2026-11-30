import { ConvexHttpClient } from "convex/browser"

/**
 * A client of a deployment whose workforce functions are internal (jive-abstract-organization 0.2.0): every request
 * carries the deployment's admin key as `Authorization: Convex <key>`, the header Convex reads an admin key from, through
 * the client's public `fetch` option (its `setAdminAuth` is not part of its public API). The key comes from the caller,
 * read from where the deployment keeps it; it is never logged.
 */
export const adminClient = (input: { readonly url: string; readonly adminKey: string }): ConvexHttpClient => {
  const withKey = (request: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    const headers = new Headers(init?.headers)
    headers.set("Authorization", `Convex ${input.adminKey}`)
    return globalThis.fetch(request, { ...init, headers })
  }
  return new ConvexHttpClient(input.url, { fetch: Object.assign(withKey, { preconnect: globalThis.fetch.preconnect }) })
}
