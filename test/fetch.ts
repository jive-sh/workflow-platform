import { spyOn } from "bun:test";
import { Option } from "effect";

/** Answers every request this process sends, instead of the network, until the spy it returns is restored. */
export const answerFetch = (answer: (request: Request) => Promise<Response>) => {
  // The Convex client and Effect's both name an address, never a request made before.
  const send = (...given: Parameters<typeof fetch>) =>
    answer(
      Option.match(Option.fromUndefinedOr(given[1]), {
        onNone: () => new Request(String(given[0])),
        onSome: (options) => new Request(String(given[0]), options),
      }),
    );
  return spyOn(globalThis, "fetch").mockImplementation(Object.assign(send, { preconnect: globalThis.fetch.preconnect }));
};
