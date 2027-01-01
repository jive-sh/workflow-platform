import { afterEach, beforeEach, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { AsyncResource } from "node:async_hooks";
import { Array as Arr, Option, Record, Schema } from "effect";
import { join } from "node:path";
import { PLATFORM_VERSION } from "../../src/platform-version";
import { type Entry } from "./backend";
import { aMachineBeside, launcherScenarios } from "./launcher-scenarios";
import { Transcript } from "./scenarios";

/**
 * What an organization stores of the machines it starts, and what it asks its connector, pinned value by value in
 * launcher-transcript.json. Version 6.0.0 wrote that file, and organizations hold its rows: a machine started by one version
 * is read and deleted by the next, by its receipt and its fingerprint. Since 6.3.0 each launch also records the platform
 * version that started it, written there as `<platform version>`, and a machine of another version is drained. Since
 * 7.0.0 the connector is asked with the organization and the machine's owner instead of a caller, each filesystem with
 * the immutable ID its binding stores; the rows it stores are what 6.13.1 stored, so a rollback reads and removes them.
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

const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ step: Schema.String, value: Schema.Unknown })));
/**
 * A call with this platform's own version written as `<platform version>` wherever it is: on the launches it writes and
 * reads back, and in each machine's environment. The transcript pins where the version goes without changing on every release.
 */
const withoutPlatformVersion = (entry: Entry): Entry =>
  decodeEntry(JSON.stringify(entry).replaceAll(JSON.stringify(PLATFORM_VERSION), JSON.stringify("<platform version>")));

const play = async (name: string) =>
  (
    await Option.match(Record.get(launcherScenarios, name), {
      onNone: () => Promise.reject(new Error(`no scenario ${name}`)),
      onSome: (scenario) => scenario(),
    })
  ).map(withoutPlatformVersion);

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
    "%s: the launcher stores what version 6.0.0 did, and asks what 7.0.0 does",
    async (name) => {
      const entries = await play(name);
      const pinned = Option.getOrElse(Record.get(transcript, name), () => []);
      // Entry by entry, so that a difference names the call it is in.
      for (const [index, entry] of Arr.zip(entries, pinned).entries()) expect({ index, played: entry[0] }).toEqual({ index, played: entry[1] });
      expect(entries).toHaveLength(pinned.length);
    },
    60_000,
  );

  test("a job another test left behind asks for ids while a scenario plays, and moves none of the names it records", async () => {
    const asked: Array<string> = [];
    // It stands in for a launcher wake another test's cancelling could not catch: each time the clock moves it asks for an id,
    // up to three times, from no scenario's context.
    const leftBehind: () => void = AsyncResource.bind(() => {
      asked.push(crypto.randomUUID());
      if (asked.length < 3) setTimeout(leftBehind, 1);
    });
    const entries = (await aMachineBeside(() => setTimeout(leftBehind, 0))).map(withoutPlatformVersion);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.some((id) => id.endsWith("-0000-4000-8000-000000000000"))).toBe(false);
    expect(entries).toEqual([...Option.getOrElse(Record.get(transcript, "aMachine"), () => [])]);
  });
}
