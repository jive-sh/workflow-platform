/**
 * THE TASK RULES (`tasks.ts`), on a store of their own: a status read from a task's notes, the queue first in first out with
 * the reorder call its one escape hatch, the blocking a Pick's step runs, and the two kinds of list a workflow declares.
 */
import { Database } from 'bun:sqlite';
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import { makePickWakes } from './pick-wakes';
import type { EngineRecords } from './storage/engine-records';
import { sqliteStore } from './storage/sqlite-store';
import { describeFailure } from './failure';
import { OutsideServiceUnavailable } from './outside-failure';
import { BLOCK_AFTER_TRIES, BLOCKED_FLIPPING, BLOCKED_NOTHING_NEW, blockedAfterTries, blockedReasons, inPickOrder, makeTasks, notesText, queueOrder, statusCounts, STOOD_DOWN_OUTCOME, TASK_STATUSES, UNBLOCKED_FEWER_TRIES, type PendingWork, type TaskRef } from './tasks';

const scratch = path.join(import.meta.dir, '..', '.scratch', `tasks-${process.pid}`);
fs.mkdirSync(scratch, { recursive: true });
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);
const WORKFLOW = 'Make';
const task = (item: string): TaskRef => ({ workflow: WORKFLOW, item });
const BY = { workflow: 'Check', run: 'c1', step: 'Compare' };
const lines = (...items: ReadonlyArray<string>): PendingWork => ({ lines: [{ label: 'to make', items }], waits: [] });

/** A platform's tasks on a new file, with the runs going now set by the test. */
const fresh = () => {
  const file = path.join(scratch, `${crypto.randomUUID()}.db`);
  const store = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } });
  const going: Array<{ readonly workflow: string; readonly run: string; readonly item: string }> = [];
  const engine: EngineRecords = {
    unfinishedRuns: () => Effect.succeed(going.map((g) => ({ workflow: g.workflow, run: g.run }))),
    runsOldestFirst: (workflows) => Effect.succeed(going.filter((g) => workflows.includes(g.workflow)).map((g) => g.run)),
    runningRuns: (workflow) => Effect.succeed(going.filter((g) => g.workflow === workflow).length),
  };
  const stepRecords = { ...store.stepRecords, subjectOfRun: (id: string) => Effect.succeed(going.find((g) => g.run === id)?.item ?? null) };
  const texts = new Map<string, string>();
  const tasks = makeTasks({
    store: store.tasks, engine, stepRecords, wakes: makePickWakes(),
    texts: { write: (text) => { const sha = Bun.hash(text).toString(16); texts.set(sha, text); return sha; }, read: (sha) => texts.get(sha) ?? '' },
  });
  let runs = 0;
  /** One run of the workflow on an item ending: its outcome, on its task. */
  const ended = (item: string, r: { readonly outcome?: string; readonly finished?: boolean; readonly inputs?: string; readonly blocked?: string }) => run(tasks.appendOutcome({
    workflow: WORKFLOW, run: `r${runs += 1}`, subject: item, outcome: r.outcome ?? (r.finished === true ? 'passed' : 'not yet'), finished: r.finished === true, inputs: r.inputs ?? null, blocked: r.blocked ?? null,
  }));
  const listed = (work: PendingWork, options?: { readonly everyItem?: boolean; readonly readAt?: number }) =>
    run(tasks.recordListing({ workflow: WORKFLOW, work, everyItem: options?.everyItem === true, ...(options?.readAt === undefined ? {} : { readAt: options.readAt }) }));
  const statuses = async () => Object.fromEntries((await run(tasks.taskSummaries({ workflow: WORKFLOW }))).map((t) => [t.ref.item, t.status]));
  const queue = async () => queueOrder(await run(tasks.taskSummaries({ workflow: WORKFLOW }))).map((t) => t.ref.item);
  const settle = () => run(tasks.settleQueue({ workflow: WORKFLOW, by: { workflow: WORKFLOW, run: 'pick', step: 'Pick' } }));
  return { tasks, going, ended, listed, statuses, queue, settle, file, store };
};

let p = fresh();
beforeEach(() => { p = fresh(); });

describe('a task has one of four statuses, read from its notes', () => {
  it('is queued when its workflow lists it, in progress while a run is on it, and done only when its final check passed', async () => {
    await p.listed(lines('a', 'b', 'c'));
    p.going.push({ workflow: WORKFLOW, run: 'r-b', item: 'b' });
    await p.ended('c', { finished: true });
    expect(await p.statuses()).toEqual({ a: 'queued', b: 'in progress', c: 'done' });
  });

  it('goes back to queued after a run that did not pass, and a run that stood down changes nothing', async () => {
    await p.listed(lines('a'));
    await p.ended('a', { finished: true });
    await p.ended('a', { outcome: STOOD_DOWN_OUTCOME });
    expect(await p.statuses()).toEqual({ a: 'done' });
    await p.ended('a', {});
    expect(await p.statuses()).toEqual({ a: 'queued' });
  });

  it('is blocked when a step blocks it, with the reason in words, until a step or a person returns it to the queue', async () => {
    await p.listed(lines('a'));
    await run(p.tasks.block({ task: task('a'), by: BY, why: 'its source names a callee no record holds' }));
    const [blocked] = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    expect({ status: blocked!.status, why: blocked!.why }).toEqual({ status: 'blocked', why: 'its source names a callee no record holds' });
    await run(p.tasks.requeue({ task: task('a'), by: BY, why: 'the record holds it now' }));
    expect(await p.statuses()).toEqual({ a: 'queued' });
  });

  it("is blocked by its run's own step, when the run's outcome says so", async () => {
    await p.listed(lines('a'));
    await p.ended('a', { blocked: 'nothing left to try' });
    const [blocked] = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    expect({ status: blocked!.status, why: blocked!.why }).toEqual({ status: 'blocked', why: 'nothing left to try' });
  });

  it('is blocked, with its list\'s reason, while its list names it as one no run should start on', async () => {
    await p.listed({ lines: [{ label: 'to make', items: ['a'] }], waits: [{ on: 'the parts list', label: 'a part it needs has no name yet', items: ['b'] }] });
    const b = (await run(p.tasks.taskSummaries({ workflow: WORKFLOW }))).find((t) => t.ref.item === 'b')!;
    expect({ status: b.status, why: b.why }).toEqual({ status: 'blocked', why: 'a part it needs has no name yet' });
    await p.listed(lines('a', 'b'));
    expect(await p.statuses()).toEqual({ a: 'queued', b: 'queued' });
  });

  it('counts every status, a zero as much as any other, so the four add up to its tasks', async () => {
    await p.listed(lines('a', 'b', 'c', 'd', 'e'));
    p.going.push({ workflow: WORKFLOW, run: 'r-b', item: 'b' });
    await run(p.tasks.block({ task: task('c'), by: BY, why: 'held' }));
    await p.ended('d', { finished: true });
    const all = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    const counts = statusCounts(all);
    expect(counts).toEqual({ queued: 2, 'in progress': 1, blocked: 1, done: 1 });
    expect(TASK_STATUSES.reduce((sum, s) => sum + counts[s], 0)).toBe(all.length);
  });

  it('reads the kinds written before 2026-11-19 as what they did', async () => {
    // Written straight to a store, as the code before wrote them.
    const file = path.join(scratch, `${crypto.randomUUID()}.db`);
    const old = sqliteStore({ file: () => file, processes: { thisProcess: () => ({ pid: process.pid, startedAt: 0 }), isAlive: () => true } });
    await run(old.tasks.recordListing({ workflow: WORKFLOW, listed: ['a', 'b', 'c', 'd'].map((item) => ({ item, listed: { kind: 'line', label: 'to make' } })), everyItem: false, readAt: 0, by: BY }));
    await run(old.tasks.append([
      { task: task('a'), by: BY, kind: 'held', why: 'undone and redone' },
      { task: task('b'), by: BY, kind: 'held', why: 'undone and redone' }, { task: task('b'), by: BY, kind: 'released', why: 'by hand' },
      { task: task('c'), by: BY, kind: 'waits on', why: 'needs d first', about: task('d') },
      { task: task('d'), by: BY, kind: 'outcome', why: 'passed', finished: true }, { task: task('d'), by: BY, kind: 'new input', why: 'a new source' },
    ]));
    expect(Object.fromEntries((await run(old.tasks.statesOf(WORKFLOW))).map((s) => [s.ref.item, s.status]))).toEqual({ a: 'blocked', b: 'queued', c: 'blocked', d: 'queued' });
  });
});

describe('the queue is first in, first out, with one escape hatch', () => {
  it('takes tasks in the order they entered it, and a task a run gives back joins the back', async () => {
    await p.listed(lines('a', 'b', 'c'));
    expect(await p.queue()).toEqual(['a', 'b', 'c']);
    await p.ended('a', {});
    expect(await p.queue()).toEqual(['b', 'c', 'a']);
  });

  it('puts a task returned to the queue at the back, done or not', async () => {
    await p.listed(lines('a', 'b', 'c'));
    await p.ended('a', { finished: true });
    await run(p.tasks.requeue({ task: task('a'), by: BY, why: 'a whole-program check found a difference in it' }));
    expect(await p.queue()).toEqual(['b', 'c', 'a']);
  });

  it('moves the tasks the reorder call names to the front, in the order given, ahead of those moved before', async () => {
    await p.listed(lines('a', 'b', 'c', 'd', 'e'));
    expect(await run(p.tasks.moveToFront({ workflow: WORKFLOW, items: ['d', 'b', 'not a task'], by: BY, why: 'proven already: straight to the byte check' })))
      .toEqual({ moved: ['d', 'b'], notItsTasks: ['not a task'] });
    expect(await p.queue()).toEqual(['d', 'b', 'a', 'c', 'e']);
    await run(p.tasks.moveToFront({ workflow: WORKFLOW, items: ['e'], by: BY, why: 'first of all' }));
    expect(await p.queue()).toEqual(['e', 'd', 'b', 'a', 'c']);
    // Named, never made: an item that is no task of the workflow stays none.
    expect(Object.keys(await p.statuses())).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('keeps a moved task at the front only until a run takes it', async () => {
    await p.listed(lines('a', 'b', 'c'));
    await run(p.tasks.moveToFront({ workflow: WORKFLOW, items: ['c'], by: BY, why: 'first' }));
    await p.ended('c', {});
    expect(await p.queue()).toEqual(['a', 'b', 'c']);
  });
});

describe('blocking is the logic of the step that picks', () => {
  it(`blocks a task after ${BLOCK_AFTER_TRIES} failed tries, and a page's count alone blocks nothing`, async () => {
    await p.listed(lines('a', 'b'));
    for (let i = 0; i < BLOCK_AFTER_TRIES; i += 1) await p.ended('a', {});
    expect(await p.statuses()).toEqual({ a: 'queued', b: 'queued' });
    const settled = await p.settle();
    expect(settled.find((t) => t.ref.item === 'a')).toMatchObject({ status: 'blocked', why: blockedAfterTries(BLOCK_AFTER_TRIES) });
    expect(await p.statuses()).toEqual({ a: 'blocked', b: 'queued' });
    // Settled again, it writes nothing more.
    const notes = (await run(p.tasks.taskNotes(task('a')))).length;
    await p.settle();
    expect((await run(p.tasks.taskNotes(task('a')))).length).toBe(notes);
  });

  it('counts tries again once a step or a person returns the task, and never counts a run that stood down', async () => {
    await p.listed(lines('a'));
    for (let i = 0; i < BLOCK_AFTER_TRIES - 1; i += 1) await p.ended('a', {});
    await p.ended('a', { outcome: STOOD_DOWN_OUTCOME });
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'queued' });
    await p.ended('a', {});
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'blocked' });
    await run(p.tasks.requeue({ task: task('a'), by: BY, why: 'a new source for it' }));
    await p.ended('a', {});
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'queued' });
  });

  it('never counts a run an outside service failed, so a task with 9 tries and 2 such runs gets a tenth', async () => {
    await p.listed(lines('a'));
    for (let i = 0; i < BLOCK_AFTER_TRIES - 1; i += 1) await p.ended('a', {});
    // As skill-sync's skill refinement workflow recorded them before `OutsideServiceUnavailable` existed, and as it is now.
    await p.ended('a', { outcome: "failed: WriterError: reason=claude failed: You've hit your weekly limit · resets 6am (UTC)" });
    await p.ended('a', { outcome: `failed: ${describeFailure(new OutsideServiceUnavailable({ service: 'claude', reason: 'usage limit' }))}` });
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'queued' });
    const [a] = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    expect(a!.tries).toBe(BLOCK_AFTER_TRIES - 1);
    await p.ended('a', {});
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'blocked' });
  });

  it('returns a task blocked for its failed tries once fewer count, and blocks it again on its next failed try', async () => {
    // skill-sync's blockers-as-own-threads, 2026-11-28: blocked for 11 failed tries by 0.6.1, 2 of them weekly limits.
    await p.listed(lines('a'));
    for (let i = 0; i < BLOCK_AFTER_TRIES - 1; i += 1) await p.ended('a', {});
    await p.ended('a', { outcome: "failed: WriterError: reason=claude failed: You've hit your weekly limit · resets 6am (UTC)" });
    await p.ended('a', { outcome: "failed: WriterError: reason=claude failed: You've hit your weekly limit · resets 6am (UTC)" });
    await run(p.tasks.block({ task: task('a'), by: BY, why: blockedAfterTries(BLOCK_AFTER_TRIES + 1) }));
    const settled = await p.settle();
    expect(settled.find((t) => t.ref.item === 'a')).toMatchObject({ status: 'queued', why: UNBLOCKED_FEWER_TRIES });
    expect(await p.statuses()).toEqual({ a: 'queued' });
    await p.ended('a', {});
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'blocked' });
  });

  it('keeps a task blocked for its failed tries while that many still count', async () => {
    await p.listed(lines('a'));
    for (let i = 0; i < BLOCK_AFTER_TRIES; i += 1) await p.ended('a', {});
    await p.settle();
    await p.settle();
    expect(await p.statuses()).toEqual({ a: 'blocked' });
  });

  it('blocks a task nothing new has reached since its last failed try, and returns it when something has', async () => {
    await p.listed(lines('a', 'b'));
    await p.ended('a', { inputs: 'v1' });
    p.tasks.recordTaskInputs(WORKFLOW, new Map([['a', { fingerprint: 'v1' }], ['b', { fingerprint: 'v1' }]]));
    await p.settle();
    const a = (await run(p.tasks.taskSummaries({ workflow: WORKFLOW }))).find((t) => t.ref.item === 'a')!;
    expect({ status: a.status, why: a.why }).toEqual({ status: 'blocked', why: BLOCKED_NOTHING_NEW });
    // A task never tried is not blocked for it.
    expect((await p.statuses())["b"]).toBe('queued');
    p.tasks.recordTaskInputs(WORKFLOW, new Map([['a', { fingerprint: 'v2' }]]));
    await p.settle();
    expect(await p.queue()).toEqual(['b', 'a']);
  });

  it('keeps the count of failed tries across a block for nothing new', async () => {
    await p.listed(lines('a'));
    for (let i = 0; i < BLOCK_AFTER_TRIES; i += 1) {
      await p.ended('a', { inputs: `v${i}` });
      p.tasks.recordTaskInputs(WORKFLOW, new Map([['a', { fingerprint: `v${i}` }]]));
      await p.settle();
      p.tasks.recordTaskInputs(WORKFLOW, new Map([['a', { fingerprint: `v${i + 1}` }]]));
      await p.settle();
    }
    const [a] = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    expect({ status: a!.status, why: a!.why }).toEqual({ status: 'blocked', why: blockedAfterTries(BLOCK_AFTER_TRIES) });
  });

  it('blocks a task whose text keeps flipping between two versions', async () => {
    await p.listed(lines('a'));
    for (const [before, after] of [['A', 'B'], ['B', 'A'], ['A', 'B'], ['B', 'A']] as const) {
      await run(p.tasks.appendTaskNote({ task: task('a'), by: BY, kind: 'edit', why: 'changed', change: { before, after, flags: '' } }));
    }
    await p.settle();
    const [a] = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    expect({ status: a!.status, why: a!.why }).toEqual({ status: 'blocked', why: BLOCKED_FLIPPING });
  });

  it('blocks a task on another until that one is done, then returns it to its queue', async () => {
    await p.listed(lines('a', 'b'));
    await run(p.tasks.reopen({ task: task('b'), waiting: task('a'), by: BY, why: 'b must change first' }));
    const a = (await run(p.tasks.taskSummaries({ workflow: WORKFLOW }))).find((t) => t.ref.item === 'a')!;
    expect({ status: a.status, why: a.why }).toEqual({ status: 'blocked', why: 'waits on Make b: b must change first' });
    await p.ended('b', {});
    expect((await p.statuses())["a"]).toBe('blocked');
    await p.ended('b', { finished: true });
    expect(await p.statuses()).toEqual({ a: 'queued', b: 'done' });
  });

  it("orders a Pick's own candidates by the queue, none blocked or in progress", async () => {
    await p.listed(lines('a', 'b', 'c', 'd'));
    await run(p.tasks.block({ task: task('a'), by: BY, why: 'held' }));
    p.going.push({ workflow: WORKFLOW, run: 'r-b', item: 'b' });
    await p.ended('c', {});
    const tasks = await run(p.tasks.taskSummaries({ workflow: WORKFLOW }));
    expect(inPickOrder({ candidates: ['a', 'b', 'c', 'd', 'new'], subjectOf: (c) => c, tasks })).toEqual(['d', 'c', 'new']);
  });
});

describe("a workflow's list says which items are its own", () => {
  it('work left: an item off the list is its task only while it is done, and a done one it lists as work again is queued', async () => {
    await p.listed(lines('a', 'b', 'c'));
    await p.ended('a', { finished: true });
    await p.ended('b', {});
    await p.listed(lines('c'));
    expect(await p.statuses()).toEqual({ a: 'done', c: 'queued' });
    await p.listed(lines('a', 'b', 'c'), { readAt: Date.now() / 1000 + 1 });
    expect(await p.statuses()).toEqual({ a: 'queued', b: 'queued', c: 'queued' });
    // Listed again, each joins the back of the queue.
    expect(await p.queue()).toEqual(['c', 'a', 'b']);
  });

  it('work left: a list read before a task finished does not send it back', async () => {
    await p.listed(lines('a'));
    const readAt = Date.now() / 1000 - 1;
    await p.ended('a', { finished: true });
    await p.listed(lines('a'), { readAt });
    expect(await p.statuses()).toEqual({ a: 'done' });
  });

  it('every item: a done task stays done while listed, and one whose item is gone is no longer a task', async () => {
    await p.listed(lines('a', 'b', 'c'), { everyItem: true });
    await p.ended('a', { finished: true });
    await p.ended('b', { finished: true });
    await p.listed(lines('a', 'b', 'c'), { everyItem: true, readAt: Date.now() / 1000 + 1 });
    expect(await p.statuses()).toEqual({ a: 'done', b: 'done', c: 'queued' });
    await p.listed(lines('a', 'c'), { everyItem: true });
    expect(await p.statuses()).toEqual({ a: 'done', c: 'queued' });
    // Listed again, it is queued: what it was before it went is not its status now.
    await p.listed(lines('a', 'b', 'c'), { everyItem: true });
    expect(await p.statuses()).toEqual({ a: 'done', b: 'queued', c: 'queued' });
  });
});

describe("a task's notes are an append-only log", () => {
  it('only grows: an update or a delete is refused, and a step cannot write the kinds the engine writes', async () => {
    const note = await run(p.tasks.appendTaskNote({ task: task('a'), by: BY, kind: 'claim judged', why: 'credible', about: { workflow: 'Other', item: 'x' }, aboutSha: 'abc' }));
    expect(note).toMatchObject({ kind: 'claim judged', about: { workflow: 'Other', item: 'x' }, aboutSha: 'abc' });
    const db = new Database(p.file);
    expect(() => db.query('UPDATE task_notes SET why = ? WHERE id = ?').run('changed', note.id)).toThrow('task notes are append-only');
    expect(() => db.query('DELETE FROM task_notes WHERE id = ?').run(note.id)).toThrow('task notes are append-only');
    db.close();
    expect((await run(p.tasks.taskNotes(task('A')))).map((n) => n.why)).toEqual(['credible']);
    for (const kind of ['outcome', 'queued', 'blocked', 'moved to front', 'removed']) {
      const refused = await run(Effect.flip(p.tasks.appendTaskNote({ task: task('a'), by: BY, kind, why: 'forged' })));
      expect(refused.reason).toContain('only the engine writes');
    }
  });

  it('keeps both texts of a change by hash, and the diff between them', async () => {
    const note = await run(p.tasks.appendTaskNote({ task: task('a'), by: BY, kind: 'edit', why: 'edited', change: { before: 'int a;\nint b;\n', after: 'int a;\nlong b;\n', flags: '/O2' } }));
    expect(note.change!.diff).toContain('-int b;');
    expect(note.change!.diff).toContain('+long b;');
    expect((await run(p.tasks.taskNotes(task('a'))))[0]!.change).toEqual(note.change);
    expect(await run(p.tasks.noteText(note.change!.afterSha))).toBe('int a;\nlong b;\n');
  });

  it('keeps an outcome a resumed run records again once, and every outcome still reads as a run outcome', async () => {
    const outcome = { workflow: WORKFLOW, run: 'the-run', subject: 'a', outcome: 'not yet', finished: false, inputs: null, blocked: null };
    await run(p.tasks.appendOutcome(outcome));
    await run(p.tasks.appendOutcome(outcome));
    expect(await run(p.tasks.taskNotes(task('a')))).toHaveLength(1);
    expect(await run(p.store.stepRecords.runOutcomesSince(0))).toEqual([expect.objectContaining({ workflow: WORKFLOW, run: 'the-run', subject: 'a', outcome: 'not yet', finished: 0 })]);
  });

  it("gives a run's agent every note but outcomes, and its last 3 outcomes", () => {
    const note = (id: number, kind: string, why: string) => ({ id, task: task('a'), at: 1_793_900_000 + id, kind, by: { workflow: WORKFLOW, run: `r${id}`, step: 'Step' }, why, about: null, aboutSha: null, finished: kind === 'outcome' ? false : null, inputSha: null, inputs: null, change: null });
    const text = notesText([note(1, 'outcome', 'first'), note(2, 'claim judged', 'credible'), note(3, 'outcome', 'second'), note(4, 'outcome', 'third'), note(5, 'outcome', 'fourth')]);
    expect(text).not.toContain('first');
    for (const word of ['credible', 'second', 'third', 'fourth']) expect(text).toContain(word);
  });
});

describe('why blocked tasks are blocked', () => {
  it('counts the blocked tasks for each reason, most first, a count or a task waited on making no new reason', async () => {
    await p.listed({ lines: [{ label: 'to make', items: ['a', 'b', 'c', 'd', 'e', 'f'] }], waits: [{ on: 'the parts list', label: 'a part it needs has no name yet', items: ['g', 'h'] }] });
    for (let i = 0; i < BLOCK_AFTER_TRIES; i += 1) await p.ended('a', {});
    for (let i = 0; i < BLOCK_AFTER_TRIES + 2; i += 1) await p.ended('b', {});
    await p.settle();
    await run(p.tasks.reopen({ task: task('e'), waiting: task('c'), by: BY, why: 'e first' }));
    await run(p.tasks.reopen({ task: task('f'), waiting: task('d'), by: BY, why: 'f first' }));
    expect(blockedReasons(await run(p.tasks.taskSummaries({ workflow: WORKFLOW })))).toEqual([
      { why: `${BLOCK_AFTER_TRIES} or more failed tries`, tasks: 2 },
      { why: 'a part it needs has no name yet', tasks: 2 },
      { why: 'waits on a task of Make', tasks: 2 },
    ]);
  });
});

describe("the arrows of a project's map are read from its tasks", () => {
  it('counts the tasks a step of another workflow returned to their queue, and never a return by the workflow itself', async () => {
    await p.listed(lines('a', 'b'));
    await run(p.tasks.requeue({ task: task('a'), by: BY, why: 'its check failed' }));
    await run(p.tasks.requeue({ task: task('b'), by: BY, why: 'its check failed' }));
    await run(p.tasks.requeue({ task: task('b'), by: { workflow: WORKFLOW, run: 'r9', step: 'Keep' }, why: 'its own step returned it' }));
    const returned = await run(p.store.tasks.returnedBetween());
    expect(returned.map((r) => ({ from: r.from, to: r.to, notes: r.notes }))).toEqual([{ from: 'Check', to: WORKFLOW, notes: 2 }]);
  });

  it("counts the tasks a list holds on a wait, by what they wait on and the list's words", async () => {
    await p.listed({ lines: [{ label: 'to make', items: ['a'] }], waits: [{ on: 'Check', label: 'waits for its check', items: ['b', 'c'] }] });
    expect(await run(p.store.tasks.listedWaits())).toEqual([{ workflow: WORKFLOW, on: 'Check', label: 'waits for its check', tasks: 2 }]);
  });
});
