import { expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import type { ActivityModel } from "../src/activity";
import { subscriptionUsage, timeLeftText, usageTableHtml, windowText } from "./activity-usage-table";
import { nulls } from "../src/testing/nulls";
import { nth } from "../src/testing/present";

const now = Date.UTC(2026, 11, 25, 11, 54);
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const reading = (window: string, used: number, left: number) => ({ window, remainingPercent: 100 - used, resetsAt: now + left });
const model = (id: number, plan: string, windows: ReturnType<typeof reading>[], name = "model-" + id): ActivityModel => ({
  name,
  icon: "",
  connector: "Connector " + id,
  windows,
  subscription: { id, plan },
});

const claude = model(
  0,
  "Claude Max",
  [reading("5-hour", 72, hour + 40 * minute), reading("weekly", 41, 3 * day + 6 * hour), reading("weekly Fable", 88, 3 * day + 6 * hour)],
  "claude-opus-5-5",
);
const choices = [
  claude,
  model(1, "ChatGPT Plus", [reading("5-hour", 15, 4 * hour + 10 * minute), reading("weekly", 63, 5 * day + 2 * hour)]),
  model(2, "Grok Premium", [reading("weekly", 30, 2 * day + 9 * hour)]),
  model(3, "Copilot Pro", [reading("monthly", 54, 7 * day)]),
];
/** Rows as read across, with the subscription's cell filled only where it is drawn. */
const rows = (models: readonly ActivityModel[]) =>
  usageTableHtml({ choices: models, now })
    .split("<tr>")
    .slice(1)
    .map((row) => Array.from(row.matchAll(/<t[hd][^>]*>([^<]*(?:&lt;)?[^<]*)<\/t[hd]>/g), (cell) => nth(cell, 1)));

test("each subscription is named once above its usage windows, in the group's order", () => {
  expect(rows(choices)).toEqual([
    ["Subscription", "Window", "Used", "Resets"],
    ["Claude Max", "5 hr", "72%", "1h 40m"],
    ["1 week", "41%", "3d 6h"],
    ["1 week Fable", "88%", "3d 6h"],
    ["ChatGPT Plus", "5 hr", "15%", "4h 10m"],
    ["1 week", "63%", "5d 2h"],
    ["Grok Premium", "1 week", "30%", "2d 9h"],
    ["Copilot Pro", "1 month", "54%", "7d"],
  ]);
  const html = usageTableHtml({ choices, now });
  expect(Option.getOrThrow(Option.fromNullOr(html.match(/<tbody>/g)))).toHaveLength(4);
  expect(html).toContain('<th scope="rowgroup" rowspan="3">Claude Max</th>');
  expect(rows([nth(choices, 1), claude]).map(Arr.head)).toEqual(
    ["Subscription", "ChatGPT Plus", "1 week", "Claude Max", "1 week", "1 week Fable"].map(Option.some),
  );
});

test("models on one subscription share its rows, and two accounts on the same plan stay apart", () => {
  expect(rows([claude, { ...claude, name: "claude-fable-5-2" }])).toHaveLength(4);
  const studio = { ...claude, connector: "Studio", subscription: { id: 1, plan: "Claude Max" }, windows: [reading("weekly", 5, day)] };
  expect(subscriptionUsage({ choices: [claude, studio], now }).map(({ name, windows }) => ({ name, windows: windows.length }))).toEqual([
    { name: "Claude Max (Connector 0)", windows: 3 },
    { name: "Claude Max (Studio)", windows: 1 },
  ]);
});

test("zero, a missing reading and a reset that has passed are worded differently", () => {
  const windows = [
    reading("5-hour", 0, hour),
    reading("weekly", 100, hour),
    { window: "monthly", ...nulls("remainingPercent"), resetsAt: now + day },
    reading("daily", 0, 0),
    { window: "weekly Opus", remainingPercent: 100 },
  ];
  expect(rows([{ ...claude, windows }]).slice(1)).toEqual([
    ["Claude Max", "5 hr", "0%", "1h"],
    ["1 week", "100%", "1h"],
    ["1 month", "Unknown", "1d"],
    ["1 day", "Unknown", "Passed"],
    ["1 week Opus", "0%", "Unknown"],
  ]);
  const used = [100 - 0.04, 0.04, 62.5, 100 - 76.6].map((remainingPercent) => ({ window: "5h", remainingPercent, resetsAt: now + hour }));
  expect(nth(subscriptionUsage({ choices: [{ ...claude, windows: used }], now }), 0).windows.map((row) => row.used)).toEqual([
    "<0.1%",
    ">99.9%",
    "37.5%",
    "76.6%",
  ]);
});

test("a subscription with no readings says why, without inventing an account for an unbound model", () => {
  const { subscription: _, connector: __, ...unbound } = claude;
  expect(
    rows([
      { ...claude, ...nulls("windows") },
      { ...nth(choices, 1), windows: [] },
      { ...unbound, ...nulls("windows") },
    ]).slice(1),
  ).toEqual([
    ["Claude Max", "Usage unavailable"],
    ["ChatGPT Plus", "No usage windows"],
    ["claude-opus-5-5", "Subscription unavailable"],
  ]);
});

test("an older report uses its connector names and has no reset times", () => {
  const older = {
    name: "claude-opus-5-5",
    icon: "",
    connector: "Personal",
    windows: [
      { window: "5h", remainingPercent: 0 },
      { window: "7d", remainingPercent: 20 },
    ],
  };
  const second = { ...older, windows: [{ window: "5h", remainingPercent: 90 }] };
  expect(rows([older, { ...older, name: "claude-fable-5-2" }, second]).slice(1)).toEqual([
    ["Personal", "5 hr", "100%", "Unknown"],
    ["1 week", "80%", "Unknown"],
    ["Personal", "5 hr", "10%", "Unknown"],
  ]);
});

test("labels from a connector are escaped", () => {
  const html = usageTableHtml({ choices: [{ ...claude, connector: "Team <A>", subscription: { id: 0 }, windows: [reading("<b>", 1, hour)] }], now });
  expect(html).toContain("Team &lt;A&gt;");
  expect(html).not.toMatch(/<A>|<b>/);
});

test.each([
  { window: "5h", text: "5 hr" },
  { window: "5-hour", text: "5 hr" },
  { window: "7d", text: "1 week" },
  { window: "7-day", text: "1 week" },
  { window: "Weekly", text: "1 week" },
  { window: "week", text: "1 week" },
  { window: "monthly Opus", text: "1 month Opus" },
  { window: "30-day", text: "30 day" },
  { window: "90-minute", text: "90 min" },
  { window: "limit", text: "limit" },
  { window: "Credits", text: "Credits" },
])("the window $window reads $text", ({ window, text }) => {
  expect(windowText(window)).toBe(text);
});

test.each([
  { ms: 20_000, text: "<1m" },
  { ms: minute, text: "1m" },
  { ms: 59.6 * minute, text: "1h" },
  { ms: hour + 40 * minute - 900, text: "1h 40m" },
  { ms: day - 1, text: "1d" },
  { ms: 7 * day, text: "7d" },
  { ms: 3 * day + 5.7 * hour, text: "3d 6h" },
])("$ms ms left reads $text", ({ ms, text }) => {
  expect(timeLeftText(ms)).toBe(text);
});
