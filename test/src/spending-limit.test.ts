import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { nulls } from "../nulls";
import { isValidSpendingLimit, judgeSpending, spendingHoldReason } from "../../src/spending-limit";

const limit = (value: number) => Option.some({ limit: value, setAt: 1 });
const reading = (used: number) => Option.some({ used, readAt: 2 });
const maybeFailed = Option.some({ error: "the usage endpoint answered 500", at: 3 });

describe("judgeSpending", () => {
  test.each([
    { name: "below the limit", used: 94, set: 95, holds: false },
    { name: "at the limit", used: 95, set: 95, holds: true },
    { name: "past the limit", used: 99.5, set: 95, holds: true },
    { name: "a limit of 0 with nothing spent", used: 0, set: 0, holds: true },
  ])("holds $holds $name", ({ used, set, holds }) => {
    expect(judgeSpending({ limit: limit(set), reading: reading(used), failedSince: Option.none() }).holds).toBe(holds);
  });

  test("holds nothing with no limit set", () => {
    expect(judgeSpending({ limit: Option.none(), reading: reading(1000), failedSince: Option.none() }).holds).toBe(false);
  });

  test("holds nothing before the first good reading, even with a read failed", () => {
    expect(judgeSpending({ limit: limit(0), reading: Option.none(), failedSince: maybeFailed })).toEqual({
      limit: { limit: 0, setAt: 1 },
      ...nulls("reading"),
      failedSince: { error: "the usage endpoint answered 500", at: 3 },
      holds: false,
    });
  });

  test("a read failed after a reading at the limit keeps the hold", () => {
    expect(judgeSpending({ limit: limit(95), reading: reading(96), failedSince: maybeFailed }).holds).toBe(true);
  });
});

describe("spendingHoldReason", () => {
  test("says the reading and the limit while it holds", () => {
    const state = judgeSpending({ limit: limit(95), reading: reading(96), failedSince: Option.none() });
    expect(spendingHoldReason(state)).toEqual(Option.some("the organization's spending is 96, at or past its spending limit of 95"));
  });

  test("says nothing while it holds nothing", () => {
    expect(spendingHoldReason(judgeSpending({ limit: limit(95), reading: reading(1), failedSince: Option.none() }))).toEqual(Option.none());
  });
});

describe("isValidSpendingLimit", () => {
  test.each([
    { name: "0", value: 0, valid: true },
    { name: "a fraction", value: 12.5, valid: true },
    { name: "a negative number", value: -1, valid: false },
    { name: "infinity", value: Number.POSITIVE_INFINITY, valid: false },
    { name: "NaN", value: Number.NaN, valid: false },
  ])("$name is $valid", ({ value, valid }) => {
    expect(isValidSpendingLimit(value)).toBe(valid);
  });
});
