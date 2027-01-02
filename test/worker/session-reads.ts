import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { Array as Arr, Option, pipe, Predicate } from "effect";

/** What one way of reading another process gave: whether it holds what was looked for, or the code of the kernel's refusal. */
const attempt = (read: () => boolean): string => {
  try {
    return read() ? "holds the session" : "read, without the session";
  } catch (error) {
    return `refused: ${Predicate.hasProperty(error, "code") ? String(error.code) : String(error)}`;
  }
};

/** The start and end of the stack of the process `pid`, where its starting environment is, from its memory map. */
const stackOf = (pid: number): Option.Option<{ readonly start: number; readonly end: number }> =>
  pipe(
    Option.fromNullOr(/^([0-9a-f]+)-([0-9a-f]+) .*\[stack\]$/m.exec(readFileSync(`/proc/${pid}/maps`, "latin1"))),
    Option.flatMap((match) => Option.all({ start: Arr.get(match, 1), end: Arr.get(match, 2) })),
    Option.map(({ start, end }) => ({ start: Number.parseInt(start, 16), end: Number.parseInt(end, 16) })),
  );

/**
 * What the process `pid` gives this one that looks for `wanted` in it: in its starting environment (`/proc/<pid>/environ`),
 * and in its memory (`/proc/<pid>/mem`), on its stack, where that environment is.
 */
export const sessionReadsOf = (input: { readonly pid: number; readonly wanted: string }) => ({
  environment: attempt(() => readFileSync(`/proc/${input.pid}/environ`, "latin1").includes(input.wanted)),
  memory: attempt(() => {
    const fd = openSync(`/proc/${input.pid}/mem`, "r");
    try {
      return Option.match(stackOf(input.pid), {
        onNone: () => false,
        onSome: ({ start, end }) => {
          const bytes = Buffer.alloc(end - start);
          readSync(fd, bytes, 0, bytes.length, start);
          return bytes.includes(input.wanted, 0, "latin1");
        },
      });
    } finally {
      closeSync(fd);
    }
  }),
});
