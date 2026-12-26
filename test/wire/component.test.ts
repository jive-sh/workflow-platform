import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Array as Arr, Option, Record, Schema } from "effect";
import { join } from "node:path";
import { declarations, type Entry, recorded, thisVersion } from "./backend";
import { scenarios, Transcript } from "./scenarios";

/**
 * What the component stores and what crosses to it and back, pinned value by value in transcript.json. Version 4.3.0 wrote
 * that file, and live organizations hold its documents: a difference here is a change to stored data or to a reply an
 * organization or a worker of another version reads, and needs a migration.
 *
 * `WRITE_TRANSCRIPT=true bun test test/wire` writes the file again.
 */
const TRANSCRIPT = join(import.meta.dir, "transcript.json");

afterEach(() => {
  setSystemTime();
});

const play = async (name: string): Promise<ReadonlyArray<Entry>> => {
  if (name === "declarations") return await declarations(thisVersion);
  const backend = recorded(thisVersion);
  // A hook that isn't there fails when it runs, which a scenario does on purpose.
  const errors = spyOn(console, "error").mockImplementation(() => {});
  await Option.match(Record.get(scenarios, name), {
    onNone: () => Promise.reject(new Error(`no scenario ${name}`)),
    onSome: (scenario) => scenario(backend),
  }).finally(() => errors.mockRestore());
  return backend.entries;
};
const names = ["declarations", ...Object.keys(scenarios)];

if (Option.contains(Option.fromUndefinedOr(process.env["WRITE_TRANSCRIPT"]), "true")) {
  test("the transcript is written again", async () => {
    const played: Array<readonly [string, ReadonlyArray<Entry>]> = [];
    for (const name of names) played.push([name, await play(name)]);
    // One call per line, so that a difference between two versions of the file shows the calls it is in.
    const scenarioText = played.map(([name, entries]) => `${JSON.stringify(name)}: [\n${entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]`);
    await Bun.write(TRANSCRIPT, `{\n${scenarioText.join(",\n")}\n}\n`);
  }, 120_000);
} else {
  const transcript = Schema.decodeUnknownSync(Schema.fromJsonString(Transcript))(await Bun.file(TRANSCRIPT).text());
  test.each(names)("%s answers and stores what version 4.3.0 did", async (name) => {
    const played = await play(name);
    const pinned = Option.getOrElse(Record.get(transcript, name), () => []);
    // Entry by entry, so that a difference names the call it is in.
    for (const [index, entry] of Arr.zip(played, pinned).entries()) expect({ index, played: entry[0] }).toEqual({ index, played: entry[1] });
    expect(played).toHaveLength(pinned.length);
  });
}
