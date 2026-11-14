/**
 * What a failure actually was, as one line.
 *
 * `Effect.runPromise` rejects with the typed failure itself, and a
 * `Schema.TaggedError` has an empty `message`: reading only that printed a
 * worker's label and nothing else, which reads as a successful quiet tick --
 * and recorded the gate canary's Docker failure as "", which hid from both a
 * reader and `/api/health` that the cause was outside the service.
 */
/**
 * A long failure text as it is kept: whole when it fits in `cap`, else its start and its last `end` characters, with
 * how much was left out between. Never only the start: a failure's own words are usually last, and a step error cut
 * at 500 characters kept a compiler's source echo and ended "Refere", its `ReferenceError` lost (2026-11-07).
 */
export const startAndEnd = (text: string, kept: { readonly cap: number; readonly end: number; readonly what: string }): string =>
  text.length <= kept.cap
    ? text
    : `${text.slice(0, kept.cap - kept.end)}\n[... ${text.length - kept.cap} characters of ${kept.what} left out ...]\n${text.slice(-kept.end)}`;

export const describeFailure = (cause: unknown): string => {
  if (cause !== null && typeof cause === 'object') {
    const tagged = cause as { _tag?: unknown; message?: unknown };
    if (typeof tagged._tag === 'string') {
      const fields = Object.entries(cause as Record<string, unknown>)
        .filter(([key]) => key !== '_tag')
        .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join(' ');
      return fields === '' ? tagged._tag : `${tagged._tag}: ${fields}`;
    }
    if (cause instanceof Error) {
      return cause.message === '' ? (cause.stack ?? String(cause)) : cause.message;
    }
    return JSON.stringify(cause);
  }
  return String(cause);
};
