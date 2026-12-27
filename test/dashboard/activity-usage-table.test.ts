import { expect, test } from "bun:test";
import type { ActivityModel } from "../../src/activity";
import { subscriptionUsageHtml, timeLeftText, windowUsage } from "../../dashboard/activity-usage-table";
import { nulls } from "../nulls";
import { nth } from "../present";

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
const htmlFor = (model: ActivityModel) => subscriptionUsageHtml({ choices, model, now });

test("only the selected subscription's limits appear, in provider order", () => {
  const html = htmlFor(claude);
  expect(html).toContain("Claude Max");
  expect(html).toContain("claude-opus-5-5");
  expect(html).not.toMatch(/ChatGPT Plus|Grok Premium|Copilot Pro|<table/);
  const meters = html.matchAll(/role="meter" aria-label="([^"]+)"[^>]*aria-valuenow="([^"]+)"/g);
  expect(Array.from(meters, (match) => ({ label: nth(match, 1), percent: nth(match, 2) }))).toEqual([
    { label: "5 hr used", percent: "72" },
    { label: "1 week used", percent: "41" },
    { label: "1 week Fable used", percent: "88" },
  ]);
  expect(html).toContain("Resets in 1h 40m · ");
  expect(html).toContain("Resets in 3d 6h · ");
  expect(html).toContain("Now: hour 4 of 5");
  expect(html).toContain("Now: day 4 of 7");
  expect(htmlFor(nth(choices, 1))).not.toContain("Claude Max");
});

test("subscriptions with the same plan use the connector or priority to distinguish them", () => {
  const studio = { ...claude, connector: "Studio", subscription: { id: 1, plan: "Claude Max" }, windows: [reading("weekly", 5, day)] };
  const accounts = [claude, studio];
  expect(subscriptionUsageHtml({ choices: accounts, model: claude, now })).toContain("Claude Max (Connector 0)");
  expect(subscriptionUsageHtml({ choices: accounts, model: studio, now })).toContain("Claude Max (Studio)");
  const another = { ...claude, subscription: { id: 1, plan: "Claude Max" } };
  expect(subscriptionUsageHtml({ choices: [claude, another], model: another, now })).toContain("Claude Max (Connector 0) · 2 of 2");
});

test("two models sharing a subscription each show its windows once", () => {
  const fable = { ...claude, name: "claude-fable-5-2" };
  for (const model of [claude, fable]) {
    const html = subscriptionUsageHtml({ choices: [claude, fable], model, now });
    expect(html).toContain(model.name);
    expect(html).not.toContain("Connector 0");
    expect([...html.matchAll(/class="usage-window"/g)]).toHaveLength(3);
    expect([...html.matchAll(/1 week Fable usage/g)]).toHaveLength(1);
  }
});

test("fill measures use and the tick measures elapsed time independently", () => {
  const html = htmlFor({ ...claude, windows: [reading("weekly", 67, 3.5 * day)] });
  expect(html).toContain('class="usage-fill" style="width:67%"');
  expect(html).toContain('class="usage-line" style="--elapsed:50%"');
  expect(html).toContain('class="usage-tick"');
  expect(html).toContain('class="usage-now">Now: day 4 of 7');
  expect(html).toContain('aria-valuetext="67% used"');
});

test.each([
  { window: "7d", left: 7 * day, caption: "Now: day 1 of 7" },
  { window: "weekly Fable", left: 4 * day, caption: "Now: day 4 of 7" },
  { window: "week", left: 1, caption: "Now: day 7 of 7" },
  { window: "5-hour", left: hour, caption: "Now: hour 5 of 5" },
  { window: "daily", left: 6 * hour, caption: "Now: hour 19 of 24" },
  { window: "90-minute", left: 15 * minute, caption: "Now: minute 76 of 90" },
])("$window with $left ms to go reads $caption", ({ window, left, caption }) => {
  expect(htmlFor({ ...claude, windows: [reading(window, 0, left)] })).toContain(caption);
});

test("unknown duration, missing reset or a reset outside the window has no time marker", () => {
  const windows = [
    reading("monthly", 54, day),
    reading("credits", 10, hour),
    reading("5h", 42, 6 * hour),
    { window: "weekly Opus", remainingPercent: 100 },
    { window: "weekly Fable", remainingPercent: 75, resetsAt: Number.MAX_VALUE },
  ];
  const html = htmlFor({ ...claude, windows });
  expect(html).not.toMatch(/usage-tick|usage-now|--elapsed|Invalid Date/);
  expect([...html.matchAll(/Reset time unknown/g)]).toHaveLength(2);
  expect(html).toContain("1 week Opus");
  expect(html).toContain("54%");
  expect(html).toContain("42%");
});

test("zero, exhaustion, a missing reading and a past reset stay distinct", () => {
  const known = htmlFor({ ...claude, windows: [reading("5h", 0, hour), reading("weekly", 100, hour)] });
  expect(known).toContain('aria-valuenow="0" aria-valuetext="0% used"');
  expect(known).toContain('aria-valuenow="100" aria-valuetext="100% used"');
  const unknown = htmlFor({ ...claude, windows: [{ window: "weekly", ...nulls("remainingPercent"), resetsAt: now + day }] });
  expect(unknown).toContain("Unknown");
  expect(unknown).toContain("Resets in 1d");
  expect(unknown).toContain("Now: day 7 of 7");
  expect(unknown).not.toMatch(/usage-fill|aria-valuenow/);
  const passed = htmlFor({ ...claude, windows: [reading("daily", 58, 0)] });
  expect(passed).toContain("Reset time passed");
  expect(passed).toContain("Unknown");
  expect(passed).not.toMatch(/58%|usage-fill|usage-tick|aria-valuenow/);
});

test("fractional use never rounds to an untouched or exhausted allowance", () => {
  expect([100 - 0.04, 0.04, 62.5, 100 - 76.6].map((remainingPercent) => windowUsage({ window: "5h", remainingPercent }, now).used)).toEqual([
    "<0.1%",
    ">99.9%",
    "37.5%",
    "76.6%",
  ]);
});

test("an unavailable reading and a connector reporting no limits give different messages", () => {
  expect(htmlFor({ ...claude, ...nulls("windows") })).toContain("Usage unavailable");
  expect(htmlFor({ ...claude, windows: [] })).toContain("No usage windows");
});

test("older reports show the selected connector and preserve missing reset times", () => {
  const older = { name: "claude-opus-5-5", icon: "", connector: "Personal", windows: [{ window: "7d", remainingPercent: 20 }] };
  const second = { ...older, windows: [{ window: "5h", remainingPercent: 90 }] };
  const html = subscriptionUsageHtml({ choices: [older, second], model: second, now });
  expect(html).toContain("Personal");
  expect(html).toContain("10%");
  expect(html).toContain("Reset time unknown");
  expect(html).not.toMatch(/80%|usage-tick/);
});

test("model, plan, connector and window names are escaped in text and meter labels", () => {
  const model = { ...claude, name: "<model>", connector: "Team <A>", subscription: { id: 0 }, windows: [reading('<b>"', 1, hour)] };
  const html = htmlFor(model);
  expect(html).toContain("Team &lt;A&gt;");
  expect(html).toContain("&lt;model&gt;");
  expect(html).toContain('aria-label="&lt;b&gt;&quot; used"');
  expect(html).not.toMatch(/<A>|<b>|<model>/);
  expect(htmlFor({ ...model, subscription: { id: 0, plan: "<plan>" } })).toContain("&lt;plan&gt;");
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
  expect(windowUsage({ window, remainingPercent: 100 }, now).window).toBe(text);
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
