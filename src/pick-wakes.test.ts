/** What wakes a waiting Pick: its own workflow's wakes, every workflow's, a wake relayed from another process, and a drain. */
import { expect, test } from 'bun:test';
import { Effect, Exit, Fiber } from 'effect';
import { makePickWakes, type Wake } from './pick-wakes';

const waiting = (wakes: ReturnType<typeof makePickWakes>, workflow: string) =>
  Effect.runFork(wakes.untilPickWoken({ workflow, after: wakes.pickWakesSoFar(workflow) }));

const settled = async <A, E>(fiber: Fiber.Fiber<A, E>, ms = 50): Promise<Exit.Exit<A, E> | 'still waiting'> =>
  Promise.race([Effect.runPromise(Fiber.await(fiber)), Bun.sleep(ms).then(() => 'still waiting' as const)]);

test("a Pick waits until its own workflow's wake, or every workflow's, and no other", async () => {
  const wakes = makePickWakes();
  const pick = waiting(wakes, 'A');
  wakes.wakePicksOf('B', 'a test');
  expect(await settled(pick)).toBe('still waiting');
  wakes.wakePicksOf('A', 'a test');
  expect(Exit.isSuccess((await settled(pick)) as Exit.Exit<'woken' | 'released'>)).toBe(true);
  const again = waiting(wakes, 'A');
  wakes.wakeEveryPick('a test');
  expect(Exit.isSuccess((await settled(again)) as Exit.Exit<void>)).toBe(true);
});

test('a wake raised in one process reaches the Picks of another, and is not relayed back', async () => {
  const route = makePickWakes();
  const runner = makePickWakes();
  const sent: Wake[] = [];
  route.relayTo((w) => { sent.push(w); runner.wake(w); });
  const echoed: Wake[] = [];
  runner.relayTo((w) => echoed.push(w));
  const pick = waiting(runner, 'Decompile');
  route.wakePicksOf('Decompile', 'its budget set');
  expect(Exit.isSuccess((await settled(pick)) as Exit.Exit<'woken' | 'released'>)).toBe(true);
  expect(sent).toEqual([{ workflow: 'Decompile', source: 'its budget set' }]);
  expect(echoed).toEqual([]);
});

test('a draining process lets its waiting steps go, each told it was released, and any that waits after', async () => {
  const wakes = makePickWakes();
  const pick = waiting(wakes, 'A');
  expect(await settled(pick)).toBe('still waiting');
  wakes.releaseWaiting();
  const exit = await settled(pick);
  expect(exit !== 'still waiting' && Exit.isSuccess(exit) && exit.value === 'released').toBe(true);
  const late = await settled(waiting(wakes, 'B'));
  expect(late !== 'still waiting' && Exit.isSuccess(late) && late.value === 'released').toBe(true);
});
