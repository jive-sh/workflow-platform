import { ConvexHttpClient } from "convex/browser";
import { Effect, Option, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** What a request rejects with when it failed without an error of fetch's own: nothing of the request goes with it. */
const couldNotSend = (): Error => new Error("the request could not be sent");

/**
 * The `fetch` an admin client hands the Convex client: each request goes out through Effect's HTTP client as the Convex
 * client made it, with `Authorization: Convex <key>` added, the header Convex reads an admin key from.
 */
export const adminFetch = (adminKey: string): typeof globalThis.fetch => {
  const withKey = (...[sent, ...init]: Parameters<typeof globalThis.fetch>): Promise<Response> => {
    const request = sent instanceof Request ? new Request(sent, ...init) : new Request(String(sent), ...init);
    const bodySource = request.clone();
    const asSent = HttpClientRequest.fromWeb(request);
    return Effect.runPromise(
      pipe(
        // The body as the same text, so it goes with a Content-Length as the Convex client's own fetch sends it, not as a stream.
        asSent.body._tag === "Empty"
          ? Effect.succeed(asSent)
          : Effect.map(
              Effect.promise(() => bodySource.text()),
              (text) =>
                Option.match(Option.fromNullOr(request.headers.get("content-type")), {
                  onNone: () => HttpClientRequest.bodyText(asSent, text),
                  onSome: (contentType) => HttpClientRequest.bodyText(asSent, text, contentType),
                }),
            ),
        // The Convex client's own headers again (a request without a body loses its Content-Type above), and the key.
        Effect.map((built) => pipe(built, HttpClientRequest.setHeaders(request.headers), HttpClientRequest.setHeader("Authorization", `Convex ${adminKey}`))),
        Effect.flatMap(HttpClient.execute),
        // A request that fails rejects as the global fetch did, with fetch's own error: Effect's error keeps the request,
        // its headers and body included, and callers log what they catch.
        Effect.mapError((error) =>
          error.reason._tag === "TransportError" ? Option.getOrElse(Option.fromUndefinedOr(error.reason.cause), couldNotSend) : couldNotSend(),
        ),
        // Every response of the fetch client has its Web response.
        Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
        // No trace headers: the request carries only what the Convex client put on it, and the key.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
  };
  // Bun's type of fetch has fetch.preconnect, a hint the Convex client never gives.
  return Object.assign(withKey, { preconnect: () => {} });
};

/**
 * A client of a deployment whose workforce functions are internal (jive-abstract-organization 0.2.0): every request
 * carries the deployment's admin key, through the client's public `fetch` option (its `setAdminAuth` is not part of its
 * public API). The key comes from the caller, read from where the deployment keeps it; it is never logged.
 */
export const adminClient = (input: { readonly url: string; readonly adminKey: string }): ConvexHttpClient =>
  new ConvexHttpClient(input.url, { fetch: adminFetch(input.adminKey) });
