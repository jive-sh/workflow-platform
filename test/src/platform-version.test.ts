import { expect, test } from "bun:test";
import { Option } from "effect";
import {
  runsOrganizationClassifierBesideLocalWriter,
  STATED_PLATFORM_VERSION_KEY,
  statedPlatformVersionOf,
  workflowVersionsOf,
} from "../../src/platform-version";

test("a worker states its platform version under the platform's own package name, beside its workflows' versions", () => {
  expect(STATED_PLATFORM_VERSION_KEY).toBe("@jive-sh/workflow-platform");
  const versions = { review: "1.0.0", [STATED_PLATFORM_VERSION_KEY]: "8.4.0" };
  expect(workflowVersionsOf(versions)).toEqual({ review: "1.0.0" });
  expect(statedPlatformVersionOf(versions)).toEqual(Option.some("8.4.0"));
  expect(statedPlatformVersionOf({ review: "1.0.0" })).toEqual(Option.none());
});

test.each([
  { stated: "8.4.0", runs: true },
  { stated: "8.4.1", runs: true },
  { stated: "8.10.0", runs: true },
  { stated: "9.0.0", runs: true },
  { stated: "8.4.0-preview-abc1234", runs: true },
  { stated: "8.3.9", runs: false },
  { stated: "8.1.1", runs: false },
  { stated: "7.9.9", runs: false },
  { stated: "8.4", runs: false },
  { stated: "next", runs: false },
  { stated: "", runs: false },
])("a worker that states $stated runs an organization's classifier beside its own writer: $runs", ({ stated, runs }) => {
  expect(runsOrganizationClassifierBesideLocalWriter(Option.some(stated))).toBe(runs);
});

test("a worker that states no version doesn't run an organization's classifier beside its own writer", () => {
  expect(runsOrganizationClassifierBesideLocalWriter(Option.none())).toBe(false);
});
