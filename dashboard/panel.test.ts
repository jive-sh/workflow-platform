import { describe, expect, test } from "bun:test"
import { linePanel, stepPanel, type StepRun } from "./panel"

const now = Date.UTC(2026, 10, 28, 23, 0)
const run = (input: Partial<StepRun>): StepRun => ({
  taskName: "FUN_0045C350",
  call: 1,
  endedAt: now - 90_000,
  endState: "found something new",
  error: null,
  agent: "claude-opus",
  tokens: 55_064,
  costUsd: 0.07,
  transcripts: [{ name: "transcript.jsonl", href: "/files/abc/transcript.jsonl" }],
  ...input,
})

describe("a step's panel", () => {
  const panel = (runs: ReadonlyArray<StepRun>) =>
    stepPanel({
      name: "Learn from blocked",
      place: { total: 3, tasks: [{ name: "FUN_1", enteredAt: now - 13_000, lastNote: null, detail: "run by worker-5, try 1" }] },
      stats: { calls: 10, tokens: { input: 435_072, output: 17_671 }, timePerTaskMs: { median: 10_000, p90: 11_000 }, endStates: [{ end: "nothing new", runs: 5 }], over: "all runs so far" },
      now,
      extra: ["Can use: agents."],
      runs: { runs, from: "The step's latest runs that have finished, newest first." },
    })

  test("lists its tasks, the rest counted, with its access and stats", () => {
    const html = panel([])
    expect(html).toContain("3 tasks in this step")
    expect(html).toContain("running 13 s")
    expect(html).toContain("and 2 more, in queue order")
    expect(html).toContain("Can use: agents.")
    expect(html).toContain("452,743 tokens (435,072 in, 17,671 out)")
    expect(html).toContain("nothing new: 5 runs")
    expect(html).toContain("No finished run yet.")
  })

  test("lists each finished run with its end state, agent, tokens, cost and a link to its transcript", () => {
    const html = panel([run({})])
    expect(html).toContain("FUN_0045C350, try 1")
    expect(html).toContain("1 min 30 s ago")
    expect(html).toContain('ended "found something new"; agent: claude-opus; 55,064 tokens, $0.07')
    expect(html).toContain('<a href="/files/abc/transcript.jsonl" target="_blank" rel="noopener">Open transcript (transcript.jsonl)</a>')
  })

  test("says why a run failed, when a code step spends nothing, and when a transcript can't be opened from the page", () => {
    const html = panel([run({ error: "lease expired", endState: null, agent: null, tokens: null, costUsd: null, transcripts: [{ name: "transcript.jsonl", href: null }] })])
    expect(html).toContain("failed: lease expired; agent: not recorded; no agent, so no tokens or cost")
    expect(html).toContain("Transcript (transcript.jsonl): not reachable from this page")
    expect(html).not.toContain("<a ")
  })

  test("escapes what tasks and notes say", () => {
    const html = stepPanel({ name: "<Step>", place: { total: 1, tasks: [{ name: "a", enteredAt: now, lastNote: "<script>" }] }, stats: undefined, now })
    expect(html).toContain("Step: &lt;Step&gt;")
    expect(html).toContain("Last note: &lt;script&gt;")
    expect(html).not.toContain("<script>")
  })
})

describe("a line's panel", () => {
  test("lists the queue oldest first with each task's place in it", () => {
    const html = linePanel({ into: "Decompile", from: "the merge", place: { total: 1, tasks: [{ name: "FUN_2", enteredAt: now - 7_000, lastNote: "came back" }] }, now })
    expect(html).toContain("Queue into Decompile")
    expect(html).toContain("1 task waiting, oldest first")
    expect(html).toContain("1. FUN_2")
    expect(html).toContain("waiting 7 s")
    expect(html).toContain("Last note: came back")
  })
})
