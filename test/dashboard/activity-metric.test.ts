import { expect, test } from "bun:test";
import { Option } from "effect";
import type { ActivityStats, ActivityUsageStats } from "../../src/activity";
import { statistics, statisticLabel, timing, usageLine } from "../../dashboard/activity-readings";

const legacy = { total: 12, p50: 0, p90: 12, p99: 12 };
const stats: ActivityStats = { ...legacy, average: 3 };

test("Finished offers the mean and three percentiles for the same measurements", () => {
  expect(statistics.map(statisticLabel)).toEqual(["Average", "p50", "p90", "p99"]);
  expect(statistics.map((stat) => timing({ maybeStats: Option.some(stats), stat }))).toEqual(["Average: 3ms", "p50: 0ms", "p90: 12ms", "p99: 12ms"]);
  expect(timing({ maybeStats: Option.some({ ...stats, average: 0 }), stat: "average" })).toBe("Average: 0ms");
  expect(timing({ maybeStats: Option.none(), stat: "average" })).toBe("Average: Not measured");
});

test("each usage row retains its account and uses its own mean, including zero and tiny charges", () => {
  const usd = { provider: "Provider", model: "Model", unit: "usd", stats } as const;
  const percent = {
    ...usd,
    unit: "percent",
    subscription: "Long subscription name for the review team",
    window: "7d",
  } as const;
  const average = (row: ActivityUsageStats) => usageLine({ row, stat: "average" });
  expect(average(percent)).toEqual({
    model: "Provider · Model",
    account: "Long subscription name for the review team · 7d",
    amount: "Average: 3%",
  });
  expect(average({ ...percent, stats: legacy }).amount).toBe("Average: Unavailable");
  expect(average({ ...usd, stats: legacy }).amount).toBe("Average: Unavailable");
  expect(average({ ...usd, stats: { ...stats, average: 0 } }).amount).toBe("Average: $0.00");
  expect(average({ ...usd, stats: { ...stats, average: 0.0000001 } }).amount).toBe("Average: <$0.000001");
});
