import { describe, expect, it } from 'bun:test';
import { lineLabel, percentOf, percentText, queueRows } from './dashboard/queue-lines';

const QUEUE = { queued: 30, done: 70 };
const row = (workflow: string, bucket: string, at: number, tasks: number) => ({ workflow, bucket, at, tasks });

describe("a workflow's tasks over time", () => {
  it('gives each status a line whose every point is its tasks over all the workflow had at that moment', () => {
    const [make] = queueRows({
      at: 400,
      workflows: [{ name: 'Make', queue: QUEUE }],
      history: [row('Make', 'queued', 100, 100), row('Make', 'done', 100, 0), row('Make', 'queued', 200, 60), row('Make', 'done', 200, 40), row('Make', 'done', 300, 50)],
    });
    expect(make!.total).toBe(100);
    const done = make!.lines.find((l) => l.status === 'done')!;
    expect(done.points).toEqual([
      { at: 100, tasks: 0, total: 100 }, { at: 200, tasks: 40, total: 100 },
      // Only `done` moved at 300: `queued` keeps its last count, so the total then is 110.
      { at: 300, tasks: 50, total: 110 },
      { at: 400, tasks: 70, total: 100 },
    ]);
    expect(done.points.map(percentOf).map((p) => Math.round(p))).toEqual([0, 40, 45, 70]);
  });

  it('starts where every recorded status has a count, so no early total leaves tasks out', () => {
    const [make] = queueRows({
      at: 400, workflows: [{ name: 'Make', queue: QUEUE }],
      history: [row('Make', 'done', 50, 10), row('Make', 'queued', 100, 90), row('Make', 'done', 200, 20)],
    });
    expect(make!.lines.find((l) => l.status === 'done')!.points.map((p) => p.at)).toEqual([100, 200, 400]);
  });

  it("reads only its own workflow's counts, and gives a workflow with no tasks no row", () => {
    const rows = queueRows({
      at: 400, workflows: [{ name: 'Make', queue: QUEUE }, { name: 'Ship', queue: null }],
      history: [row('Other', 'done', 100, 999), row('Make', 'retired', 100, 5)],
    });
    expect(rows.map((r) => r.workflow)).toEqual(['Make']);
    expect(rows[0]!.lines.map((l) => l.points)).toEqual([[{ at: 400, tasks: 30, total: 100 }], [{ at: 400, tasks: 70, total: 100 }]]);
  });
});

describe("a line's label", () => {
  it.each([
    { name: 'a share', at: { tasks: 2510, total: 7273 }, label: 'Decompile done 2,510 / 7,273 (35%)' },
    { name: 'none of its tasks', at: { tasks: 0, total: 7273 }, label: 'Decompile done 0 / 7,273 (0%)' },
    { name: 'a share that rounds to zero', at: { tasks: 1, total: 7273 }, label: 'Decompile done 1 / 7,273 (under 1%)' },
    { name: 'a workflow with no task', at: { tasks: 0, total: 0 }, label: 'Decompile done 0 / 0 (0%)' },
  ])('reads its tasks over its total, then the percent, for $name', ({ at, label }) => {
    expect(lineLabel({ workflow: 'Decompile', status: 'done' }, at)).toBe(label);
  });

  it('never writes a percent over 100 or under 0 for a count within its total', () => {
    expect(percentText({ tasks: 7273, total: 7273 })).toBe('100%');
  });
});
