import { expect, test } from "bun:test";
import { Option } from "effect";
import { findStartHold, HELD_STEP_RETRY_MS, KEPT_OUTPUT_CHARACTERS, keptOutputOf, type LaunchEnd } from "../../src/compute/start-failures";

const assignment = { step: "render", identity: "current", platformVersion: "6.3.0" };
const FAILED = { result: "failed", beforeTask: true, identity: "current", platformVersion: "6.3.0" };

/** An ended launch of `render` that failed before taking a task, unless `change` says otherwise. */
const ended = (endedAt: number, change: typeof FAILED = FAILED): LaunchEnd => {
  const { result, beforeTask, identity, platformVersion } = change;
  return {
    step: "render",
    endedAt,
    result,
    endedBeforeTask: beforeTask,
    assignment: {
      mount: "computeDigitalOcean",
      module: "reports/workflows",
      machine: { image: "i", command: ["c"], cpus: 1, memoryGib: 1, timeoutSeconds: 1, network: { kind: "none" }, filesystems: [] },
      identity,
      platformVersion,
    },
  };
};

test.each([
  { name: "two failures", rows: [ended(1000), ended(900)], held: false },
  { name: "three failures in a row", rows: [ended(1000), ended(900), ended(800)], held: true },
  {
    name: "three failures broken by a machine that took a task",
    rows: [ended(1000), ended(900), ended(850, { ...FAILED, beforeTask: false }), ended(800)],
    held: false,
  },
  {
    name: "three failures broken by a machine that exited cleanly",
    rows: [ended(1000), ended(900), ended(850, { ...FAILED, result: "succeeded", beforeTask: false }), ended(800)],
    held: false,
  },
  { name: "three failures, one of an older fingerprint", rows: [ended(1000), ended(900), ended(800, { ...FAILED, identity: "older" })], held: false },
  {
    name: "three failures, one under another platform version",
    rows: [ended(1000), ended(900), ended(800, { ...FAILED, platformVersion: "6.2.0" })],
    held: false,
  },
  {
    name: "three failures around a launch the connector never started",
    rows: [ended(1000), ended(950, { ...FAILED, result: "not started: unavailable", beforeTask: false }), ended(900), ended(800)],
    held: true,
  },
])("a step is held after $name: $held", ({ rows, held }) => {
  expect(findStartHold(rows, assignment)).toEqual(held ? Option.some({ failures: 3, nextTryAt: 1000 + HELD_STEP_RETRY_MS }) : Option.none());
});

test("the kept output is the end of it, with every session token removed, even one the cut would have split", () => {
  const token = "jive_org_0123456789abcdef";
  const output = `${token}\n${"x".repeat(KEPT_OUTPUT_CHARACTERS - 10)}${token}\nend`;
  const kept = Option.getOrThrow(keptOutputOf(output));
  expect(kept).not.toContain("jive_org_");
  expect(kept.length).toBeLessThanOrEqual(KEPT_OUTPUT_CHARACTERS);
  expect(kept).toEndWith("[session token removed]\nend");
  expect(keptOutputOf("  \n")).toEqual(Option.none());
});
