import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Array as Arr, Option, Record, Schema } from "effect";
import { join } from "node:path";
import { Transcript } from "./scenarios";
import { workerScenarios } from "./worker-scenarios";

/**
 * What a worker sends an organization, and what it gives a step, pinned value by value in worker-transcript.json. Version
 * 6.0.0 wrote that file, and organizations of other versions answer these requests: a difference here is a change to what
 * they receive.
 *
 * `WRITE_TRANSCRIPT=true bun test test/wire` writes the file again.
 */
const TRANSCRIPT = join(import.meta.dir, "worker-transcript.json");
const ownFetch = globalThis.fetch;
let logged = spyOn(console, "log");

// A worker logs each run it couldn't report, which a scenario does on purpose.
beforeEach(() => {
  logged = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = ownFetch;
  logged.mockRestore();
});

const names = Object.keys(workerScenarios);
const play = async (name: string) =>
  await Option.match(Record.get(workerScenarios, name), {
    onNone: () => Promise.reject(new Error(`no scenario ${name}`)),
    onSome: (scenario) => scenario(),
  });

if (Option.contains(Option.fromUndefinedOr(process.env["WRITE_TRANSCRIPT"]), "true")) {
  test("the worker's transcript is written again", async () => {
    const played: Array<string> = [];
    for (const name of names) {
      const { entries } = await play(name);
      played.push(`${JSON.stringify(name)}: [\n${entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]`);
    }
    await Bun.write(TRANSCRIPT, `{\n${played.join(",\n")}\n}\n`);
  }, 120_000);
} else {
  const transcript = Schema.decodeUnknownSync(Schema.fromJsonString(Transcript))(await Bun.file(TRANSCRIPT).text());
  test.each(names)(
    "%s: a worker sends and gives what version 6.0.0 did",
    async (name) => {
      const { entries } = await play(name);
      const pinned = Option.getOrElse(Record.get(transcript, name), () => []);
      // Entry by entry, so that a difference names the request it is in.
      for (const [index, entry] of Arr.zip(entries, pinned).entries()) expect({ index, played: entry[0] }).toEqual({ index, played: entry[1] });
      expect(entries).toHaveLength(pinned.length);
    },
    60_000,
  );
}
