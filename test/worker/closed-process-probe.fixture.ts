/**
 * A program a step starts that tries to take the machine's session from its worker, as `closed-process.test.ts` runs it:
 * `bun closed-process-probe.fixture.ts <pid> <wanted>`, where `wanted` is `JIVE_ORG_SESSION_TOKEN=<the session>`. It
 * prints, as JSON, what reading the worker's starting environment and its memory gave (`sessionReadsOf`), and, as
 * `inherited`, whether its own environment holds the session, as one the worker started it with would.
 */
import { Console, Effect, Option } from "effect";
import { sessionReadsOf } from "./session-reads";

const [target = "", wanted = ""] = process.argv.slice(2);
const inherited = Option.contains(Option.fromUndefinedOr(process.env["JIVE_ORG_SESSION_TOKEN"]), wanted.slice(wanted.indexOf("=") + 1));

Effect.runSync(Console.log(JSON.stringify({ ...sessionReadsOf({ pid: Number(target), wanted }), inherited })));
