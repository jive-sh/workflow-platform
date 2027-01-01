import { afterAll, expect, test } from "bun:test";
import { Effect, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { answerFetch } from "./fetch";

/**
 * A test's stand-in for `fetch` ends with the test that made it. A stand-in left in place answers the requests of the tests
 * after it, as the worker scenarios' organizations did for compute-worker.test.ts, whose requests to its own server got no
 * answer. Effect's HTTP client keeps the first `fetch` it sends with, so a stand-in it sent with must not outlive its test
 * there either.
 */
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("the server") });
afterAll(() => server.stop(true));

/** The body of a GET of the server, sent through Effect's HTTP client. */
const bodyThroughEffect = () =>
  Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const response = yield* http.get(server.url.origin);
        return yield* response.text;
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

test("a stand-in answers the requests of the test that made it", async () => {
  answerFetch(async () => new Response("the stand-in"));
  expect(await (await fetch(server.url.origin)).text()).toBe("the stand-in");
  // Effect's client keeps the `fetch` it sends with first, as it did in the worker scenarios; what it answers here depends
  // on whether it had sent before, so only the next test checks it.
  await Effect.runPromise(Effect.result(Effect.tryPromise(bodyThroughEffect)));
});

test("the next test's requests reach the server, Effect's client's too", async () => {
  expect(await (await fetch(server.url.origin)).text()).toBe("the server");
  expect(await bodyThroughEffect()).toBe("the server");
});
