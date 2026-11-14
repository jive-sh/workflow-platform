/** The dashboard's figures: how a step's records become its cost, how a workflow's costs add up, and how times read. */
import { expect, test } from 'bun:test';
import { compact, duration, localTime } from './dashboard/format';
import type { StepRunRow } from './storage/step-records';
import { costOf, endingsOf, runCostsOf, yieldOf } from './views/workflows-view';
import { standardReason } from './reasons';

const row = (r: Partial<StepRunRow>): StepRunRow => ({
  workflow: 'W', run: 'r1', step: 'Pick', agent: 0, calls: 1, open: 0, failed: 0, ms: 1000, fresh: 0, cache_write: 0, cache_read: 0, output: 0,
  compiles: 0, subject: null, requests: 0, no_usage_since: null, cpu_seconds: 0, files_written: 0, peak_memory_mb: 0, ...r,
});

test("a step's cost adds its rows: calls, time, tokens fresh and cached, CPU, and each item once", () => {
  expect(costOf([])).toBeNull();
  expect(costOf([
    row({ calls: 2, failed: 1, ms: 1500, fresh: 10, cache_write: 5, cache_read: 100, output: 7, cpu_seconds: 0.5, subject: '0xA' }),
    row({ run: 'r2', ms: 500, fresh: 1, output: 3, cpu_seconds: 1.5, compiles: 2, subject: '0xa' }),
    row({ run: 'r3', open: 1, subject: '0xB' }),
  ])).toEqual({ calls: 4, failed: 1, open: 1, seconds: 3, inputTokens: 116, outputTokens: 10, cpuSeconds: 2, compiles: 2, items: 2 });
});

test.each([
  { name: 'seconds', seconds: 42.4, text: '42 s' },
  { name: 'minutes', seconds: 185, text: '3 min 5 s' },
  { name: 'hours', seconds: 7440, text: '2 h 4 min' },
])('a duration in $name reads "$text"', ({ seconds, text }) => {
  expect(duration(seconds)).toBe(text);
});

test('a count past 10,000 is written short', () => {
  expect([compact(9812), compact(48_200), compact(3_120_000)]).toEqual(['9,812', '48k', '3.1M']);
});

test('a time not today carries its date', () => {
  const now = Date.UTC(2026, 10, 12, 12) / 1000;
  expect(localTime(now - 3 * 86400, now)).toContain(',');
  expect(localTime(now - 60, now)).not.toContain(',');
});

test("a step's reason is the result's own words, else what it found, else that it succeeded", () => {
  expect(standardReason('nothing to pick')).toBe('nothing to pick');
  expect(standardReason({ va: 1, outcome: 'parked' })).toBe('parked');
  expect(standardReason({ why: 'a run took it', outcome: 'skipped' })).toBe('a run took it');
  expect(standardReason({ _tag: 'None' })).toBe('found nothing');
  expect(standardReason(null)).toBe('found nothing');
  expect(standardReason(42)).toBe('succeeded');
  expect(standardReason(`first line\nsecond`)).toBe('first line');
});

test("a step's endings count its records by outcome and reason, commonest first, the rest as one", () => {
  const r = (outcome: string | null, reason: string | null) => ({ outcome, reason });
  const records = [
    r('success', 'parked'), r('success', 'parked'), r('success', 'decompiled'), r('failure', 'a compile timed out'),
    r(null, null), r('success', 'cleared'), r('interrupted', 'interrupted'),
  ];
  expect(endingsOf(records)).toEqual([
    { outcome: 'success', reason: 'parked', records: 2 },
    { outcome: 'failure', reason: 'a compile timed out', records: 1 },
    { outcome: 'success', reason: 'cleared', records: 1 },
    { outcome: 'success', reason: 'decompiled', records: 1 },
    { outcome: 'other', reason: '2 other endings', records: 2 },
  ]);
});

test('a yield divides what finished by runs, by million tokens and by compiles, and none where there is nothing to divide by', () => {
  expect(yieldOf({ runs: 4, finished: 2, tokens: 500_000, compiles: 10 })).toMatchObject({ perRun: 0.5, perMillionTokens: 4, perCompile: 0.2 });
  expect(yieldOf({ runs: 0, finished: 0, tokens: 0, compiles: 0 })).toMatchObject({ perRun: null, perMillionTokens: null, perCompile: null });
});

test("a run's cost is the median of the workflow's ended runs, figure by figure, and its costliest by CPU", () => {
  const cost = (run: string, cpuSeconds: number, going = false) => ({ workflow: 'W', run, started: 0, seconds: cpuSeconds * 2, tokens: 100, cpuSeconds, childCpuSeconds: cpuSeconds / 2, compiles: 1, peakMemoryMb: 0, going });
  expect(runCostsOf([])).toEqual({ runs: 0, median: null, costliest: null });
  const c = runCostsOf([cost('a', 1), cost('b', 3), cost('c', 10), cost('d', 99, true)]);
  expect(c.runs).toBe(3);
  expect(c.median).toEqual({ seconds: 6, tokens: 100, cpuSeconds: 3, childCpuSeconds: 1.5, compiles: 1 });
  expect(c.costliest?.run).toBe('c');
});
