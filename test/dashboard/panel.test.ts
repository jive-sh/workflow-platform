import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { linePanel, stepPanel, type StepRun } from "../../dashboard/panel";

const now = Date.UTC(2026, 10, 28, 23, 0);
const run: StepRun = {
  taskName: "FUN_0045C350",
  call: 1,
  endedAt: now - 90_000,
  maybeEndState: Option.some("found something new"),
  maybeError: Option.none(),
  maybeAgent: Option.some("claude-opus"),
  maybeModelChoice: Option.none(),
  maybeTokens: Option.some(55_064),
  maybeCostUsd: Option.some(0.07),
  transcripts: [{ name: "transcript.jsonl", maybeHref: Option.some("/files/abc/transcript.jsonl") }],
};

describe("a step's panel", () => {
  const panel = (runs: ReadonlyArray<StepRun>) =>
    stepPanel({
      name: "Learn from blocked",
      place: {
        total: 3,
        tasks: [{ name: "FUN_1", enteredAt: now - 13_000, maybeLastNote: Option.none(), maybeDetail: Option.some("run by worker-5, try 1") }],
      },
      maybeStats: Option.some({
        calls: 10,
        maybeTokens: Option.some({ input: 435_072, output: 17_671 }),
        timePerTaskMs: { median: 10_000, p90: 11_000 },
        endStates: [{ end: "nothing new", runs: 5 }],
        over: "all runs so far",
        notes: [],
      }),
      now,
      extra: ["Can use: agents."],
      maybeRuns: Option.some({ runs, from: "The step's latest runs that have finished, newest first." }),
    });

  test("lists its tasks, the rest counted, with its access and stats", () => {
    const html = panel([]);
    expect(html).toContain("3 tasks in this step");
    expect(html).toContain("running 13 s");
    expect(html).toContain("and 2 more, in queue order");
    expect(html).toContain("Can use: agents.");
    expect(html).toContain("452,743 tokens (435,072 in, 17,671 out)");
    expect(html).toContain("nothing new: 5 runs");
    expect(html).toContain("No finished run yet.");
  });

  test("lists each finished run with its end state, agent, tokens, cost and a link to its transcript", () => {
    const html = panel([run]);
    expect(html).toContain("FUN_0045C350, try 1");
    expect(html).toContain("1 min 30 s ago");
    expect(html).toContain('ended "found something new"; agent: claude-opus; 55,064 tokens, $0.07');
    expect(html).toContain('<a href="/files/abc/transcript.jsonl" target="_blank" rel="noopener">Open transcript (transcript.jsonl)</a>');
  });

  test("says why a run failed, when a code step spends nothing, and when a transcript can't be opened from the page", () => {
    const html = panel([
      {
        ...run,
        maybeError: Option.some("lease expired"),
        maybeEndState: Option.none(),
        maybeAgent: Option.none(),
        maybeTokens: Option.none(),
        maybeCostUsd: Option.none(),
        transcripts: [{ name: "transcript.jsonl", maybeHref: Option.none() }],
      },
    ]);
    expect(html).toContain("failed: lease expired; agent: not recorded; no agent, so no tokens or cost");
    expect(html).toContain("Transcript (transcript.jsonl): not reachable from this page");
    expect(html).not.toContain("<a ");
  });

  test("escapes what tasks and notes say", () => {
    const html = stepPanel({
      name: "<Step>",
      place: { total: 1, tasks: [{ name: "a", enteredAt: now, maybeLastNote: Option.some("<script>"), maybeDetail: Option.none() }] },
      maybeStats: Option.none(),
      extra: [],
      maybeRuns: Option.none(),
      now,
    });
    expect(html).toContain("Step: &lt;Step&gt;");
    expect(html).toContain("Last note: &lt;script&gt;");
    expect(html).not.toContain("<script>");
  });
});

describe("a line's panel", () => {
  test("lists the queue oldest first with each task's place in it", () => {
    const html = linePanel({
      into: "Decompile",
      from: "the merge",
      place: { total: 1, tasks: [{ name: "FUN_2", enteredAt: now - 7_000, maybeLastNote: Option.some("came back"), maybeDetail: Option.none() }] },
      extra: [],
      now,
    });
    expect(html).toContain("Queue into Decompile");
    expect(html).toContain("1 task waiting, oldest first");
    expect(html).toContain("1. FUN_2");
    expect(html).toContain("waiting 7 s");
    expect(html).toContain("Last note: came back");
  });
});
