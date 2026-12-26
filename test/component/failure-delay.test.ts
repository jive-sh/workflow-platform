import { expect, test } from "bun:test";
import { failureDelayMs } from "../../component/engine";

test("a step with no retries waits a minute after its first failure, doubling with each one in a row", () => {
  expect([1, 2, 3, 4, 5].map(failureDelayMs)).toEqual([60_000, 120_000, 240_000, 480_000, 960_000]);
});

test("the wait stops growing at half an hour", () => {
  expect(failureDelayMs(6)).toBe(30 * 60_000);
  expect(failureDelayMs(125)).toBe(30 * 60_000);
});

test("a gate failing every time, as Verification sources' did, is taken 5 times in its first 17 minutes, not 125", () => {
  let at = 0;
  let takes = 0;
  for (let failures = 1; at < 17 * 60_000; failures++) {
    takes += 1;
    at += failureDelayMs(failures);
  }
  expect(takes).toBe(5);
});
