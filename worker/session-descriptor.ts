import { closeSync, readFileSync } from "node:fs";
import { Effect, Option } from "effect";

/**
 * THE SESSION A MACHINE'S SHELL HANDS THE WORKER ON A DESCRIPTOR. `machineCommand` starts the worker with the session in no
 * environment: on the descriptor `JIVE_ORG_SESSION_FD` names, fed by a here-document, and `JIVE_ORG_SESSION_TOKEN`
 * unset, so the worker's own environment, and the one Bun gives every program it starts by default, hold no session.
 * The worker reads the descriptor to its end and closes it, after it has closed itself to other processes
 * (`closed-process.ts`) and before it does anything else. `machineCommand` hands the session over this way only to a
 * platform that has this file; a command that doesn't name a descriptor leaves the session in `JIVE_ORG_SESSION_TOKEN`.
 */

/** A descriptor number, and nothing a shell could have put there by mistake. */
const DESCRIPTOR = /^[0-9]+$/;

/**
 * The session on the descriptor `maybeDescriptor` names, without the line break the here-document ends it with; none when
 * it names none. Fails, saying why, on a descriptor that isn't a number, can't be read, or holds no session.
 */
export const readSessionDescriptor = (maybeDescriptor: Option.Option<string>): Effect.Effect<Option.Option<string>, string> =>
  Option.match(maybeDescriptor, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (named) =>
      Effect.gen(function* () {
        if (!DESCRIPTOR.test(named)) return yield* Effect.fail(`JIVE_ORG_SESSION_FD is "${named}", no descriptor number`);
        const descriptor = Number(named);
        const text = yield* Effect.try({
          try: () => {
            try {
              return readFileSync(descriptor, "utf8");
            } finally {
              closeSync(descriptor);
            }
          },
          catch: (cause) => `its session's descriptor ${descriptor} could not be read: ${String(cause)}`,
        });
        const session = text.replace(/\n$/, "");
        if (session.length === 0) return yield* Effect.fail("its session's descriptor held no session");
        return Option.some(session);
      }),
  });
