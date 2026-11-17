/**
 * WHERE A PROCESS RUNS IS READ FROM THE KERNEL'S LINK ON LINUX, NEVER BY STARTING `lsof` (`limiter.ts` `projectPids`): on
 * 2026-11-17 one `lsof` per process waiting for a slot, 14 at once at 10 to 20 s each, was the machine's load.
 */
import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { makeCpuLimiter, pidsRunningUnder } from './limiter';

const scratch = path.join(import.meta.dir, '..', '..', '.scratch', `project-pids-${process.pid}`);
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

test('a pid is counted when its working directory is the root or below it, and only then', () => {
  const proc = path.join(scratch, 'proc');
  const root = path.join(scratch, 'project');
  const runsIn: ReadonlyArray<{ readonly pid: number; readonly cwd: string }> = [
    { pid: 11, cwd: root },
    { pid: 12, cwd: path.join(root, 'service', 'src') },
    { pid: 13, cwd: path.join(scratch, 'elsewhere') },
    // A folder whose name only begins with the root's is another folder.
    { pid: 15, cwd: `${root}-copy` },
  ];
  for (const p of runsIn) {
    fs.mkdirSync(path.join(proc, String(p.pid)), { recursive: true });
    fs.symlinkSync(p.cwd, path.join(proc, String(p.pid), 'cwd'));
  }
  // 14 ended since it was listed: it has no link.
  expect([...pidsRunningUnder([11, 12, 13, 14, 15], root, proc)].sort()).toEqual([11, 12]);
  expect(pidsRunningUnder([], root, proc).size).toBe(0);
});

test.skipIf(process.platform !== 'linux')('on Linux this process is found in its own folder from /proc', () => {
  expect(pidsRunningUnder([process.pid], process.cwd()).has(process.pid)).toBe(true);
  expect(pidsRunningUnder([process.pid], path.join(process.cwd(), 'no-such-folder')).has(process.pid)).toBe(false);
});

test.skipIf(process.platform !== 'linux')('on Linux a reading of the use starts `ps` alone: `lsof` is refused here, and both readings answer', async () => {
  const started: string[] = [];
  const limiter = makeCpuLimiter({
    name: `project-pids-${process.pid}`, livePool: path.join(scratch, 'not-live.db'), poolFile: () => path.join(scratch, 'pool.db'), defaultLimit: 2,
    env: { slotHeld: 'PROJECT_PIDS_SLOT_HELD', batch: 'PROJECT_PIDS_BATCH', stepRecord: 'PROJECT_PIDS_STEP' },
    isLight: (command) => {
      started.push(command[0]!);
      return command[0] === 'ps';
    },
    projectRoot: process.cwd(), kinds: { ofTheService: () => false, notProjectWork: () => false },
    sourceOf: (f) => path.basename(f), wrapperFiles: [], stopped: () => false, refusal: (label) => new Error(label),
  });
  fs.mkdirSync(scratch, { recursive: true });
  const now = limiter.useNow(-1);
  const later = await limiter.useLater(-1);
  expect(started).toEqual(['ps', 'ps']);
  expect(now.machine).toBeGreaterThanOrEqual(0);
  expect(later.machine).toBeGreaterThanOrEqual(0);
});
