import { onTestFinished } from "bun:test";
import { Option } from "effect";

/** What answers a request instead of the network. */
type Answer = (request: Request) => Promise<Response>;

/** The process's own `fetch`, which every request goes to while no test has a stand-in. */
const ownFetch = globalThis.fetch;
/** The stand-in of the test running now, or none. */
let maybeStandIn = Option.none<{ readonly answer: Answer }>();

/** The request `fetch` was asked to send. The Convex client and Effect's both name an address, never a request made before. */
const requestOf = (given: Parameters<typeof fetch>): Request => {
  const maybeOptions = Option.fromUndefinedOr(given[1]);
  return Option.isSome(maybeOptions) ? new Request(String(given[0]), maybeOptions.value) : new Request(String(given[0]));
};

/**
 * The one replacement of `fetch`, made when this module loads and never taken back: it sends each request to the stand-in
 * of the test running now, or else to the process's own `fetch`. So a `fetch` kept by anyone, as Effect's HTTP client keeps
 * the first one it sends with, answers as the current test says, and no stand-in outlives its test.
 */
const send = (...given: Parameters<typeof fetch>): Promise<Response> => {
  if (Option.isSome(maybeStandIn)) return maybeStandIn.value.answer(requestOf(given));
  return ownFetch(...given);
};
globalThis.fetch = Object.assign(send, { preconnect: ownFetch.preconnect });

/**
 * Answers every request this process sends, instead of the network, until the test that made it ends or `end` is called,
 * whichever comes first. A later stand-in takes over from it, and ending one that was taken over from changes nothing.
 */
export const answerFetch = (answer: Answer): { readonly end: () => void } => {
  const standIn = { answer };
  maybeStandIn = Option.some(standIn);
  const end = () => {
    if (Option.isSome(maybeStandIn) && maybeStandIn.value === standIn) maybeStandIn = Option.none();
  };
  onTestFinished(end);
  return { end };
};
