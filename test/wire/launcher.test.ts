import { afterEach, beforeEach, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { Array as Arr, Option, Record, Schema } from "effect";
import { join } from "node:path";
import { launcherScenarios } from "./launcher-scenarios";
import { Transcript } from "./scenarios";

/**
 * What an organization stores of the machines it starts, and what it asks its connector, pinned value by value in
 * launcher-transcript.json. Version 4.3.0 wrote that file, and organizations hold its rows: a machine started by one version
 * is read and deleted by the next, by its receipt and its fingerprint.
 *
 * `WRITE_TRANSCRIPT=true bun test test/wire` writes the file again.
 */
const TRANSCRIPT = join(import.meta.dir, "launcher-transcript.json");
const names = Object.keys(launcherScenarios);
const maybeAddressBefore = Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]);
let logged = spyOn(console, "error");

// What a scenario schedules may fail on purpose, and Convex's stand-in then logs it.
beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
  logged.mockRestore();
  spyOn(crypto, "randomUUID").mockRestore();
  if (Option.isSome(maybeAddressBefore)) process.env["CONVEX_CLOUD_URL"] = maybeAddressBefore.value;
  else delete process.env["CONVEX_CLOUD_URL"];
});

const play = async (name: string) =>
  await Option.match(Record.get(launcherScenarios, name), {
    onNone: () => Promise.reject(new Error(`no scenario ${name}`)),
    onSome: (scenario) => scenario(),
  });

if (Option.contains(Option.fromUndefinedOr(process.env["WRITE_TRANSCRIPT"]), "true")) {
  test("the launcher's transcript is written again", async () => {
    const played: Array<string> = [];
    for (const name of names) {
      const entries = await play(name);
      played.push(`${JSON.stringify(name)}: [\n${entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]`);
    }
    await Bun.write(TRANSCRIPT, `{\n${played.join(",\n")}\n}\n`);
  }, 120_000);
} else {
  const transcript = Schema.decodeUnknownSync(Schema.fromJsonString(Transcript))(await Bun.file(TRANSCRIPT).text());
  test.each(names)(
    "%s: the launcher stores and asks what version 4.3.0 did",
    async (name) => {
      const entries = await play(name);
      const pinned = Option.getOrElse(Record.get(transcript, name), () => []);
      // Entry by entry, so that a difference names the call it is in.
      for (const [index, entry] of Arr.zip(entries, pinned).entries()) expect({ index, played: entry[0] }).toEqual({ index, played: entry[1] });
      expect(entries).toHaveLength(pinned.length);
    },
    60_000,
  );
}
